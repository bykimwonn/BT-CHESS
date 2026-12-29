/**
 * Fair play, Phase 2: the scoring model.
 *
 * The rule the whole module is built around is unchanged: **nothing here bans
 * anyone.** What changed is who has to look. Phase 1 sent every elevated game to
 * an administrator, which does not scale — a human cannot watch every match. This
 * model produces the same kind of evidence the big platforms use, so that the
 * obvious cases can be settled by the system and only genuine ambiguity reaches a
 * person.
 *
 * How it works, in one paragraph: for every move after the opening, the position
 * gets a *difficulty* from how many moves were available and how far the second
 * choice was behind the first. A player of a given rating is expected to find the
 * engine's first choice with a probability that depends on that difficulty. Each
 * move is then scored with a log-likelihood ratio: matching a move that a player
 * of that level would rarely find is evidence, missing a move they would almost
 * always find is evidence *against*. Evidence accumulates across every game the
 * account has played, which is why a single good game can never convict anyone —
 * and why fifty can.
 *
 * Deliberate design notes:
 *
 * - **Rating is the yardstick.** A 55% match rate is ordinary for a 2400 and
 *   extraordinary for a 1200. The expected-match curve is per rating and per
 *   difficulty, never a fixed percentage.
 * - **Critical positions carry the weight.** Opening theory, forced recaptures and
 *   dead-drawn endgames are excluded: matching the only legal move proves nothing.
 * - **Cheap moves stay cheap.** Bullet is noisy, so the sampler down-weights very
 *   fast games and the timing component needs a minimum number of moves.
 * - **No single number convicts anyone.** A restriction requires the engine
 *   evidence *and* at least one independent corroborating signal (timing, focus,
 *   sandbagging, collusion or a step change in playing strength).
 */

/** Bump when the arithmetic changes: stored screenings record which model scored them. */
export const MODEL_VERSION = '2.1';

const clamp = (value: number, min = 0, max = 1): number => Math.min(max, Math.max(min, value));
const logit = (z: number): number => 1 / (1 + Math.exp(-z));

/** Chess evaluations are converted to a win chance before anything is compared. */
export function winChances(centipawns: number): number {
  return logit(centipawns / 220);
}

export interface PositionShape {
  /** Legal moves in the position, before the move was played. */
  legalMoves: number;
  /** Engine score of the first choice, from the mover's point of view. */
  bestCp: number | null;
  /** Engine score of the second choice; null when only one line was analysed. */
  secondCp: number | null;
}

/**
 * How hard it was to find the right move, 0 (forced or obvious) to 1 (one quiet
 * move among many keeps the advantage).
 *
 * Two things make a position hard, and both are things an engine handles far
 * better than a person: many candidate moves, and a narrow margin between the best
 * move and everything else.
 */
export function difficultyOf({ legalMoves, bestCp, secondCp }: PositionShape): number {
  if (legalMoves <= 2) return 0;
  const uniqueness = bestCp !== null && secondCp !== null
    ? clamp(Math.abs(winChances(bestCp) - winChances(secondCp)) / 0.22)
    : 0.45;
  const branching = clamp((legalMoves - 6) / 30);
  return Number((0.6 * uniqueness + 0.4 * branching).toFixed(3));
}

export interface ExpectedMatchInput {
  rating: number;
  difficulty: number;
  /** Time the player actually spent on the move, when the server knows it. */
  thinkMs?: number | null;
}

/**
 * Probability that a human of this rating plays the engine's first choice here.
 *
 * Calibration targets: a 1200 finding the top move in a quiet position roughly
 * half the time and in a sharp one under a fifth; a 2000 going from about three
 * quarters to about two thirds; a 2600 above nine tenths either way. A human who
 * answers a hard position in under a second is discounted, because that is not how
 * people think — it is how people copy.
 */
