import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../helpers.js';

/**
 * The solver plays only their own moves; the server answers for the opponent.
 *
 * Before this, the board let the player move both colours and the attempt
 * required one specific defensive reply, so a real imported mate-in-2 was
 * unsolvable whenever the defence had more than one legal answer. The line here
 * is a genuine Lichess row (mate in 2, black to move).
 */
const LINE = {
  id: 'reply-mate2',
  fen: '8/pp2k1p1/4p1Q1/3p1pK1/1P1q1P2/3B2P1/P4r1r/2R2R2 b - - 1 29',
  solution: ['d4f4', 'g3f4', 'f2g2'],
  theme: 'mateIn2',
};

test('the board answers for the opponent and only the solver moves are verified', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  await harness.db.query(
    `INSERT INTO puzzles (id, fen, solution, theme, rating, source)
     VALUES ($1, $2, ARRAY['d4f4','g3f4','f2g2'], 'mateIn2', 1500, 'test')
     ON CONFLICT (id) DO NOTHING`,
    [LINE.id, LINE.fen],
  );

  const visitor = harness.client();

  // First solver move: accepted, and the opponent's answer comes back.
  const first = await visitor.post(`/api/puzzles/${LINE.id}/reply`, { moves: ['d4f4'] });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.correct, true);
  assert.equal(first.body.complete, false);
  assert.equal(first.body.reply, 'g3f4', 'the defence is played by the server');
  assert.ok(typeof first.body.fen === 'string' && first.body.fen.length > 10, 'the resulting position is returned');

  // A legal but wrong first move is rejected — no rating is touched.
  const wrong = await visitor.post(`/api/puzzles/${LINE.id}/reply`, { moves: ['f2g2'] });
  assert.equal(wrong.status, 200);
  assert.equal(wrong.body.correct, false);
  assert.equal(typeof wrong.body.reason, 'string');

  // The full solver line completes the puzzle.
  const done = await visitor.post(`/api/puzzles/${LINE.id}/reply`, { moves: ['d4f4', 'f2g2'] });
  assert.equal(done.body.correct, true);
  assert.equal(done.body.complete, true);
  assert.equal(done.body.reply, null);

  // A bad second move is rejected too, even after a correct first move.
  const halfRight = await visitor.post(`/api/puzzles/${LINE.id}/reply`, { moves: ['d4f4', 'd3f5'] });
  assert.equal(halfRight.body.correct, false);

  const player = harness.client();
  await player.register('ReplySolver', 'replysolver@example.com');

  // The attempt accepts the solver's own moves — this is what the page submits.
  const solverOnly = await player.post(`/api/puzzles/${LINE.id}/attempt`, { moves: ['d4f4', 'f2g2'] });
  assert.equal(solverOnly.status, 200, JSON.stringify(solverOnly.body));
  assert.equal(solverOnly.body.correct, true, 'solver moves alone are enough');
  // The rating change now depends on the puzzle's difficulty, so it is signed
  // rather than a fixed +8: a solve pays, and only the first attempt pays at all.
  assert.equal(solverOnly.body.rated, true);
  assert.ok(solverOnly.body.ratingDelta > 0, `a solve pays points (${solverOnly.body.ratingDelta})`);
  assert.equal(solverOnly.body.difficulty.label, 'Intermediate');

  const player2 = harness.client();
  await player2.register('ReplySolverTwo', 'replysolver2@example.com');

  // The whole line, opponent reply included, keeps working for older clients.
  const fullLine = await player2.post(`/api/puzzles/${LINE.id}/attempt`, { moves: LINE.solution });
  assert.equal(fullLine.body.correct, true, 'a full line is still accepted');

  const player3 = harness.client();
  await player3.register('ReplySolverThree', 'replysolver3@example.com');

  // Stopping early is not a solution.
  const partial = await player3.post(`/api/puzzles/${LINE.id}/attempt`, { moves: ['d4f4'] });
  assert.equal(partial.body.correct, false);
  assert.equal(partial.body.rated, true, 'stopping early is a rated miss');
  assert.ok(partial.body.ratingDelta < 0, `a miss costs points (${partial.body.ratingDelta})`);
});
