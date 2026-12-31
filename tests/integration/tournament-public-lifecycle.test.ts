import { test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * Tournaments as the public sees them, and as they end themselves.
 *
 * The rule that shapes every test here: reading is open, joining is gated, and
 * money only moves through the ledger. Nothing on a public page is anything a
 * player did not choose to show — no email, no phone, no document.
 */

process.env.TOURNAMENT_STAKED_ENABLED = 'true';
process.env.ID_HASH_SECRET = 'integration-test-id-hash-secret-0123456789';

const { createHarness, makeUsers, createAdmin, fundUser } = await import('../helpers.js');

const BLITZ = { category: 'blitz' as const, baseMs: 180_000, incrementMs: 2_000 };
const JPEG = `data:image/jpeg;base64,${Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]).toString('base64')}`;

test('anyone with the link can read a tournament, and it exposes nothing private', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { whiteId, blackId, white } = await makeUsers(harness, 'Public');

  const tournament = await harness.ctx.tournaments.create(whiteId, {
    name: 'Open Swiss Night', timeControl: BLITZ, maxPlayers: 8, format: 'swiss', totalRounds: 2,
  });
  await harness.ctx.tournaments.join(whiteId, tournament.id);
  await harness.ctx.tournaments.join(blackId, tournament.id);

  // A client with no cookies at all: a visitor who has never signed in.
  const visitor = harness.client();
  const page = await visitor.get(`/api/tournaments/${tournament.id}`);
  assert.equal(page.status, 200, JSON.stringify(page.body));
  assert.equal(page.body.tournament.name, 'Open Swiss Night');
  assert.equal(page.body.participants.length, 2);
  for (const participant of page.body.participants) {
    assert.deepEqual(
      Object.keys(participant).sort(),
      ['displayName', 'rating', 'userId', 'username'],
      'a public participant is a name and a rating, nothing else',
    );
  }

  // The raw response cannot contain a private field even by accident.
  const raw = JSON.stringify(page.body).toLowerCase();
  for (const forbidden of ['"email"', '"phone"', 'id_number', 'idnumber', 'mobile_money', 'national_id', 'password']) {
    assert.equal(raw.includes(forbidden), false, `${forbidden} must never appear on a public page`);
  }

  // The list is public too.
  const list = await visitor.get('/api/tournaments');
  assert.equal(list.status, 200);
  assert.equal(list.body.items.some((item: any) => item.id === tournament.id), true);
});

test('joining a money tournament refuses an unverified player while reading stays open', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const admin = await createAdmin(harness.ctx, 'GateAdmin', 'gate-admin@example.com');
  const { whiteId, blackId } = await makeUsers(harness, 'Gate');

  const tournament = await harness.ctx.tournaments.create(admin.id, {
    name: 'Staked Blitz Cup', timeControl: BLITZ, maxPlayers: 8, format: 'arena',
    stakeCents: 500, minEntryCents: 500, totalRounds: 3, roundSeconds: 300,
  });
  assert.equal(tournament.money, 'staked');

  const outsider = harness.client();
  const view = await outsider.get(`/api/tournaments/${tournament.id}`);
  assert.equal(view.status, 200, 'a staked event is still readable by anybody');

  const gate = await harness.ctx.tournaments.eligibilityFor(whiteId, tournament.id);
  assert.equal(gate.eligible, false);
  assert.equal(gate.identityRequired, true);
  assert.equal(gate.identityVerified, false);
  await assert.rejects(
    () => harness.ctx.tournaments.join(whiteId, tournament.id),
    /National ID verification is required/i,
  );

  // Verify both players, then the same join succeeds and still costs nothing to
  // register: the stake is reserved per board, not on entry.
  for (const [userId, number] of [[whiteId, '63-333333-C-33'], [blackId, '63-444444-D-44']] as const) {
    await harness.ctx.nationalId.submit(userId, { image: JPEG, idNumber: number });
  }
  for (const item of await harness.ctx.nationalId.pending()) {
    await harness.ctx.nationalId.decide(admin.id, item.id, 'approve', 'Document matches the account holder');
  }
  const afterGate = await harness.ctx.tournaments.eligibilityFor(whiteId, tournament.id);
  assert.equal(afterGate.identityVerified, true);
  assert.equal(afterGate.eligible, false, 'the wallet must also cover one board');
  assert.match(String(afterGate.reason), /available in your wallet/);
});

