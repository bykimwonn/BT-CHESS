import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EMPTY_FOCUS,
  POST_OPENING_PLIES,
  compositeRiskScore,
  engineSimilarityScore,
  focusScore,
  isFlatPacing,
  moveTimingScore,
  needsHumanReview,
  pacingSummary,
  postOpeningVerdict,
  thinkTimes,
  type TimingMove,
} from '../../server/fairplay/signals.js';

/**
 * Fair play has to survive its own false positives, so every rule below is pinned
 * down by a concrete example: a metronome is suspicious, a human is not, the
 * opening is never evidence, and one tab switch is not an accusation.
 */

const BASE_MS = 300_000;

/** Moves whose clock shows exactly `perMove` spent on each, alternating colours. */
function metronome(perMove: number[], options: { incrementMs?: number } = {}): TimingMove[] {
  const increment = options.incrementMs ?? 0;
  const clocks = { w: BASE_MS, b: BASE_MS };
  return perMove.map((ms, index) => {
    const color = index % 2 === 0 ? 'w' : 'b';
    clocks[color] = clocks[color] - ms + increment;
    return { ply: index + 1, color, clockMs: clocks[color] };
  });
}

test('flat pacing over many moves scores, natural uneven pacing does not', () => {
  const flat = pacingSummary(thinkTimes(metronome(Array.from({ length: 28 }, () => 5_000)), { baseMs: BASE_MS, skipPlies: 2 }));
  assert.equal(flat.moves, 26, 'plies 1 and 2 are excluded');
  assert.equal(flat.averageMs, 5_000);
  assert.equal(flat.coefficientOfVariation, 0, 'an exact metronome has no spread');
  assert.equal(flat.narrowWindowShare, 1, 'every move landed in the 3–9 s window');
  assert.ok(isFlatPacing(flat));
  assert.ok(moveTimingScore(flat, 18) >= 55, 'flat pacing plus sub-25cp accuracy is a strong signal');

  // Same player count, but the times look like a person: coffee, a think, a blitz.
  const human = [
    2_000, 45_000, 9_000, 120_000, 3_000, 25_000, 60_000, 6_000, 90_000, 4_000, 15_000, 40_000, 7_000, 33_000,
    110_000, 5_000, 20_000, 70_000, 2_500, 50_000, 8_000, 30_000, 95_000, 5_500, 18_000, 44_000, 12_000, 66_000,
  ];
  const natural = pacingSummary(thinkTimes(metronome(human), { baseMs: BASE_MS, skipPlies: 2 }));
  assert.equal(natural.moves, 26);
  assert.ok(natural.coefficientOfVariation > 0.35, 'a human is far more variable than the cut-off');
  assert.equal(isFlatPacing(natural), false);
  assert.equal(moveTimingScore(natural, 18), 0, 'variable timing is not a signal, however accurate');

  // A handful of uniform moves is not enough to say anything at all.
  const short = pacingSummary(thinkTimes(metronome(Array.from({ length: 10 }, () => 5_000)), { baseMs: BASE_MS }));
  assert.equal(isFlatPacing(short), false);
  assert.equal(moveTimingScore(short, 10), 0);
});

test('the clock reading wins over wall-clock gaps and credits the increment back', () => {
  const moves = metronome([5_000, 5_000, 5_000, 5_000], { incrementMs: 2_000 });
  const times = thinkTimes(moves, { baseMs: BASE_MS, incrementMs: 2_000 });
  assert.deepEqual(times.map((sample) => sample.ms), [5_000, 5_000, 5_000, 5_000]);

  // A row whose clocks cannot be trusted (a clock larger than the game started
  // with) falls back to when the server stored it, and a move with no measurable
  // gap before it is dropped rather than counted as instant.
  const stamped: TimingMove[] = [
    { ply: 3, color: 'w', clockMs: BASE_MS + 100_000, createdAt: '2026-01-01T10:00:00.000Z' },
    { ply: 4, color: 'b', clockMs: BASE_MS + 100_000, createdAt: '2026-01-01T10:00:12.000Z' },
  ];
  const fallback = thinkTimes(stamped, { baseMs: BASE_MS });
  assert.deepEqual(fallback.map((sample) => sample.ms), [12_000]);
});

