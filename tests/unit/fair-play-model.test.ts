import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  NO_BEHAVIOUR,
  sharedDeviceScore,
  OPENING_PLIES,
  aggregateScreens,
  collusionScore,
  decideTier,
  difficultyOf,
  expectedMatchProbability,
  moveEvidence,
  newAccountScore,
  sandbaggingScore,
  screenSide,
  winChances,
  type ScreenPly,
  type SideScreen,
} from '../../server/fairplay/model.js';

/**
 * The model is the part that decides whether a person ever has to look at a game,
 * so every claim it makes is pinned to a concrete example here: a human drifts
 * negative, a full engine drifts positive, a weak player is not treated like a
 * strong one, and a single brilliant game cannot restrict anyone.
 */

/** Deterministic pseudo-random numbers, so the calibration cases never flake. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

/**
 * A game as one side saw it. `matchRate` is how often the engine's first choice
 * was played; think time is drawn the way people think — longer on harder moves.
 */
function game(options: {
  rating: number;
  plies?: number;
  /** 0 = plays entirely on their own; 1 = copies every engine move. */
  engineUse: number;
  seed?: number;
  think?: (difficulty: number, random: number) => number;
}): ScreenPly[] {
  const { rating, plies = 40, engineUse } = options;
  const random = rng(options.seed ?? Math.round(rating) + plies);
  return Array.from({ length: plies }, (_, index) => {
    const ply = OPENING_PLIES + index + 1;
    const legalMoves = 12 + Math.floor(random() * 20);
    const difficulty = difficultyOf({ legalMoves, bestCp: 40, secondCp: 40 - 60 * random() });
    const expected = expectedMatchProbability({ rating, difficulty });
    // Honest play is modelled a touch below the curve: the curve is the ceiling
    // for a rating, not its average.
    const probability = engineUse * 0.93 + (1 - engineUse) * expected * 0.9;
    const matched = random() < probability;
    const thinkMs = options.think
      ? options.think(difficulty, random())
      : 1_500 + difficulty * 6_000 + random() * 2_000;
    return {
      ply,
      uci: matched ? 'g1f3' : 'a2a3',
      bestMove: 'g1f3',
      secondMove: 'b1c3',
      bestCp: 40,
      secondCp: 40 - 60 * random(),
      legalMoves,
      lossCp: matched ? 0 : 120,
      thinkMs,
    };
  });
}

test('win chances are symmetric and monotone', () => {
  assert.equal(Number(winChances(0).toFixed(3)), 0.5);
  assert.ok(winChances(200) > winChances(50));
  assert.ok(winChances(-200) < 0.3);
  assert.ok(Math.abs(winChances(200) + winChances(-200) - 1) < 1e-9);
});

test('forced and obvious positions are not difficulty', () => {
  assert.equal(difficultyOf({ legalMoves: 1, bestCp: 900, secondCp: 0 }), 0);
  assert.equal(difficultyOf({ legalMoves: 2, bestCp: 900, secondCp: 0 }), 0);
  const openQuiet = difficultyOf({ legalMoves: 34, bestCp: 30, secondCp: 25 });
  const sharp = difficultyOf({ legalMoves: 34, bestCp: 300, secondCp: -200 });
  assert.ok(sharp > openQuiet, 'one good move among many beats several');
  assert.ok(sharp <= 1 && openQuiet >= 0);
});

test('the expected match curve is per rating and per difficulty', () => {
  const easyForWeak = expectedMatchProbability({ rating: 1200, difficulty: 0.1 });
  const hardForWeak = expectedMatchProbability({ rating: 1200, difficulty: 0.9 });
  const hardForStrong = expectedMatchProbability({ rating: 2400, difficulty: 0.9 });
  assert.ok(easyForWeak > 0.45, `weak player finds obvious moves (${easyForWeak})`);
  assert.ok(hardForWeak < 0.25, `weak player misses hard moves (${hardForWeak})`);
  assert.ok(hardForStrong > hardForWeak + 0.4, 'rating moves the yardstick');
  // Never a fixed percentage: the same position means different things.
  assert.notEqual(expectedMatchProbability({ rating: 1200, difficulty: 0.6 }), expectedMatchProbability({ rating: 2000, difficulty: 0.6 }));
});

test('instant answers to hard positions are discounted, not credited', () => {
  const thought = expectedMatchProbability({ rating: 1600, difficulty: 0.8, thinkMs: 8_000 });
  const copied = expectedMatchProbability({ rating: 1600, difficulty: 0.8, thinkMs: 300 });
  assert.ok(copied < thought * 0.6);
});