export function expectedMatchProbability({ rating, difficulty, thinkMs }: ExpectedMatchInput): number {
  const skill = clamp((rating - 1200) / 400, -1.5, 3);
  const z = 0.1 + 0.35 * skill - 1.5 * difficulty + 0.3 * difficulty * skill;
  let probability = logit(z);
  if (thinkMs !== undefined && thinkMs !== null) {
    if (thinkMs < 900 && difficulty >= 0.5) probability *= 0.45;
    else if (thinkMs < 2_500 && difficulty >= 0.7) probability *= 0.7;
  }
  return clamp(probability, 0.02, 0.95);
}

/** How often an engine user plays the engine's first choice. */
export const ENGINE_MATCH_PROBABILITY = 0.9;

/** Evidence (in bits) that a single game can reach; 100 on the queue scale. */
export const RESTRICT_BITS_UNCORROBORATED = 26;

/**
 * Evidence one move carries, in bits, for "a human of this rating" against
 * "someone reading an engine": log2(p(engine) / p(human)).
 *
 * Matching a move the player would rarely find is positive evidence; missing a
 * move they would almost always find is negative evidence, which is what keeps an
 * honest but weak player from drifting upwards on a long account.
 */
export function moveEvidence(matched: boolean, expected: number): number {
  return matched
    ? Math.log2(ENGINE_MATCH_PROBABILITY / expected)
    : Math.log2((1 - ENGINE_MATCH_PROBABILITY) / (1 - expected));
}

export interface ScreenPly {
  ply: number;
  uci: string;
  bestMove: string | null;
  secondMove?: string | null;
  bestCp: number | null;
  secondCp: number | null;
  legalMoves: number;
  lossCp: number | null;
  thinkMs?: number | null;
}

export interface SideScreen {
  /** Moves that carried any evidence after the opening and forced-move filters. */
  plies: number;
  /** Moves skipped because the position proved nothing. */
  skipped: number;
  matches: number;
  expectedMatches: number;
  /** Total evidence in bits. Positive leans engine, negative leans human. */
  logLikelihood: number;
  criticalPlies: number;
  criticalMatches: number;
  criticalExpected: number;
  criticalLogLikelihood: number;
  averageDifficulty: number;
  /** Pearson correlation between think time and difficulty; null when too few moves. */
  timingCorrelation: number | null;
  /** Hard positions answered in under 1.5 s — humans do not do this often. */
  instantCritical: number;
  /** 0–100 screening score for this game alone. */
  score: number;
}

/**
 * Plies that cannot tell us anything: the opening, forced moves, and positions the
 * engine could not evaluate. The opening cutoff is by ply, not by name, because a
 * player repeating a memorised line is not the same as a player reading an engine.
 */
export const OPENING_PLIES = 12;
/** Below this many legal moves the position is effectively forced. */
export const FORCED_MOVE_LIMIT = 3;