test('an Arena past its end time finishes itself and voids the boards still running', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const admin = await createAdmin(harness.ctx, 'ArenaAdmin', 'arena-admin@example.com');
  const { whiteId, blackId } = await makeUsers(harness, 'Arena');

  const tournament = await harness.ctx.tournaments.create(admin.id, {
    name: 'Sixty Second Arena', timeControl: BLITZ, maxPlayers: 8, format: 'arena',
    totalRounds: 2, roundSeconds: 60,
  });
  assert.ok(tournament.endsAt, 'an Arena always knows when it ends');
  await harness.ctx.tournaments.join(whiteId, tournament.id);
  await harness.ctx.tournaments.join(blackId, tournament.id);
  const started = await harness.ctx.tournaments.start(admin.id, tournament.id);
  assert.equal(started.pairings.length, 1, 'two players make one board');

  // Move the end time into the past: the sweeper must close the event and, since
  // the board never finished, void it rather than declare a winner.
  await harness.db.query(`UPDATE tournaments SET ends_at = now() - interval '1 minute' WHERE id = $1`, [tournament.id]);
  const swept = await harness.ctx.tournaments.sweep();
  assert.deepEqual(swept.finished, [tournament.id]);

  const row = await harness.db.query('SELECT status, completed_at FROM tournaments WHERE id = $1', [tournament.id]);
  assert.equal(row.rows[0].status, 'finished');
  assert.ok(row.rows[0].completed_at);

  const board = await harness.db.query(
    'SELECT status, result, termination FROM games WHERE tournament_id = $1', [tournament.id],
  );
  assert.equal(board.rows[0].status, 'finished');
  assert.equal(board.rows[0].result, 'void');
  assert.equal(board.rows[0].termination, 'void');

  const lifecycle = await harness.db.query(
    'SELECT kind FROM tournament_lifecycle_events WHERE tournament_id = $1', [tournament.id],
  );
  assert.deepEqual(lifecycle.rows.map((r: any) => r.kind), ['auto_finished']);

  // A second sweep is a no-op: the guard is what makes it safe to run every 30s.
  const again = await harness.ctx.tournaments.sweep();
  assert.deepEqual(again.finished, []);
});

test('an event nobody joined cancels ten minutes after its start time', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const admin = await createAdmin(harness.ctx, 'EmptyAdmin', 'empty-admin@example.com');
  const { whiteId } = await makeUsers(harness, 'Empty');

  const soon = new Date(Date.now() - 11 * 60_000).toISOString();
  const tournament = await harness.ctx.tournaments.create(admin.id, {
    name: 'Nobody Came Swiss', timeControl: BLITZ, maxPlayers: 8, format: 'swiss', totalRounds: 3,
    startsAt: soon,
  });
  await harness.ctx.tournaments.join(whiteId, tournament.id);

  // Nine minutes in: still waiting for a second player.
  const early = await harness.ctx.tournaments.sweep({ now: new Date(Date.now() - 9 * 60_000) });
  assert.deepEqual(early.cancelled, []);
  const stillOpen = await harness.db.query('SELECT status FROM tournaments WHERE id = $1', [tournament.id]);
  assert.equal(stillOpen.rows[0].status, 'registration');

  const swept = await harness.ctx.tournaments.sweep();
  assert.deepEqual(swept.cancelled, [tournament.id]);
  const row = await harness.db.query('SELECT status, cancel_reason FROM tournaments WHERE id = $1', [tournament.id]);
  assert.equal(row.rows[0].status, 'cancelled');
  assert.equal(row.rows[0].cancel_reason, 'Cancelled — fewer than 2 players joined.');

  // And the public page explains it in the same words.
  const page = await harness.client().get(`/api/tournaments/${tournament.id}`);
  assert.equal(page.body.tournament.status, 'cancelled');
  assert.equal(page.body.tournament.cancelReason, 'Cancelled — fewer than 2 players joined.');
});

test('a Swiss event finishes when its final round is over, and not before', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const admin = await createAdmin(harness.ctx, 'SwissAdmin', 'swiss-admin@example.com');
  const { whiteId, blackId } = await makeUsers(harness, 'Swiss');

  const tournament = await harness.ctx.tournaments.create(admin.id, {
    name: 'One Round Swiss', timeControl: BLITZ, maxPlayers: 8, format: 'swiss', totalRounds: 1,
  });
  await harness.ctx.tournaments.join(whiteId, tournament.id);
  await harness.ctx.tournaments.join(blackId, tournament.id);
  await harness.ctx.tournaments.start(admin.id, tournament.id);

  const during = await harness.ctx.tournaments.sweep();
  assert.deepEqual(during.finished, [], 'a running final round does not end the event');

  const board = await harness.db.query('SELECT game_id, white_id FROM tournament_pairings WHERE tournament_id = $1', [tournament.id]);
  const blackIs = board.rows[0].white_id === whiteId ? blackId : whiteId;
  await harness.ctx.games.resign(blackIs, String(board.rows[0].game_id));

  const after = await harness.ctx.tournaments.sweep();
  assert.deepEqual(after.finished, [tournament.id], 'the last game of the last round closes the event');
  const row = await harness.db.query('SELECT status FROM tournaments WHERE id = $1', [tournament.id]);
  assert.equal(row.rows[0].status, 'finished');
});

