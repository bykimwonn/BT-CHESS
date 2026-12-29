import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../helpers.js';

/**
 * Puzzle training after the Lichess-style rework:
 *
 *  - you continue where you stopped, on any device;
 *  - a puzzle you have attempted is never served again;
 *  - only your first attempt is rated, and the change depends on the difficulty
 *    of the position rather than a flat +8/-5;
 *  - a wrong move is a miss, not a free retry, so difficulty can actually bite.
 */

const EASY = 'puzzle-easy-800';
const HARD = 'puzzle-hard-2000';

async function seedDifficultyPair(harness: Awaited<ReturnType<typeof createHarness>>) {
  // Both are mate-in-one positions so the same solving move works for either.
  await harness.db.query(
    `INSERT INTO puzzles (id, fen, solution, theme, rating, source, rd, rating_real)
     VALUES ($1, '6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1', ARRAY['a1a8'], 'mateIn1', 800, 'test', 80, 800),
            ($2, '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1', ARRAY['d1d8'], 'mateIn1', 2000, 'test', 80, 2000)
     ON CONFLICT (id) DO NOTHING`,
    [EASY, HARD],
  );
}

test('the next puzzle resumes the one already on screen, for the same account on another device', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const phone = harness.client();
  const registered = await phone.register('PuzzleResume', 'puzzleresume@example.com');

  const first = await phone.get('/api/puzzles/next?theme=mateIn1');
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const held = first.body.item.id as string;
  assert.equal(first.body.resumed, false, 'a fresh player is handed a new puzzle');
  assert.equal(typeof first.body.remaining, 'number');

  // Same account, second browser session: the puzzle must still be the one held.
  const laptop = harness.client();
  await laptop.login('puzzleresume@example.com');
  const again = await laptop.get('/api/puzzles/next?theme=mateIn1');
  assert.equal(again.body.item.id, held);
  assert.equal(again.body.resumed, true);

  // Attempting it ends the hold: the same account now gets a different puzzle.
  const attempt = await phone.post(`/api/puzzles/${held}/attempt`, { moves: [] });
  assert.equal(attempt.status, 200, JSON.stringify(attempt.body));
  const afterwards = await laptop.get('/api/puzzles/next?theme=mateIn1');
  assert.notEqual(afterwards.body.item?.id, held, 'an attempted puzzle is never served again');
  assert.equal(afterwards.body.resumed, false);

  // And it stays gone even after a fresh page load days later (new session).
  const later = harness.client();
  await later.login('puzzleresume@example.com');
  const muchLater = await later.get('/api/puzzles/next?theme=mateIn1');
  assert.notEqual(muchLater.body.item?.id, held);
  assert.equal(registered.user.id.length > 0, true);
});

test('only the first attempt at a puzzle is rated', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const player = harness.client();
  await player.register('PuzzleOnce', 'puzzleonce@example.com');
  await seedDifficultyPair(harness);

  const before = await player.get('/api/me');
  const first = await player.post(`/api/puzzles/${EASY}/attempt`, { moves: ['a1a8'] });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.correct, true);
  assert.equal(first.body.rated, true);
  assert.equal(first.body.firstAttempt, true);
  assert.ok(first.body.ratingDelta > 0, 'a solve pays points');

  assert.equal(before.body.puzzle_rating, 1200, 'a new account starts at the usual 1200');
  const afterFirst = await player.get('/api/me');
  assert.equal(afterFirst.body.puzzle_rating, before.body.puzzle_rating + first.body.ratingDelta);

  const replay = await player.post(`/api/puzzles/${EASY}/attempt`, { moves: ['a1a8'] });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.rated, false, 'a replay is recorded but not rated');
  assert.equal(replay.body.ratingDelta, 0);
  const afterReplay = await player.get('/api/me');
  assert.equal(afterReplay.body.puzzle_rating, afterFirst.body.puzzle_rating, 'replaying cannot farm rating');
});