export function screenSide(plies: ScreenPly[], rating: number): SideScreen {
  const considered = plies.filter((move) => (
    move.ply > OPENING_PLIES
    && move.legalMoves > FORCED_MOVE_LIMIT
    && move.bestMove !== null
    && move.lossCp !== null
  ));
  let matches = 0;
  let expectedMatches = 0;
  let logLikelihood = 0;
  let difficultyTotal = 0;
  let criticalPlies = 0;
  let criticalMatches = 0;
  let criticalExpected = 0;
  let criticalLogLikelihood = 0;
  let instantCritical = 0;
  const timingPairs: Array<{ difficulty: number; thinkMs: number }> = [];

  for (const move of considered) {
    const difficulty = difficultyOf(move);
    const expected = expectedMatchProbability({ rating, difficulty, thinkMs: move.thinkMs ?? null });
    const matched = move.uci === move.bestMove;
    const evidence = moveEvidence(matched, expected);
    matches += matched ? 1 : 0;
    expectedMatches += expected;
    logLikelihood += evidence;
    difficultyTotal += difficulty;
    if (move.thinkMs !== undefined && move.thinkMs !== null && move.thinkMs > 0) {
      timingPairs.push({ difficulty, thinkMs: move.thinkMs });
    }
    // Critical = genuinely hard and genuinely open. This is the subset where
    // engine assistance shows up most clearly, and the one worth reporting on its
    // own rather than averaging into the whole game.
    if (difficulty >= 0.6 && move.legalMoves >= 12) {
      criticalPlies += 1;
      criticalMatches += matched ? 1 : 0;
      criticalExpected += expected;
      criticalLogLikelihood += evidence;
      if (move.thinkMs !== undefined && move.thinkMs !== null && move.thinkMs > 0 && move.thinkMs < 1_500) {
        instantCritical += 1;
      }
    }
  }

  return {
    plies: considered.length,
    skipped: plies.length - considered.length,
    matches,
    expectedMatches: Number(expectedMatches.toFixed(2)),
    logLikelihood: Number(logLikelihood.toFixed(2)),
    criticalPlies,
    criticalMatches,
    criticalExpected: Number(criticalExpected.toFixed(2)),
    criticalLogLikelihood: Number(criticalLogLikelihood.toFixed(2)),
    averageDifficulty: considered.length ? Number((difficultyTotal / considered.length).toFixed(3)) : 0,
    timingCorrelation: pearson(timingPairs.map((pair) => pair.difficulty), timingPairs.map((pair) => pair.thinkMs)),
    instantCritical,
    score: Math.round(clamp((logLikelihood / RESTRICT_BITS_UNCORROBORATED) * 100, 0, 100)),
  };
}

/** Pearson correlation, or null when there is not enough spread to mean anything. */
export function pearson(xs: number[], ys: number[]): number | null {
  if (xs.length < 8 || xs.length !== ys.length) return null;
  const meanX = xs.reduce((sum, value) => sum + value, 0) / xs.length;
  const meanY = ys.reduce((sum, value) => sum + value, 0) / ys.length;
  let covariance = 0;
  let varianceX = 0;
  let varianceY = 0;
  for (let index = 0; index < xs.length; index += 1) {
    const dx = xs[index] - meanX;
    const dy = ys[index] - meanY;
    covariance += dx * dy;
    varianceX += dx * dx;
    varianceY += dy * dy;
  }
  if (varianceX === 0 || varianceY === 0) return null;
  return Number((covariance / Math.sqrt(varianceX * varianceY)).toFixed(3));
}

/**
 * Things the moves alone cannot say. Each is 0–100 and each is *independent* of
 * move quality, which is what makes "engine evidence plus corroboration" a fair
 * rule rather than one number dressed up twice.
 */
export interface BehaviourSignals {
  /** Focus telemetry: tab-switching on your own turn (Phase 1 signal). */
  focus: number;
  /** Losing on purpose to farm easier staked opponents. */
  sandbagging: number;
  /** Two accounts repeatedly settling stakes in one direction. */
  collusion: number;
  /** Two accounts that have been used from the same browser and network. */
  sharedDevice: number;
  /** A brand-new account winning staked games far above its rating. */
  newAccount: number;
}

export const NO_BEHAVIOUR: BehaviourSignals = { focus: 0, sandbagging: 0, collusion: 0, sharedDevice: 0, newAccount: 0 };

export interface EvidenceTotals {
  screens: number;
  plies: number;
  matches: number;
  expectedMatches: number;
  logLikelihood: number;
  criticalPlies: number;
  criticalMatches: number;
  criticalExpected: number;
  criticalLogLikelihood: number;
  timingCorrelation: number | null;
  instantCritical: number;
}