test('an empty test tournament deletes, while settled money refuses with a 409', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const admin = await createAdmin(harness.ctx, 'DeleteAdmin', 'delete-admin@example.com');
  const { whiteId, blackId } = await makeUsers(harness, 'Delete');

  // A free event nobody played: nothing in the ledger, so it can go.
  const empty = await harness.ctx.tournaments.create(admin.id, {
    name: 'Test Night', timeControl: BLITZ, maxPlayers: 8, format: 'swiss', totalRounds: 1,
  });
  const removed = await harness.ctx.tournaments.deleteTournament(admin.id, empty.id);
  assert.deepEqual(removed, { deleted: true });
  const gone = await harness.db.query('SELECT 1 FROM tournaments WHERE id = $1', [empty.id]);
  assert.equal(gone.rows.length, 0);
  // The trail survives the row: that is the point of not using a foreign key.
  const trail = await harness.db.query(
    'SELECT kind FROM tournament_lifecycle_events WHERE tournament_id = $1', [empty.id],
  );
  assert.deepEqual(trail.rows.map((r: any) => r.kind), ['deleted']);

  // A finished staked event has a posted settlement, so it cannot be deleted.
  const staked = await harness.ctx.tournaments.create(admin.id, {
    name: 'Paid Board Night', timeControl: BLITZ, maxPlayers: 8, format: 'swiss', totalRounds: 1,
    stakeCents: 400, minEntryCents: 400,
  });
  for (const [userId, number] of [[whiteId, '63-555555-E-55'], [blackId, '63-666666-F-66']] as const) {
    await harness.ctx.nationalId.submit(userId, { image: JPEG, idNumber: number });
  }
  for (const item of await harness.ctx.nationalId.pending()) {
    await harness.ctx.nationalId.decide(admin.id, item.id, 'approve', 'Document matches the account holder');
  }
  // The wallet must cover one board before the server will pair it.
  await fundUser(harness.ctx, whiteId, 2_000);
  await fundUser(harness.ctx, blackId, 2_000);
  await harness.ctx.tournaments.join(whiteId, staked.id);
  await harness.ctx.tournaments.join(blackId, staked.id);
  await harness.ctx.tournaments.start(admin.id, staked.id);

  const board = await harness.db.query(
    'SELECT game_id FROM tournament_pairings WHERE tournament_id = $1', [staked.id],
  );
  const gameId = String(board.rows[0].game_id);
  await harness.ctx.games.resign(whiteId, gameId);
  // Settle the board through the ordinary path so the money is real.
  await harness.ctx.settlement.settlePending();
  const settled = await harness.db.query(
    "SELECT status FROM settlements WHERE game_id = $1", [gameId],
  );
  assert.equal(settled.rows[0]?.status, 'posted', 'the board money has moved');

  await assert.rejects(
    () => harness.ctx.tournaments.deleteTournament(admin.id, staked.id),
    (error: any) => error.status === 409 && /cannot be deleted/i.test(error.message),
  );

  // The event is still open, so it closes itself first (its only round is over).
  const closed = await harness.ctx.tournaments.sweep();
  assert.deepEqual(closed.finished, [staked.id]);

  // Archive is the answer that keeps the ledger honest and the list clean.
  assert.deepEqual(await harness.ctx.tournaments.archive(admin.id, staked.id, 'Test event with settled money'), { archived: true });
  const listed = await harness.ctx.tournaments.list();
  assert.equal(listed.some((item) => item.id === staked.id), false, 'an archived event leaves the list');
});

test('an Arena from before end times existed closes itself once it has gone quiet', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const admin = await createAdmin(harness.ctx, 'LegacyAdmin', 'legacy-admin@example.com');
  const { whiteId, blackId } = await makeUsers(harness, 'Legacy');

  const tournament = await harness.ctx.tournaments.create(admin.id, {
    name: 'Legacy Arena', timeControl: BLITZ, maxPlayers: 8, format: 'arena',
    totalRounds: 2, roundSeconds: 60,
  });
  await harness.ctx.tournaments.join(whiteId, tournament.id);
  await harness.ctx.tournaments.join(blackId, tournament.id);
  await harness.ctx.tournaments.start(admin.id, tournament.id);
  const board = await harness.db.query(
    'SELECT game_id, white_id FROM tournament_pairings WHERE tournament_id = $1', [tournament.id],
  );
  const loser = board.rows[0].white_id === whiteId ? blackId : whiteId;
  await harness.ctx.games.resign(loser, String(board.rows[0].game_id));

  // The row a pre-024 Arena left behind: no end time at all.
  await harness.db.query('UPDATE tournaments SET ends_at = NULL WHERE id = $1', [tournament.id]);

  // The board finished a moment ago, so the event is not quiet yet.
  const early = await harness.ctx.tournaments.sweep();
  assert.deepEqual(early.finished, [], 'a board that just ended is not an abandoned Arena');

  // A quarter of an hour of nothing closes it rather than leaving it open forever.
  await harness.db.query(
    `UPDATE games SET ended_at = now() - interval '20 minutes' WHERE tournament_id = $1`,
    [tournament.id],
  );
  const swept = await harness.ctx.tournaments.sweep();
  assert.deepEqual(swept.finished, [tournament.id]);

  const row = await harness.db.query('SELECT status FROM tournaments WHERE id = $1', [tournament.id]);
  assert.equal(row.rows[0].status, 'finished');

  // The finished board keeps its real result: a won game is not voided by time.
  const kept = await harness.db.query('SELECT result FROM games WHERE tournament_id = $1', [tournament.id]);
  assert.notEqual(kept.rows[0].result, 'void');
});
