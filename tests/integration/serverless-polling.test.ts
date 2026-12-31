import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../helpers.js';
import { runMaintenance } from '../../server/services/maintenance.js';

test('HTTP polling replaces socket events for moves and persistent player-only chat', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const white = harness.client();
  const black = harness.client();
  const whiteReg = await white.register('PollWhite', 'poll-white@example.com');
  const blackReg = await black.register('PollBlack', 'poll-black@example.com');
  const spectator = harness.client();
  await spectator.register('PollSpectator', 'poll-spectator@example.com');
  const game = await harness.ctx.games.createGame({
    whiteId: whiteReg.user.id, blackId: blackReg.user.id, mode: 'free',
    timeControl: { category: 'blitz', baseMs: 180_000, incrementMs: 0 },
  });
  harness.ctx.games.useDurablePresence = true;
  assert.equal((await white.post(`/api/games/${game.gameId}/presence`, {})).status, 200);
  assert.equal((await black.post(`/api/games/${game.gameId}/presence`, {})).status, 200);
  const presence = await white.get(`/api/games/${game.gameId}`);
  assert.equal(presence.body.white.connected, true);
  assert.equal(presence.body.black.connected, true);

  const posted = await white.post(`/api/games/${game.gameId}/moves`, {
    version: 1, from: 'e2', to: 'e4', nonce: 'poll-http-move-0001',
  });
  assert.equal(posted.status, 200, JSON.stringify(posted.body));
  const observed = await black.get(`/api/games/${game.gameId}`);
  assert.equal(observed.status, 200);
  assert.equal(observed.body.version, 2);
  assert.equal(observed.body.moves[0].san, 'e4');

  const sent = await white.post(`/api/games/${game.gameId}/chat`, { text: 'Good game!' });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  const history = await black.get(`/api/games/${game.gameId}/chat`);
  assert.equal(history.status, 200);
  assert.deepEqual(history.body.items.map((message: { text: string }) => message.text), ['Good game!']);
  const denied = await spectator.get(`/api/games/${game.gameId}/chat`);
  assert.equal(denied.status, 403);
});

test('serverless maintenance runner completes a durable, overlap-guarded pass', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const result = await runMaintenance(harness.ctx);
  assert.equal(result.skipped, false);
  assert.equal(result.timedOutGames, 0);
  assert.equal(result.abandonedGames, 0);
  assert.equal(result.challengesExpired, 0);
  assert.equal(result.ticketsExpired, 0);
  assert.equal(result.cashItemsExpired, 0);
  assert.equal(result.settlements?.failed.length, 0);
  assert.equal(result.payments?.errors.length, 0);
});

test('HTTP matchmaking status reports a match to the player who was already queued', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const first = harness.client();
  const second = harness.client();
  await first.register('QueueFirst', 'queue-first@example.com');
  await second.register('QueueSecond', 'queue-second@example.com');
  const request = {
    timeControl: { category: 'blitz', baseMs: 180_000, incrementMs: 0 },
    stakeCents: 0,
    ratingRange: 1000,
  };
  const queued = await first.post('/api/matchmaking', request);
  assert.equal(queued.status, 202, JSON.stringify(queued.body));
  const statusBefore = await first.get('/api/matchmaking');
  assert.equal(statusBefore.body.status, 'queued');
  const matched = await second.post('/api/matchmaking', request);
  assert.equal(matched.status, 201, JSON.stringify(matched.body));
  const statusAfter = await first.get('/api/matchmaking');
  assert.equal(statusAfter.body.status, 'matched');
  assert.equal(statusAfter.body.gameId, matched.body.gameId);
});

test('a light pass closes due events on traffic, and leaves providers alone', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const white = harness.client();
  const black = harness.client();
  const admin = harness.client();
  const whiteReg = await white.register('LightWhite', 'light-white@example.com');
  const blackReg = await black.register('LightBlack', 'light-black@example.com');
  await admin.register('LightAdmin', 'light-admin@example.com');
  const adminRow = await harness.db.query('SELECT id FROM users WHERE lower(username)=lower($1)', ['LightAdmin']);
  await harness.db.query(`UPDATE users SET role = 'admin' WHERE id = $1`, [adminRow.rows[0].id]);
  const tournament = await harness.ctx.tournaments.create(String(adminRow.rows[0].id), {
    name: 'Light Arena', maxPlayers: 8, format: 'arena', totalRounds: 2, roundSeconds: 60,
    timeControl: { category: 'blitz', baseMs: 180_000, incrementMs: 2_000 },
  });
  await harness.ctx.tournaments.join(whiteReg.user.id, tournament.id);
  await harness.ctx.tournaments.join(blackReg.user.id, tournament.id);
  await harness.ctx.tournaments.start(String(adminRow.rows[0].id), tournament.id);
  await harness.db.query(`UPDATE tournaments SET ends_at = now() - interval '1 second' WHERE id = $1`, [tournament.id]);

  const light = await runMaintenance(harness.ctx, { scope: 'light' });
  assert.equal(light.skipped, false);
  assert.equal(light.tournamentsFinished, 1, 'the event that ended closes without waiting for a scheduler');
  assert.equal(light.payments, null, 'no provider conversation is started by a page view');
  assert.equal(light.settlements, null);
  assert.equal(light.kyc, null);
  assert.ok(light.adminAlerts, 'the alert queue is drained too');
});