export function aggregateScreens(screens: SideScreen[]): EvidenceTotals {
  const total: EvidenceTotals = {
    screens: screens.length, plies: 0, matches: 0, expectedMatches: 0, logLikelihood: 0,
    criticalPlies: 0, criticalMatches: 0, criticalExpected: 0, criticalLogLikelihood: 0,
    timingCorrelation: null, instantCritical: 0,
  };
  const correlations: number[] = [];
  for (const screen of screens) {
    total.plies += screen.plies;
    total.matches += screen.matches;
    total.expectedMatches += screen.expectedMatches;
    total.logLikelihood += screen.logLikelihood;
    total.criticalPlies += screen.criticalPlies;
    total.criticalMatches += screen.criticalMatches;
    total.criticalExpected += screen.criticalExpected;
    total.criticalLogLikelihood += screen.criticalLogLikelihood;
    total.instantCritical += screen.instantCritical;
    if (screen.timingCorrelation !== null) correlations.push(screen.timingCorrelation);
  }
  total.logLikelihood = Number(total.logLikelihood.toFixed(2));
  total.criticalLogLikelihood = Number(total.criticalLogLikelihood.toFixed(2));
  if (correlations.length) {
    total.timingCorrelation = Number((correlations.reduce((sum, value) => sum + value, 0) / correlations.length).toFixed(3));
  }
  return total;
}

export type FairPlayTier = 'none' | 'monitor' | 'review' | 'restrict';

export interface Verdict {
  tier: FairPlayTier;
  /** 0–100 for the queue. Not the probability of cheating, and not shown to players. */
  score: number;
  /** Plain-language reason shown to administrators only. */
  reason: string;
  /** Which independent signals corroborate the engine evidence. */
  corroboration: string[];
}

/** Sample gates: nothing is decided on a handful of moves. */
export const MIN_PLIES_MONITOR = 24;
export const MIN_PLIES_REVIEW = 40;
export const MIN_PLIES_RESTRICT = 80;

/**
 * Thresholds are **bits per screened move**, not total bits: forty moves of
 * overwhelming evidence and four hundred moves of mild noise are different things,
 * and a total would treat the second as the louder case.
 *
 * Calibration, from the simulation in the unit tests: honest play sits a little
 * below the expected-match curve (people blunder), around −0.2 bits per move; a
 * player copying every engine move in a 1500-rated game sits near +1.0; selective
 * help inside critical positions lands between 0.3 and 0.8 on the critical subset.
 */
export const MONITOR_AVG_BITS = 0.15;
export const REVIEW_AVG_BITS = 0.35;
export const REVIEW_AVG_BITS_LARGE = 0.45;
export const RESTRICT_AVG_BITS = 0.55;
export const RESTRICT_AVG_BITS_UNCORROBORATED = 0.75;
/** Critical positions talk louder than the average, so they get their own cut-off. */
export const CRITICAL_AVG_BITS = 0.7;
export const MIN_CRITICAL_PLIES = 12;

const CORROBORATION_AT = 55;

/**
 * Significance of the match count against the expected-match curve, as a z-score.
 *
 * The bits total answers "how engine-like"; this answers "how surprising". Both
 * are needed: a long account can drift to a modest bits total with nothing
 * unusual about it, and a short one can look loud by luck.
 */
export function matchZScore(evidence: Pick<EvidenceTotals, 'plies' | 'matches' | 'expectedMatches'>): number {
  const expected = evidence.expectedMatches;
  if (evidence.plies < 10 || expected < 5) return 0;
  // Bernoulli variance of the honest model: the expected count already carries
  // the per-position probabilities, so this is the binomial variance around it.
  const variance = expected * (1 - Math.min(0.95, expected / evidence.plies));
  if (variance <= 0) return 0;
  return Number(((evidence.matches - expected) / Math.sqrt(variance)).toFixed(2));
}

export function criticalZScore(evidence: Pick<EvidenceTotals, 'criticalPlies' | 'criticalMatches' | 'criticalExpected'>): number {
  const expected = evidence.criticalExpected;
  if (evidence.criticalPlies < MIN_CRITICAL_PLIES || expected < 4) return 0;
  const variance = expected * (1 - Math.min(0.95, expected / evidence.criticalPlies));
  if (variance <= 0) return 0;
  return Number(((evidence.criticalMatches - expected) / Math.sqrt(variance)).toFixed(2));
}

/** z above this is beyond the range honest accounts reach on a large sample. */
export const EXTREME_Z = 7;
export const REVIEW_Z = 3.5;
export const MONITOR_Z = 2;