test('matching a move the player should not find is evidence; missing an easy one is negative', () => {
  assert.ok(moveEvidence(true, 0.2) > 0);
  assert.ok(moveEvidence(false, 0.8) < 0);
  assert.ok(moveEvidence(true, 0.9) < 0.1, 'matching the obvious earns almost nothing');
});

test('an honest player of any level drifts negative', () => {
  for (const rating of [900, 1400, 1900, 2400]) {
    const screens = [1, 2, 3].map((seed) => screenSide(game({ rating, engineUse: 0, seed: seed * 17 }), rating));
    const totals = aggregateScreens(screens);
    assert.ok(totals.logLikelihood < 0, `rating ${rating} honest drift: ${totals.logLikelihood}`);
    assert.equal(decideTier(totals).tier, 'none');
  }
});

test('a full-engine game is obvious, and one game is still not enough to restrict', () => {
  const cheater = screenSide(game({ rating: 1500, engineUse: 1, seed: 5 }), 1500);
  assert.ok(cheater.logLikelihood > 25, `full engine game should be loud (${cheater.logLikelihood})`);
  assert.ok(cheater.logLikelihood / cheater.plies > 0.5, `and loud per move (${(cheater.logLikelihood / cheater.plies).toFixed(2)})`);
  assert.equal(decideTier(aggregateScreens([cheater])).tier, 'review', 'one loud game routes to a person, it does not sanction');
});

test('a sustained full-engine account is restricted once the sample is there', () => {
  const screens = [3, 4, 5, 6].map((seed) => screenSide(game({ rating: 1500, engineUse: 1, seed, plies: 40 }), 1500));
  const totals = aggregateScreens(screens);
  assert.ok(totals.plies >= 80);
  const verdict = decideTier(totals, { ...NO_BEHAVIOUR, focus: 0 });
  assert.equal(verdict.tier, 'restrict');
  assert.ok(verdict.reason.includes('bits of engine evidence'));
});

test('selective help shows up in the critical positions, not the average', () => {
  // Only the hard moves are copied; everything else is played normally.
  const random = rng(99);
  const plies: ScreenPly[] = Array.from({ length: 60 }, (_, index) => {
    const legalMoves = 20 + Math.floor(random() * 14);
    const difficulty = difficultyOf({ legalMoves, bestCp: 250, secondCp: 0 });
    const copied = difficulty >= 0.6;
    return {
      ply: OPENING_PLIES + index + 1,
      uci: copied ? 'g1f3' : (random() < 0.4 ? 'g1f3' : 'a2a3'),
      bestMove: 'g1f3',
      secondMove: 'b1c3',
      bestCp: 250,
      secondCp: 0,
      legalMoves,
      lossCp: 0,
      thinkMs: copied ? 900 : 6_000,
    };
  });
  const screen = screenSide(plies, 1400);
  assert.ok(screen.criticalPlies >= 20);
  assert.equal(screen.criticalMatches, screen.criticalPlies, 'every critical move was found');
  assert.ok(screen.criticalLogLikelihood > 12, `critical evidence ${screen.criticalLogLikelihood}`);
  assert.ok(screen.instantCritical >= 6, 'and they were answered instantly');
});

test('forced moves and the opening are excluded', () => {
  const trivial: ScreenPly[] = [
    { ply: 4, uci: 'd1d2', bestMove: 'd1d2', bestCp: 30, secondCp: 25, legalMoves: 30, lossCp: 0, thinkMs: 200 },
    { ply: 20, uci: 'd1d2', bestMove: 'd1d2', bestCp: 900, secondCp: 900, legalMoves: 1, lossCp: 0, thinkMs: 200 },
  ];
  const screen = screenSide(trivial, 1200);
  assert.equal(screen.plies, 0);
  assert.equal(screen.skipped, 2);
  assert.equal(screen.score, 0);
});

test('timing correlation: humans slow down on hard moves, copiers do not', () => {
  const human = screenSide(game({ rating: 1600, engineUse: 0, seed: 11, think: (difficulty, random) => 1_000 + difficulty * 9_000 + random * 500 }), 1600);
  const flat = screenSide(game({ rating: 1600, engineUse: 0, seed: 11, think: (_difficulty, random) => 5_000 + random * 200 }), 1600);
  assert.ok((human.timingCorrelation ?? 0) > 0.5, `human ${human.timingCorrelation}`);
  assert.ok((flat.timingCorrelation ?? 0) < 0.1, `flat ${flat.timingCorrelation}`);
});

