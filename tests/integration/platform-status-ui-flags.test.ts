import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../helpers.js';

test('platform status publishes one server-side KYC flag for every screen', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const client = harness.client();
  const status = await client.get('/api/status');
  assert.equal(status.status, 200);
  const settings = harness.ctx.kyc.settings();
  // The UI hides every age/identity control unless this flag is true, so the
  // value must be the provider configuration itself — not a client guess.
  assert.equal(status.body.kycEnabled, settings.configured);
  assert.equal(status.body.kycProvider, settings.provider);
  assert.equal(typeof status.body.kycEnabled, 'boolean');
});

test('puzzle practice stats count first attempts, not replays', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const player = harness.client();
  const registered = await player.register('StatsPlayer', 'stats-player@example.com');
  const empty = await player.get('/api/puzzles/me/stats');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, {
    solved: 0, attempted: 0, streak: 0, bestStreak: 0,
    remaining: empty.body.remaining, total: empty.body.total,
  });
  assert.ok(empty.body.total > 0 && empty.body.remaining === empty.body.total);

  const puzzles = await harness.ctx.db.query<{ id: string }>('SELECT id FROM puzzles ORDER BY id LIMIT 3');
  const [first, second, third] = puzzles.rows.map((row) => row.id);
  await harness.ctx.db.query(
    `INSERT INTO puzzle_first_attempts (user_id, puzzle_id, correct, created_at) VALUES
       ($1,$2,TRUE, now() - interval '3 minutes'),
       ($1,$3,TRUE, now() - interval '2 minutes'),
       ($1,$4,FALSE, now() - interval '1 minute')`,
    [registered.user.id, first, second, third],
  );
  // A replay of a puzzle already seen is stored, but it is not a second puzzle.
  await harness.ctx.db.query(
    'INSERT INTO puzzle_attempts (user_id, puzzle_id, correct, rating_delta) VALUES ($1,$2,TRUE,0)',
    [registered.user.id, first],
  );
  const stats = await player.get('/api/puzzles/me/stats');
  assert.equal(stats.status, 200);
  assert.equal(stats.body.solved, 2);
  assert.equal(stats.body.attempted, 3);
  assert.equal(stats.body.remaining, stats.body.total - 3, 'three puzzles are no longer waiting');
  assert.equal(stats.body.bestStreak, 2);
  // The newest attempt was wrong, so the current streak is zero.
  assert.equal(stats.body.streak, 0);
});

test('game history rows carry the persisted rating delta and opponent rating', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const white = harness.client();
  const black = harness.client();
  const whiteReg = await white.register('DeltaWhite', 'delta-white@example.com');
  const blackReg = await black.register('DeltaBlack', 'delta-black@example.com');
  await harness.ctx.games.createGame({
    whiteId: whiteReg.user.id, blackId: blackReg.user.id, mode: 'free',
    timeControl: { category: 'blitz', baseMs: 180_000, incrementMs: 0 },
  });
  const history = await white.get('/api/games?limit=5');
  assert.equal(history.status, 200);
  assert.equal(history.body.items.length, 1);
  const row = history.body.items[0];
  assert.ok(Object.hasOwn(row, 'rating_delta'), 'rating_delta must be present so the row can show ΔRating');
  assert.ok(Object.hasOwn(row, 'opponent_rating'), 'opponent_rating must be present so the row can show the opponent rating');
  assert.equal(row.opponent_rating, 1500);
});