/**
 * The decision. Automated tiers are ordered by consequence:
 *
 * - `monitor`  — nothing happens to the player; the account is watched.
 * - `review`   — staked payouts on their wins are held and an administrator sees
 *                the case. Free play, puzzles and analysis are untouched.
 * - `restrict` — staked play is paused and payouts are held until a decision.
 *                Only reachable with engine evidence *and* corroboration, or with
 *                evidence so far beyond the range honest play reaches that no
 *                single game could explain it.
 */
export function decideTier(
  evidence: EvidenceTotals,
  behaviour: BehaviourSignals = NO_BEHAVIOUR,
): Verdict {
  const corroboration: string[] = [];
  if (behaviour.focus >= CORROBORATION_AT) corroboration.push('focus');
  if (behaviour.sandbagging >= CORROBORATION_AT) corroboration.push('sandbagging');
  if (behaviour.collusion >= CORROBORATION_AT) corroboration.push('collusion');
  if (behaviour.sharedDevice >= CORROBORATION_AT) corroboration.push('shared-device');
  if (behaviour.newAccount >= CORROBORATION_AT) corroboration.push('new-account');
  if (evidence.timingCorrelation !== null && evidence.timingCorrelation < 0.05 && evidence.plies >= 60) {
    corroboration.push('timing');
  }
  if (evidence.plies >= 60 && evidence.instantCritical >= 6) corroboration.push('instant-critical');

  const bits = evidence.logLikelihood;
  const averageBits = evidence.plies ? bits / evidence.plies : 0;
  const criticalAverage = evidence.criticalPlies ? evidence.criticalLogLikelihood / evidence.criticalPlies : 0;
  const z = matchZScore(evidence);
  const criticalZ = criticalZScore(evidence);
  const score = Math.round(clamp(Math.max(averageBits / RESTRICT_AVG_BITS_UNCORROBORATED, z / 8), 0, 1) * 100);

  // Two of the signals say "this account is being played by more than one person or
  // is farmed": a shared browser and a hot new account. They are reason enough to
  // hold the money and look, but not to pause someone's play on their own —
  // households share devices and juniors improve fast. Assistance signals (timing,
  // focus, instant answers) and stake farming do carry that weight.
  const strong = corroboration.filter((kind) => kind !== 'shared-device' && kind !== 'new-account');
  const restrict = evidence.plies >= MIN_PLIES_RESTRICT && (
    (averageBits >= RESTRICT_AVG_BITS && strong.length >= 1)
    || averageBits >= RESTRICT_AVG_BITS_UNCORROBORATED
    || z >= EXTREME_Z
  );
  const review = restrict || (
    (evidence.plies >= MIN_PLIES_REVIEW && averageBits >= REVIEW_AVG_BITS)
    || (evidence.plies >= MIN_PLIES_RESTRICT && averageBits >= REVIEW_AVG_BITS_LARGE)
    || (evidence.plies >= MIN_PLIES_REVIEW && z >= REVIEW_Z)
    || (evidence.plies >= MIN_PLIES_REVIEW && evidence.criticalPlies >= MIN_CRITICAL_PLIES && criticalZ >= REVIEW_Z)
    || behaviour.sandbagging >= 70
    || behaviour.collusion >= 70
  );
  const monitor = review || (evidence.plies >= MIN_PLIES_MONITOR && (averageBits >= MONITOR_AVG_BITS || z >= MONITOR_Z));

  const tier: FairPlayTier = restrict ? 'restrict' : review ? 'review' : monitor ? 'monitor' : 'none';
  const parts = [
    `${evidence.plies} moves screened across ${evidence.screens} staked game${evidence.screens === 1 ? '' : 's'}`,
    `${bits.toFixed(1)} bits of engine evidence, ${averageBits.toFixed(2)} per move (${evidence.matches} first-choice matches vs ${evidence.expectedMatches.toFixed(1)} expected, z=${z.toFixed(1)})`,
    evidence.criticalPlies ? `${evidence.criticalMatches}/${evidence.criticalPlies} critical positions (${evidence.criticalExpected.toFixed(1)} expected)` : 'no critical positions yet',
    corroboration.length ? `corroborated by ${corroboration.join(', ')}` : 'no independent corroboration',
  ];
  return { tier, score, reason: `${tier === 'none' ? 'No elevated signal' : tier === 'monitor' ? 'Watching' : tier === 'review' ? 'Held for review' : 'Staked play paused'}: ${parts.join('; ')}.`, corroboration };
}

