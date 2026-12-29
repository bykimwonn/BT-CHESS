import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, createStakedGame, makeUsers } from '../helpers.js';

/**
 * Aborting is the honest exit from a game that never really started. It must be
 * available only before real play, it must refund both stakes with no fee, and it
 * must never move a rating or a tournament point.
 */

const freeGame = (harness: any, whiteId: string, blackId: string) => harness.ctx.games.createGame({
  whiteId, blackId, mode: 'free',
  timeControl: { category: 'blitz', baseMs: 180_000, incrementMs: 0 },
});

test('a game with no moves can be aborted and becomes a void with no rating change', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { whiteId, blackId, black } = await makeUsers(harness, 'Abort');
  const { gameId } = await freeGame(harness, whiteId, blackId);

  const ratingsBefore = await harness.ctx.db.query('SELECT user_id, rating FROM profiles WHERE user_id IN ($1,$2) ORDER BY user_id', [whiteId, blackId]);

  await harness.ctx.games.abort(whiteId, gameId);

  const snapshot = await harness.ctx.games.getSnapshot(gameId);
  assert.equal(snapshot.status, 'finished');
  assert.equal(snapshot.result, 'void');
  assert.equal(snapshot.termination, 'void');

  const ratingsAfter = await harness.ctx.db.query('SELECT user_id, rating FROM profiles WHERE user_id IN ($1,$2) ORDER BY user_id', [whiteId, blackId]);
  assert.deepEqual(ratingsAfter.rows, ratingsBefore.rows, 'an abort never touches a rating');

  const audit = await harness.ctx.db.query("SELECT payload FROM audit_events WHERE event='game.aborted' ORDER BY created_at DESC LIMIT 1");
  assert.equal(audit.rows.length, 1);
  assert.equal(Number(audit.rows[0].payload.plies), 0);

  // Both players can see the finished game; a second abort is a conflict.
  const seen = await black.get('/api/games?limit=5');
  assert.equal(seen.body.items[0].status, 'finished');
  await assert.rejects(() => harness.ctx.games.abort(blackId, gameId), /already finished/i);
});

test('one move is still abortable, two moves are not', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { whiteId, blackId } = await makeUsers(harness, 'Plies');

  const early = await freeGame(harness, whiteId, blackId);
  await harness.ctx.games.submitMove(whiteId, { gameId: early.gameId, version: 1, from: 'e2', to: 'e4', nonce: 'abort-nonce-1' });
  await harness.ctx.games.abort(blackId, early.gameId);
  assert.equal((await harness.ctx.games.getSnapshot(early.gameId)).result, 'void');

  const played = await freeGame(harness, whiteId, blackId);
  await harness.ctx.games.submitMove(whiteId, { gameId: played.gameId, version: 1, from: 'e2', to: 'e4', nonce: 'abort-nonce-2' });
  await harness.ctx.games.submitMove(blackId, { gameId: played.gameId, version: 2, from: 'e7', to: 'e5', nonce: 'abort-nonce-3' });
  await assert.rejects(() => harness.ctx.games.abort(whiteId, played.gameId), /resign it instead/i);
  const stillActive = await harness.ctx.games.getSnapshot(played.gameId);
  assert.equal(stillActive.status, 'active', 'a refused abort leaves the game untouched');

  // The history rows the UI reads carry the same decision, so no client guesses.
  const list = await harness.ctx.games.listGames(whiteId, { limit: 10 });
  const rows = new Map(list.map((row: any) => [String(row.id), row]));
  assert.equal(Number(rows.get(played.gameId)?.ply_count), 2);
  assert.equal(rows.get(played.gameId)?.abortable, false);
  assert.equal(rows.get(early.gameId)?.abortable, false, 'the aborted game is finished now');
});