test('the first twelve plies never count as engine evidence', () => {
  const plies = Array.from({ length: 24 }, (_, index) => {
    const ply = index + 1;
    const opening = ply <= POST_OPENING_PLIES;
    return { ply, uci: `move-${ply}`, bestMove: opening ? `move-${ply}` : 'something-else', lossCp: opening ? 0 : 60 };
  });

  const white = postOpeningVerdict(plies, 'w');
  assert.equal(white.analysedMoves, 6, 'only plies 13, 15, 17, 19, 21 and 23 are judged');
  assert.equal(white.engineMatches, 0);
  assert.equal(white.averageLossCp, 60);

  // A player who plays a perfect memorised opening gains nothing from it.
  const withPerfectOpening = postOpeningVerdict(plies.map((move) => ({ ...move, bestMove: move.uci })), 'w');
  assert.equal(withPerfectOpening.analysedMoves, 6);
  assert.equal(withPerfectOpening.engineMatches, 6);
  assert.ok(engineSimilarityScore(withPerfectOpening) > engineSimilarityScore(white));

  const insideOpening = postOpeningVerdict(plies.filter((move) => move.ply <= POST_OPENING_PLIES), 'w');
  assert.equal(insideOpening.analysedMoves, 0, 'nothing to judge before the cutoff');
  assert.equal(insideOpening.averageLossCp, null);
  assert.equal(engineSimilarityScore(insideOpening), 0);

  // The cutoff is per side, not per game.
  assert.equal(postOpeningVerdict(plies, 'b').analysedMoves, 6);
  assert.equal(postOpeningVerdict(plies, 'b').engineMatches, 0);
});

test('one brief tab switch scores zero; repeated turn-synced switches raise the signal', () => {
  assert.equal(focusScore(EMPTY_FOCUS), 0, 'a player who never leaves is not a suspect');

  const oneSwitch = { ...EMPTY_FOCUS, awayEvents: 1, awayMs: 9_000, turnSyncedSwitches: 1 };
  assert.equal(focusScore(oneSwitch), 0, 'answering a call once is not cheating');

  const coupleSwitches = { ...EMPTY_FOCUS, awayEvents: 2, awayMs: 30_000, turnSyncedSwitches: 2 };
  assert.ok(focusScore(coupleSwitches) < 40, 'two switches stay below the review pairing threshold');

  const repeated = { ...EMPTY_FOCUS, awayEvents: 5, awayMs: 210_000, turnSyncedSwitches: 5 };
  assert.ok(focusScore(repeated) >= 45, 'four or more turn-synced switches is the real signal');

  // A split screen over the board adds to it; copying the notation adds a little more.
  const splitScreen = { ...repeated, splitScreenFlags: 1, copyAttempts: 1 };
  assert.ok(focusScore(splitScreen) > focusScore(repeated));

  // Lots of away time with no turn correlation is weaker than the same time on turn.
  const untimed = { ...EMPTY_FOCUS, awayEvents: 5, awayMs: 210_000, turnSyncedSwitches: 0 };
  assert.ok(focusScore(untimed) < focusScore(repeated));
});

test('a single signal stays advisory; a paired signal reaches the review queue and never a sanction', () => {
  const repeated = focusScore({ ...EMPTY_FOCUS, awayEvents: 5, awayMs: 210_000, turnSyncedSwitches: 5 });

  // Elevated accuracy on its own, with a clean clock and no tab behaviour, is not enough.
  assert.equal(needsHumanReview({ engineSimilarity: 66, moveTiming: 0, focusTelemetry: 0 }), false);
  // The same accuracy paired with either behavioural signal is.
  assert.equal(needsHumanReview({ engineSimilarity: 66, moveTiming: 0, focusTelemetry: repeated }), true);
  assert.equal(needsHumanReview({ engineSimilarity: 66, moveTiming: 55, focusTelemetry: 0 }), true);
  // Very high similarity stands on its own.
  assert.equal(needsHumanReview({ engineSimilarity: 80, moveTiming: 0, focusTelemetry: 0 }), true);
  assert.equal(needsHumanReview({ engineSimilarity: 20, moveTiming: 0, focusTelemetry: 0 }), false);

  const composite = compositeRiskScore({ engineSimilarity: 66, moveTiming: 0, focusTelemetry: repeated });
  assert.ok(composite >= 70, 'the paired floor lifts a merely elevated engine score into the queue');
  assert.ok(compositeRiskScore({ engineSimilarity: 0, moveTiming: 0, focusTelemetry: 0 }) === 0);
  assert.ok(compositeRiskScore({ engineSimilarity: 100, moveTiming: 100, focusTelemetry: 100 }) === 100);
});