test('the rating change follows the difficulty of the puzzle, not a flat number', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  await seedDifficultyPair(harness);

  const easySolver = harness.client();
  await easySolver.register('PuzzleEasy', 'puzzleeasy@example.com');
  const easy = await easySolver.post(`/api/puzzles/${EASY}/attempt`, { moves: ['a1a8'] });

  const hardSolver = harness.client();
  await hardSolver.register('PuzzleHard', 'puzzlehard@example.com');
  const hard = await hardSolver.post(`/api/puzzles/${HARD}/attempt`, { moves: ['d1d8'] });

  assert.equal(easy.body.correct, true);
  assert.equal(hard.body.correct, true);
  assert.ok(
    hard.body.ratingDelta > easy.body.ratingDelta,
    `solving a 2000 should pay more than solving an 800 (${hard.body.ratingDelta} vs ${easy.body.ratingDelta})`,
  );
  assert.ok(easy.body.difficulty.label === 'Beginner', 'difficulty is reported with the attempt');
  assert.equal(hard.body.difficulty.label, 'Advanced');
  assert.equal(hard.body.solverMoves, 1);

  // A miss on an easy puzzle costs more than a miss on a hard one.
  const misser = harness.client();
  await misser.register('PuzzleMiss', 'puzzlemiss@example.com');
  const easyMiss = await misser.post(`/api/puzzles/puzzle-easy-800/attempt`, { moves: ['a1a2'] });
  assert.equal(easyMiss.body.correct, false);
  assert.equal(easyMiss.body.rated, true, 'a wrong move is a rated miss, as on Lichess');
  assert.ok(easyMiss.body.ratingDelta < 0);
  assert.ok(Array.isArray(easyMiss.body.solution) && easyMiss.body.solution.length > 0, 'the answer is shown once the puzzle is over');
  assert.equal(easyMiss.body.difficulty.label, 'Beginner');
});

test('a puzzle learns from its attempts: the same position is rated harder after misses', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  await harness.db.query(
    `INSERT INTO puzzles (id, fen, solution, theme, rating, source, rd, rating_real)
     VALUES ('puzzle-learn', '6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1', ARRAY['a1a8'], 'mateIn1', 1500, 'test', 250, 1500)
     ON CONFLICT (id) DO NOTHING`,
  );

  for (const [index, email] of ['learn1@example.com', 'learn2@example.com', 'learn3@example.com'].entries()) {
    const client = harness.client();
    await client.register(`PuzzleLearn${index}`, email);
    await client.post('/api/puzzles/puzzle-learn/attempt', { moves: ['a1a2'] });
  }

  const row = await harness.db.query(
    'SELECT rating, rating_real, plays, solves FROM puzzles WHERE id = $1', ['puzzle-learn'],
  );
  assert.equal(row.rows[0].plays, 3);
  assert.equal(row.rows[0].solves, 0);
  assert.ok(Number(row.rows[0].rating_real) > 1500, 'a puzzle everyone misses gets harder');
  assert.ok(Number(row.rows[0].rating) >= 1500, 'the rounded rating follows the exact one');
});

test('stats report first attempts, the running streak and how much is left', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const player = harness.client();
  await player.register('PuzzleStats', 'puzzlestats@example.com');
  await seedDifficultyPair(harness);

  const start = await player.get('/api/puzzles/me/stats');
  assert.equal(start.status, 200, JSON.stringify(start.body));
  const total = start.body.total as number;
  assert.ok(total > 0);
  assert.equal(start.body.remaining, total);
  assert.equal(start.body.attempted, 0);

  await player.post(`/api/puzzles/${EASY}/attempt`, { moves: ['a1a8'] });
  await player.post(`/api/puzzles/${HARD}/attempt`, { moves: ['a1a2'] });
  const after = await player.get('/api/puzzles/me/stats');
  assert.equal(after.body.attempted, 2);
  assert.equal(after.body.solved, 1);
  assert.equal(after.body.streak, 0, 'the newest result is a miss');
  assert.equal(after.body.bestStreak, 1);
  assert.equal(after.body.remaining, total - 2);
});

test('every puzzle attempted means an honest exhausted answer, never a repeat', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const player = harness.client();
  await player.register('PuzzleDone', 'puzzledone@example.com');

  // Drain one theme.
  for (let guard = 0; guard < 40; guard += 1) {
    const next = await player.get('/api/puzzles/next?theme=mateIn1');
    if (next.body.exhausted) break;
    await player.post(`/api/puzzles/${next.body.item.id}/attempt`, { moves: [] });
  }
  const drained = await player.get('/api/puzzles/next?theme=mateIn1');
  assert.equal(drained.body.exhausted, true, JSON.stringify(drained.body));
  assert.equal(drained.body.item, null, 'nothing is repeated to fill the board');
  assert.equal(drained.body.remaining, 0);

  // Another theme still has puzzles, and the mixed stream is unaffected.
  const fork = await player.get('/api/puzzles/next?theme=fork');
  assert.equal(fork.status, 200);
  assert.ok(fork.body.item === null || fork.body.item.theme === 'fork');
});
