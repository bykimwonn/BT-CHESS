import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../helpers.js';

/**
 * The pairing sweep exists because two players who tap "play" in the same second
 * used to miss each other: each request saw an empty queue and both went to
 * sleep forever. These tests join simultaneously (in one Promise.all, against the
 * same database) and require a single shared game to come out of it.
 */

const blitz = { category: 'blitz', baseMs: 180_000, incrementMs: 2_000 };

test('two simultaneous free queues pair into one game instead of deadlocking', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const first = harness.client();
  const second = harness.client();
  const firstUser = await first.register('PairOne', 'pair-one@example.com');
  await second.register('PairTwo', 'pair-two@example.com');

  // Same instant, same bucket: the advisory lock decides the order, and the
  // second insert must find and pair with the first ticket.
  const [a, b] = await Promise.all([
    first.post('/api/matchmaking', { timeControl: blitz, stakeCents: 0, ratingRange: 400 }),
    second.post('/api/matchmaking', { timeControl: blitz, stakeCents: 0, ratingRange: 400 }),
  ]);
  assert.ok([201, 202].includes(a.status), JSON.stringify(a.body));
  assert.ok([201, 202].includes(b.status), JSON.stringify(b.body));

  // A queued ticket is re-swept on poll, so a player who lost the race still
  // gets the game without creating a second ticket.
  const firstStatus = await first.get('/api/matchmaking');
  const secondStatus = await second.get('/api/matchmaking');
  assert.equal(firstStatus.status, 200);
  assert.equal(secondStatus.status, 200);
  assert.equal(firstStatus.body.status, 'matched', JSON.stringify(firstStatus.body));
  assert.equal(secondStatus.body.status, 'matched', JSON.stringify(secondStatus.body));
  assert.equal(firstStatus.body.gameId, secondStatus.body.gameId, 'both players land in the same game');

  const game = await first.get(`/api/games/${firstStatus.body.gameId}`);
  assert.equal(game.status, 200);
  const players = [game.body.white.username, game.body.black.username].sort();
  assert.deepEqual(players, [firstUser.user.username, 'PairTwo'].sort());
  assert.equal(game.body.timeControl.category, 'blitz');
  assert.equal(game.body.timeControl.incrementMs, 2_000, 'custom/preset detail survives the ticket');

  // Presence rows are seeded at creation, so neither side flickers "offline"
  // before its first heartbeat arrives. The harness has no sockets, so assert on
  // the durable rows rather than on a live-connection flag.
  const presence = await harness.ctx.db.query<{ n: number }>(
    'SELECT COUNT(*)::int AS n FROM game_presence WHERE game_id = $1', [firstStatus.body.gameId],
  );
  assert.equal(Number(presence.rows[0].n), 2, 'both players start with a presence row');
});

test('a queued ticket stores its time control so a later sweep can complete it', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const loner = harness.client();
  await loner.register('SoloQueue', 'solo-queue@example.com');
  const queued = await loner.post('/api/matchmaking', {
    timeControl: { category: 'custom', baseMs: 420_000, incrementMs: 7_000 },
    stakeCents: 0, ratingRange: 300,
  });
  assert.equal(queued.status, 202, JSON.stringify(queued.body));

  const row = await harness.ctx.db.query<{ time_control: unknown; rating_range: number }>(
    'SELECT time_control, rating_range FROM matchmaking_tickets WHERE user_id = (SELECT id FROM users WHERE username = $1)',
    ['SoloQueue'],
  );
  assert.equal(row.rows.length, 1);
  assert.deepEqual(row.rows[0].time_control, { category: 'custom', baseMs: 420_000, incrementMs: 7_000 });
  assert.equal(Number(row.rows[0].rating_range), 300);

  const cancelled = await loner.delete('/api/matchmaking');
  assert.equal(cancelled.status, 200);
  const stillQueued = await loner.get('/api/matchmaking');
  assert.equal(stillQueued.body.status, 'cancelled', 'a cancelled ticket is not silently re-queued');
});