/** Evidence totals in the shape the aggregator produces, without simulating games. */
function evidence(plies: number, perMoveBits: number, overrides: Partial<Parameters<typeof decideTier>[0]> = {}) {
  return {
    screens: 2, plies, matches: Math.round(plies * 0.5), expectedMatches: plies * 0.5,
    logLikelihood: plies * perMoveBits,
    criticalPlies: 0, criticalMatches: 0, criticalExpected: 0, criticalLogLikelihood: 0,
    timingCorrelation: 0.3, instantCritical: 0, ...overrides,
  };
}

test('corroboration rules: suspicion alone waits for a person', () => {
  // 0.45 bits per move over 100 moves: strong, but not something no honest player
  // could produce, so it needs one independent signal before staked play pauses.
  const alone = decideTier(evidence(100, 0.6));
  assert.equal(alone.tier, 'review');
  const corroborated = decideTier(evidence(100, 0.6, { timingCorrelation: -0.2 }));
  assert.equal(corroborated.tier, 'restrict', 'flat timing makes the same moves decisive');
  assert.deepEqual(corroborated.corroboration, ['timing']);
});

test('sample size gates every tier', () => {
  assert.equal(decideTier(evidence(12, 0.9)).tier, 'none', 'twelve moves decide nothing');
  assert.equal(decideTier(evidence(30, 0.9)).tier, 'monitor', 'thirty moves are worth watching, not acting on');
  assert.equal(decideTier(evidence(45, 0.9)).tier, 'review');
  assert.equal(decideTier(evidence(120, 0.9)).tier, 'restrict', 'overwhelming evidence needs no corroboration');
});

test('critical positions can carry a case on their own', () => {
  const verdict = decideTier(evidence(90, 0.2, {
    criticalPlies: 16, criticalMatches: 16, criticalExpected: 5, criticalLogLikelihood: 16 * 0.9,
  }));
  assert.equal(verdict.tier, 'review');
});

test('sandbagging and collusion route to a person without engine evidence', () => {
  assert.equal(decideTier(evidence(120, -0.3), { ...NO_BEHAVIOUR, sandbagging: 80 }).tier, 'review');
  assert.equal(decideTier(evidence(120, -0.3), { ...NO_BEHAVIOUR, collusion: 75 }).tier, 'review');
  // Focus telemetry on its own is never a tier: switching tabs is normal life.
  assert.equal(decideTier(evidence(120, -0.3), { ...NO_BEHAVIOUR, focus: 90 }).tier, 'none');
  // But it turns a merely elevated engine signal into a restrictable case.
  assert.equal(decideTier(evidence(120, 0.6), { ...NO_BEHAVIOUR, focus: 90 }).tier, 'restrict');
});

test('sandbagging needs a run of quick losses to much weaker opponents', () => {
  const normal = Array.from({ length: 10 }, () => ({ result: 'loss' as const, playerRating: 1700, opponentRating: 1680, plies: 55, stakeCents: 500 }));
  assert.equal(sandbaggingScore(normal), 0);
  const dumping = Array.from({ length: 10 }, () => ({ result: 'loss' as const, playerRating: 1700, opponentRating: 1400, plies: 18, stakeCents: 500 }));
  assert.ok(sandbaggingScore(dumping) >= 70);
});

test('collusion needs repeated one-way staked results between two accounts', () => {
  const friends = Array.from({ length: 8 }, (_, index) => ({ winner: (index % 2 ? 'a' : 'b') as 'a' | 'b', stakeCents: 500 }));
  assert.equal(collusionScore(friends), 0);
  const funnel = Array.from({ length: 8 }, () => ({ winner: 'a' as const, stakeCents: 1_000 }));
  assert.ok(collusionScore(funnel) >= 70);
  assert.equal(collusionScore(funnel.slice(0, 4)), 0, 'four games prove nothing');
});

test('two accounts on one browser are corroboration, not proof', () => {
  assert.equal(sharedDeviceScore({ stakedGames: 1, totalStakedGames: 20, accounts: 1 }), 0);
  assert.ok(sharedDeviceScore({ stakedGames: 4, totalStakedGames: 6, accounts: 1 }) >= 55);
  // A busy café: many staked games, but almost none against the shared device.
  assert.equal(sharedDeviceScore({ stakedGames: 0, totalStakedGames: 30, accounts: 3 }), 0);
});

test('a hot new account is corroboration, not a verdict', () => {
  assert.equal(newAccountScore({ accountAgeDays: 60, stakedGames: 20, stakedWins: 18, ratingGain: 300 }), 0);
  assert.ok(newAccountScore({ accountAgeDays: 3, stakedGames: 8, stakedWins: 8, ratingGain: 260 }) >= 55);
});