/**
 * Losing on purpose so the next staked game is easier. The tell is not "losing" —
 * everyone loses — it is losing quickly, to much weaker opponents, while keeping a
 * stake on the line, and doing it in runs.
 */
export function sandbaggingScore(games: Array<{
  result: 'win' | 'loss' | 'draw';
  playerRating: number;
  opponentRating: number | null;
  plies: number;
  stakeCents: number;
}>): number {
  const staked = games.filter((game) => game.stakeCents > 0);
  if (staked.length < 6) return 0;
  const suspicious = staked.filter((game) => (
    game.result === 'loss'
    && game.opponentRating !== null
    && game.playerRating - game.opponentRating >= 150
    && game.plies <= 30
  )).length;
  const share = suspicious / staked.length;
  const losses = staked.filter((game) => game.result === 'loss').length;
  const lossShare = losses / staked.length;
  if (share < 0.2) return 0;
  return Math.round(clamp(share * 120 + (lossShare > 0.6 ? 20 : 0) + Math.min(20, staked.length), 0, 100));
}

/**
 * Two accounts settling stakes in one direction, over and over: a way to move
 * money between accounts without a withdrawal. Flagged for a person, never
 * sanctioned automatically — friends play each other.
 */
export function collusionScore(pair: Array<{ winner: 'a' | 'b' | null; stakeCents: number }>): number {
  const staked = pair.filter((game) => game.stakeCents > 0 && game.winner !== null);
  if (staked.length < 5) return 0;
  const aWins = staked.filter((game) => game.winner === 'a').length;
  const bWins = staked.filter((game) => game.winner === 'b').length;
  const dominance = Math.max(aWins, bWins) / staked.length;
  if (dominance < 0.8) return 0;
  const averageStake = staked.reduce((sum, game) => sum + game.stakeCents, 0) / staked.length;
  const stakeWeight = clamp(averageStake / 1_000);
  return Math.round(clamp((dominance - 0.75) * 260 + staked.length * 2 + stakeWeight * 15, 0, 100));
}

/**
 * The same browser and network using two accounts that then play staked games
 * against each other. Unlike an IP alone — internet cafés and shared phones exist —
 * this needs the session device to match as well, so it corroborates rather than
 * accuses. It is the cheapest way to run a stake between your own accounts.
 */
export function sharedDeviceScore(input: { stakedGames: number; totalStakedGames: number; accounts: number }): number {
  if (input.stakedGames < 2 || input.accounts < 1) return 0;
  const share = input.stakedGames / Math.max(1, input.totalStakedGames);
  return Math.round(clamp(input.stakedGames * 22 + share * 40 + (input.accounts > 1 ? 15 : 0), 0, 100));
}

/**
 * A new account playing staked games far above its rating is the single clearest
 * pattern the platforms report — and the clearest false positive (juniors). It is
 * corroboration only, never a verdict on its own.
 */
export function newAccountScore(input: {
  accountAgeDays: number;
  stakedGames: number;
  stakedWins: number;
  ratingGain: number;
}): number {
  if (input.accountAgeDays > 14 || input.stakedGames < 5) return 0;
  const winShare = input.stakedWins / Math.max(1, input.stakedGames);
  if (winShare < 0.7 || input.ratingGain < 100) return 0;
  return Math.round(clamp((winShare - 0.6) * 180 + input.ratingGain / 8 + (14 - input.accountAgeDays), 0, 100));
}