test('a private invite keeps the creator colour and is reachable through /c/<token>', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const host = harness.client();
  const guest = harness.client();
  await host.register('InviteHost', 'invite-host@example.com');
  await guest.register('InviteGuest', 'invite-guest@example.com');

  const created = await host.post('/api/challenges', {
    kind: 'private', timeControl: blitz, stakeCents: 0, ratingRange: 400, creatorColor: 'black',
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const url: string = created.body.inviteUrl;
  assert.match(url, /^http:\/\/localhost:5173\/c\/[A-Za-z0-9_-]{20,}$/, 'share links use the short form');
  const token = url.split('/c/')[1];

  const preview = await guest.get(`/api/invites/${token}`);
  assert.equal(preview.status, 200);
  assert.equal(preview.body.creatorColor, 'black');
  assert.equal(preview.body.stakeCents, 0);

  const accepted = await guest.post(`/api/challenges/${preview.body.id}/accept`, { inviteToken: token });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));

  const game = await guest.get(`/api/games/${accepted.body.gameId}`);
  assert.equal(game.body.black.username, 'InviteHost', 'the host keeps the colour they chose');
  assert.equal(game.body.white.username, 'InviteGuest');

  // The token is single-use: the same link cannot start a second game.
  const replay = await guest.post(`/api/challenges/${preview.body.id}/accept`, { inviteToken: token });
  assert.ok(replay.status >= 400, `replayed invite rejected, got ${replay.status}`);
});

test('rotating an invite link via POST /invite succeeds and stores a real expiry', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const host = harness.client();
  await host.register('RotateHost', 'rotate-host@example.com');

  const created = await host.post('/api/challenges', {
    kind: 'private', timeControl: blitz, stakeCents: 0, ratingRange: 400,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));

  // Regression: this used to 500 with pg 22007 because the stored timestamptz
  // was re-inserted as String(Date) ("Sat Jan 02 2027 …"). The rotation must
  // return a fresh /c/ link whose preview resolves.
  const rotated = await host.post(`/api/challenges/${created.body.challenge.id}/invite`, {});
  assert.equal(rotated.status, 200, JSON.stringify(rotated.body));
  const url: string = rotated.body.inviteUrl;
  assert.match(url, /\/c\/[A-Za-z0-9_-]{20,}$/);
  const token = url.split('/c/')[1];
  const preview = await host.get(`/api/invites/${token}`);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));

  const stored = await harness.db.query(
    'SELECT expires_at FROM game_invitations WHERE challenge_id = $1 ORDER BY created_at DESC LIMIT 1',
    [created.body.challenge.id],
  );
  assert.ok(stored.rows[0]?.expires_at, 'the rotated invitation row carries an expiry');
});

test('support tickets work signed out and are validated', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const guest = harness.client();
  const created = await guest.post('/api/support/tickets', {
    category: 'feature',
    email: 'stranger@example.com',
    message: 'The board did not load after I tapped the invite link in WhatsApp.',
    page: '/c/abcdefghijklmnopqrstuvwx',
    diagnostics: { viewport: '390×844', latencyMs: 240, route: '/c/abcdefghijklmnopqrstuvwx' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.match(created.body.reference, /^RS-[A-HJ-NP-Z2-9]{6}$/);

  const tooShort = await guest.post('/api/support/tickets', {
    category: 'feature', email: 'stranger@example.com', message: 'broken',
  });
  assert.equal(tooShort.status, 400);

  const badCategory = await guest.post('/api/support/tickets', {
    category: 'refund', email: 'stranger@example.com',
    message: 'Please refund my stake immediately, the game was unfair.',
  });
  assert.equal(badCategory.status, 400);

  const adminOnly = await guest.get('/api/admin/support');
  assert.equal(adminOnly.status, 401, 'ticket contents are operator-only');
});