test('a staked abort refunds both stakes in full with no fee', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { whiteId, blackId } = await makeUsers(harness, 'StakeAbort');
  const { gameId } = await createStakedGame(harness.ctx, whiteId, blackId, 100, 500);

  const before = {
    white: await harness.ctx.ledger.walletView(whiteId),
    black: await harness.ctx.ledger.walletView(blackId),
  };
  assert.equal(before.white.reservedCents, 100, 'the stake is held while the game is live');
  assert.equal(before.black.reservedCents, 100);

  await harness.ctx.games.abort(whiteId, gameId);

  const settlement = await harness.ctx.settlement.getForGame(gameId);
  assert.equal(settlement.status, 'posted');
  assert.equal(Number(settlement.fee_cents), 0, 'a void match never charges the platform fee');
  assert.equal(Number(settlement.payout_cents), 100);

  const after = {
    white: await harness.ctx.ledger.walletView(whiteId),
    black: await harness.ctx.ledger.walletView(blackId),
  };
  assert.equal(after.white.availableCents, before.white.availableCents + 100);
  assert.equal(after.white.reservedCents, 0);
  assert.equal(after.black.availableCents, before.black.availableCents + 100);
  assert.equal(after.black.reservedCents, 0);

  // Cash play keeps the stronger guard: after two plies only resignation exists.
  const later = await createStakedGame(harness.ctx, whiteId, blackId, 100, 500);
  await harness.ctx.games.submitMove(whiteId, { gameId: later.gameId, version: 1, from: 'e2', to: 'e4', nonce: 'stake-nonce-1' });
  await harness.ctx.games.submitMove(blackId, { gameId: later.gameId, version: 2, from: 'e7', to: 'e5', nonce: 'stake-nonce-2' });
  await assert.rejects(() => harness.ctx.games.abort(blackId, later.gameId), /resign it instead/i);
});

test('an unstarted seat can be closed without touching anyone\'s balance', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { whiteId, blackId } = await makeUsers(harness, 'Waiting');
  const { gameId } = await freeGame(harness, whiteId, blackId);
  // A posted-but-unaccepted seat has no opponent yet and holds no money.
  await harness.ctx.db.query("UPDATE games SET status = 'waiting' WHERE id = $1", [gameId]);

  await harness.ctx.games.abort(whiteId, gameId);
  const closed = await harness.ctx.db.query('SELECT status, result, termination, ended_at FROM games WHERE id = $1', [gameId]);
  assert.equal(closed.rows[0].status, 'finished');
  assert.equal(closed.rows[0].result, 'void');
  assert.equal(closed.rows[0].termination, 'void');
  assert.ok(closed.rows[0].ended_at, 'a closed seat is timestamped');
  const settlements = await harness.ctx.db.query('SELECT id FROM settlements WHERE game_id = $1', [gameId]);
  assert.equal(settlements.rows.length, 0, 'no money moved, so there is nothing to settle');

  const listed = await harness.ctx.games.listGames(whiteId, { limit: 5 });
  assert.equal(listed.find((row: any) => String(row.id) === gameId)?.abortable, false);
});

test('only a seated player may abort, and the endpoint is authenticated', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { whiteId, blackId, white } = await makeUsers(harness, 'AbortRights');
  const { gameId } = await freeGame(harness, whiteId, blackId);

  const onlooker = harness.client();
  const registered = await onlooker.register('AbortOnlooker', 'abort-onlooker@example.com');
  await assert.rejects(() => harness.ctx.games.abort(registered.user.id, gameId), /not a player/i);

  const anonymous = harness.client();
  const unauthenticated = await anonymous.post(`/api/games/${gameId}/abort`, {});
  assert.equal(unauthenticated.status, 401);

  const ok = await white.post(`/api/games/${gameId}/abort`, {});
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal((await harness.ctx.games.getSnapshot(gameId)).result, 'void');

  // A spectator still cannot abort, and the seated opponent can still read it.
  const rejected = await onlooker.post(`/api/games/${gameId}/abort`, {});
  assert.equal(rejected.status, 403);
});
