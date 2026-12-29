import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../helpers.js';

/**
 * The puzzle endpoints after the Lichess import: filters, exclusion, and the
 * verification rule that used to make every non-mate puzzle unsolvable.
 */
test('puzzle filters, next-exclusion and non-mate verification', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  // A fork puzzle that does not end in mate — the shape the Lichess import adds
  // in the thousands, and the shape the old verifier could never accept.
  await harness.db.query(
    `INSERT INTO puzzles (id, fen, solution, theme, rating, source)
     VALUES ('fork-test', 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w - - 0 1', ARRAY['a2a3'], 'fork', 1500, 'test')
     ON CONFLICT (id) DO NOTHING`,
  );

  const anonymous = harness.client();

  const mateOnly = await anonymous.get('/api/puzzles?theme=mateIn1&limit=10');
  assert.equal(mateOnly.status, 200, JSON.stringify(mateOnly.body));
  assert.ok(mateOnly.body.items.length > 0, 'seeded mate puzzles are returned');
  assert.ok(mateOnly.body.items.every((item: any) => item.theme === 'mateIn1'), 'theme filter is exclusive');

  const band = await anonymous.get('/api/puzzles?minRating=1500&maxRating=1500');
  assert.equal(band.status, 200, JSON.stringify(band.body));
  assert.ok(band.body.items.length > 0);
  assert.ok(band.body.items.every((item: any) => item.rating === 1500), 'rating band is inclusive and exclusive');

  const tooMany = await anonymous.get('/api/puzzles?limit=500');
  assert.equal(tooMany.status, 400, 'an oversized limit is rejected rather than unbounded');

  // "Next puzzle" must move: the same nearest puzzle cannot come back.
  const first = await anonymous.get('/api/puzzles/next?rating=1500');
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const firstId = first.body.item.id as string;
  const second = await anonymous.get(`/api/puzzles/next?rating=1500&exclude=${encodeURIComponent(firstId)}`);
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.notEqual(second.body.item.id, firstId, 'the excluded puzzle is not offered again');
  // The band widens 100 → 250 → 600 → anything; `null` means "the whole set".
  assert.ok(second.body.band === null || typeof second.body.band === 'number', 'the widening band is reported');
  assert.equal(typeof second.body.remaining, 'number', 'the queue says how much is left');

  const player = harness.client();
  await player.register('PuzzleCurator', 'puzzlecurator@example.com');

  const nonMate = await player.post('/api/puzzles/fork-test/attempt', { moves: ['a2a3'] });
  assert.equal(nonMate.status, 200, JSON.stringify(nonMate.body));
  assert.equal(nonMate.body.correct, true, 'exact solution on a non-mate puzzle counts as correct');
  assert.equal(nonMate.body.rated, true);
  assert.ok(nonMate.body.ratingDelta > 0, 'a solve pays rating');

  // Mate puzzles keep the strict rule: a legal but non-mating line is wrong.
  const wrongMate = await player.post('/api/puzzles/back-rank-a/attempt', { moves: ['a1a2'] });
  assert.equal(wrongMate.status, 200, JSON.stringify(wrongMate.body));
  assert.equal(wrongMate.body.correct, false);
  assert.ok(wrongMate.body.ratingDelta < 0, 'a miss costs rating');
  assert.ok(Array.isArray(wrongMate.body.solution), 'the answer is shown after the miss');
});
