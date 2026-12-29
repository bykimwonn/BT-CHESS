import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_DEVIATION, MIN_RATING, NEW_PLAYER, PROVISIONAL_DEVIATION, SETTLED_PUZZLE,
  difficultyOf, expectedScore, rateAttempt, ratingFromShape, solveChance, themeFactor, updateGlicko,
  type Glicko,
} from '../../server/puzzles/rating.js';

/**
 * Puzzle ratings have to behave the way a player expects on Lichess: a hard
 * position pays more than an easy one, missing an easy one hurts more than
 * missing a hard one, only the first try counts, and the puzzle's own number
 * moves in the opposite direction so it ends up measuring difficulty.
 */

const puzzle = (rating: number, deviation = 60): Glicko => ({ rating, deviation, volatility: 0.06 });
const solver = (rating: number, deviation = 60): Glicko => ({ rating, deviation, volatility: 0.06 });

test('a puzzle rated above you pays more than one rated below you', () => {
  const hard = rateAttempt({ solver: solver(1500), puzzle: puzzle(2000), correct: true });
  const even = rateAttempt({ solver: solver(1500), puzzle: puzzle(1500), correct: true });
  const easy = rateAttempt({ solver: solver(1500), puzzle: puzzle(1000), correct: true });

  assert.ok(hard.delta > even.delta, `hard ${hard.delta} should beat even ${even.delta}`);
  assert.ok(even.delta > easy.delta, `even ${even.delta} should beat easy ${easy.delta}`);
  assert.ok(easy.delta >= 1, 'even a trivially easy solve is worth at least a point');
});

test('missing an easy puzzle costs more than missing a hard one', () => {
  const easyMiss = rateAttempt({ solver: solver(1500), puzzle: puzzle(1000), correct: false });
  const hardMiss = rateAttempt({ solver: solver(1500), puzzle: puzzle(2000), correct: false });

  assert.ok(easyMiss.delta < hardMiss.delta, `easy ${easyMiss.delta} should cost more than hard ${hardMiss.delta}`);
  assert.ok(easyMiss.delta <= -1 && hardMiss.delta <= -1, 'a miss always costs at least a point');
});

test('the expected score matches the Elo curve a player is told about', () => {
  assert.equal(Math.round(expectedScore(1500, 1500) * 100), 50);
  assert.ok(expectedScore(1500, 1200) > 0.75, 'a 300-point edge is a big favourite');
  assert.ok(expectedScore(1500, 2000) < 0.06, '500 points down is a long shot');
  assert.equal(solveChance(1500, 1500), 50);
});

test("the puzzle's rating moves against the solver's", () => {
  const solved = rateAttempt({ solver: solver(2000), puzzle: puzzle(1200), correct: true });
  assert.ok(solved.puzzle.rating < 1200, 'a puzzle a strong player solves is easier than its rating said');
  const missed = rateAttempt({ solver: solver(800), puzzle: puzzle(1200), correct: false });
  assert.ok(missed.puzzle.rating > 1200, 'a puzzle a weak player misses is harder than its rating said');
});

test('a themed stream pays a fraction of the mixed one, as it does on Lichess', () => {
  assert.equal(themeFactor(null), 1);
  assert.equal(themeFactor('mateIn1'), 0.1);
  assert.equal(themeFactor('fork'), 0.2);
  const mixed = rateAttempt({ solver: solver(1500), puzzle: puzzle(1900), correct: true });
  const themed = rateAttempt({ solver: solver(1500), puzzle: puzzle(1900), correct: true, theme: 'mateIn1' });
  assert.ok(Math.abs(themed.delta) < Math.abs(mixed.delta), `themed ${themed.delta} < mixed ${mixed.delta}`);
  assert.ok(themed.delta >= 1, 'a themed solve still pays something');
});

test('a new account swings harder than a settled one', () => {
  const fresh = rateAttempt({ solver: NEW_PLAYER, puzzle: SETTLED_PUZZLE, correct: true });
  const settled = rateAttempt({ solver: solver(1500, 60), puzzle: SETTLED_PUZZLE, correct: true });
  assert.ok(fresh.delta > settled.delta, `new ${fresh.delta} > settled ${settled.delta}`);
  assert.ok(fresh.solver.deviation < NEW_PLAYER.deviation, 'the deviation narrows with evidence');
  assert.ok(fresh.solver.deviation >= 45, 'but never collapses');
});

test('deviations and ratings stay inside their bounds', () => {
  let current: Glicko = { rating: 3300, deviation: 45, volatility: 0.06 };
  for (let i = 0; i < 40; i += 1) current = updateGlicko(current, puzzle(500, 250), 0);
  assert.ok(current.rating >= MIN_RATING);
  assert.ok(current.deviation <= MAX_DEVIATION);
  const provisional = rateAttempt({ solver: NEW_PLAYER, puzzle: SETTLED_PUZZLE, correct: true });
  assert.ok(provisional.solver.deviation > PROVISIONAL_DEVIATION, 'a first attempt leaves the rating provisional');
});

test('delta always equals the change in rating, so the UI can trust both', () => {
  const before = solver(1437);
  const result = rateAttempt({ solver: before, puzzle: puzzle(1720), correct: true, theme: 'fork' });
  assert.equal(result.delta, result.solver.rating - before.rating);
  assert.equal(Math.round(result.expected * 1000), Math.round(expectedScore(before.rating, 1720) * 1000));
});

test('difficulty bands follow the rating, and long solutions count for more', () => {
  assert.equal(difficultyOf(700).key, 'beginner');
  assert.equal(difficultyOf(1200).key, 'easy');
  assert.equal(difficultyOf(1500).key, 'intermediate');
  assert.equal(difficultyOf(1900).key, 'advanced');
  assert.equal(difficultyOf(2500).key, 'expert');
  // A five-move line at 1250 is not the same exercise as a one-mover at 1250.
  assert.equal(difficultyOf(1250, 5).key, 'intermediate');
  assert.equal(difficultyOf(1250, 1).key, 'easy');
});

test('a position with no rating of its own gets one from its shape', () => {
  const mateInOne = ratingFromShape('mateIn1', 1);
  const fork = ratingFromShape('fork', 2);
  const quiet = ratingFromShape('quietMove', 3);
  assert.ok(mateInOne < fork, 'a mate in one is easier than a two-move fork');
  assert.ok(fork < quiet, 'a quiet three-mover is the hardest of the three');
  assert.ok(ratingFromShape('fork', 1) < ratingFromShape('fork', 4), 'more moves, higher rating');
});
