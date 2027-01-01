import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, makeUsers } from '../helpers.js';

/**
 * One-tap quick match, player search and direct challenges.
 *
 * These tests exercise the rules that a client must not be able to talk its way
 * out of: one ticket per player, no pairing with a closed tab, an invite that only
 * its target can see or answer, and a cancel/accept race that always produces
 * exactly one outcome.
 */

const blitz = { category: 'blitz', baseMs: 300_000, incrementMs: 0 };
const rapid = { category: 'rapid', baseMs: 600_000, incrementMs: 0 };

async function queuedTicket(harness: any, userId: string) {
  const result = await harness.ctx.db.query(
    `SELECT * FROM matchmaking_tickets WHERE user_id = $1 AND status = 'queued'`, [userId],
  );
  return result.rows;
}

test('quick match: one tap queues, a double tap still leaves one entry', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const solo = harness.client();
  const registered = await solo.register('QuickTap', 'quick-tap@example.com');

  // Two taps in the same instant, in two different buckets: the unique index and
  // the recovery path must still leave exactly one queue entry.
  const [first, second] = await Promise.all([
    solo.post('/api/matchmaking', { timeControl: blitz, stakeCents: 0, ratingRange: 300 }),
    solo.post('/api/matchmaking', { timeControl: rapid, stakeCents: 0, ratingRange: 300 }),
  ]);
  for (const response of [first, second]) {
    assert.ok([201, 202].includes(response.status), JSON.stringify(response.body));
    assert.ok(['queued', 'matched'].includes(response.body.status), JSON.stringify(response.body));
    assert.ok(response.body.ticketId, 'a tap always answers with a ticket');
  }
  const queued = await queuedTicket(harness, registered.user.id);
  assert.equal(queued.length, 1, 'a double tap cannot create two queue entries');

  // The player is told which control they are actually waiting for.
  const status = await solo.get('/api/matchmaking');
  assert.equal(status.body.status, 'queued');
  assert.equal(status.body.ticketId, queued[0].id);
  const control = queued[0].time_control as { baseMs: number };
  assert.ok([blitz.baseMs, rapid.baseMs].includes(control.baseMs));
});

test('quick match: a tab that stopped polling is not matched with a real player', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const gone = harness.client();
  const waiting = harness.client();
  const goneUser = await gone.register('ClosedTab', 'closed-tab@example.com');
  await waiting.register('StillHere', 'still-here@example.com');

  const first = await gone.post('/api/matchmaking', { timeControl: blitz, stakeCents: 0, ratingRange: 400 });
  assert.equal(first.body.status, 'queued');

  // The tab is closed: no more heartbeats arrive. Nothing else changes.
  await harness.ctx.db.query(
    `UPDATE matchmaking_tickets SET last_heartbeat_at = now() - interval '2 minutes'
      WHERE user_id = $1`, [goneUser.user.id],
  );

  const second = await waiting.post('/api/matchmaking', { timeControl: blitz, stakeCents: 0, ratingRange: 400 });
  assert.equal(second.body.status, 'queued', 'the closed tab must not be paired');

  // The player who is really here is still offered to the next arrival.
  const third = harness.client();
  await third.register('FreshTab', 'fresh-tab@example.com');
  const thirdJoin = await third.post('/api/matchmaking', { timeControl: blitz, stakeCents: 0, ratingRange: 400 });
  assert.equal(thirdJoin.body.status, 'matched', 'a live tab is still matchable');
});

test('quick match: leaving the queue cannot produce both a bot game and a human one', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const lone = harness.client();
  const other = harness.client();
  const loneUser = await lone.register('RaceOne', 'race-one@example.com');
  await other.register('RaceTwo', 'race-two@example.com');

  // The player waits, then a human arrives — and the cancel is sent at the same
  // moment the bot button would have started a game.
  await lone.post('/api/matchmaking', { timeControl: blitz, stakeCents: 0, ratingRange: 400 });
  const arriving = other.post('/api/matchmaking', { timeControl: blitz, stakeCents: 0, ratingRange: 400 });
  const leaving = lone.delete('/api/matchmaking');
  const [joined, left] = await Promise.all([arriving, leaving]);

  // Exactly one of the two orderings happened, and the answer names it.
  const matched = joined.body.status === 'matched' ? joined.body : null;
  const loneSaysMatched = left.body.status === 'matched';
  if (loneSaysMatched) {
    assert.ok(left.body.gameId, 'a matched answer carries the game to open');
    if (matched) assert.equal(left.body.gameId, matched.gameId, 'both sides name the same game');
  } else {
    assert.equal(left.body.status, 'cancelled');
    assert.equal(matched, null, 'if the cancel won, no human was paired with the leaver');
  }

  // Either way: one game at most, and never two tickets left queued for one player.
  const queued = await queuedTicket(harness, loneUser.user.id);
  assert.equal(queued.length, 0, 'the leaver is out of the queue');
  const games = await harness.ctx.db.query(
    `SELECT id FROM games WHERE white_id = $1 OR black_id = $1`, [loneUser.user.id],
  );
  assert.ok(games.rows.length <= 1, 'at most one game exists for the leaver');
});

test('quick match: several boards are allowed, the cap refuses with the open games', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { white, black } = await makeUsers(harness, 'Busy');
  const playOpenGame = async () => {
    const challenge = await white.post('/api/challenges', {
      kind: 'open', timeControl: blitz, stakeCents: 0, ratingRange: 400,
    });
    assert.equal(challenge.status, 201, JSON.stringify(challenge.body));
    const accepted = await black.post(`/api/challenges/${challenge.body.challenge.id}/accept`, {});
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  };

  // Under the multi-game rule one unfinished board no longer blocks the queue:
  // the player may search while it waits (the switcher on /play is how they get
  // back to it). Only the cap itself refuses.
  await playOpenGame();
  const join = await white.post('/api/matchmaking', { timeControl: blitz, stakeCents: 0, ratingRange: 300 });
  assert.equal(join.status, 202, 'a player with one active game may still queue');

  for (let game = 2; game <= 8; game += 1) await playOpenGame();

  const cappedJoin = await white.post('/api/matchmaking', { timeControl: blitz, stakeCents: 0, ratingRange: 300 });
  assert.equal(cappedJoin.status, 409, 'a player at the active-game cap cannot queue');
  assert.equal(cappedJoin.body.error.detail.limited, 'max_active_games');
  assert.equal(cappedJoin.body.error.detail.activeGames.length, 8, 'the refusal carries every open game for Resume links');
});

test('bot fallback: a win earns no crown, no rating, no money and no ladder step', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const player = harness.client();
  const registered = await player.register('FallbackFan', 'fallback-fan@example.com');

  const before = await player.get('/api/me');
  const ladderBefore = await player.get('/api/bots/ladder');
  const started = await player.post('/api/bots/games', {
    botId: 'bot-20', colour: 'black', source: 'quick_fallback', timeControl: blitz,
  });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  assert.equal(started.body.source, 'quick_fallback');
  assert.equal(started.body.timeControl.baseMs, blitz.baseMs, 'the fallback keeps the control it stood in for');

  // Fool's mate, played out with the player as Black: a real checkmate, so the
  // only thing that can refuse a crown is the source of the game.
  const finished = await player.post(`/api/bots/games/${started.body.gameId}/finish`, {
    moves: ['f2f3', 'e7e5', 'g2g4', 'd8h4'],
  });
  assert.equal(finished.status, 200, JSON.stringify(finished.body));
  assert.equal(finished.body.result, 'win');
  assert.equal(finished.body.crownAwarded, false, 'a fallback game never crowns');
  assert.equal(finished.body.source, 'quick_fallback');

  const after = await player.get('/api/me');
  assert.equal(after.body.rating, before.body.rating, 'a bot game never moves a rating');
  const ladderAfter = await player.get('/api/bots/ladder');
  assert.equal(ladderAfter.body.defeated, ladderBefore.body.defeated);
  assert.equal(ladderAfter.body.unlockedThrough, ladderBefore.body.unlockedThrough, 'and never unlocks a level');

  const crowns = await harness.ctx.db.query('SELECT 1 FROM bot_crowns WHERE user_id = $1', [registered.user.id]);
  assert.equal(crowns.rows.length, 0);
  const ledger = await harness.ctx.db.query(
    `SELECT 1 FROM ledger_entries le JOIN wallet_accounts wa ON wa.id = le.wallet_account_id
      WHERE wa.owner_type = 'user' AND wa.owner_id = $1`, [registered.user.id],
  );
  assert.equal(ledger.rows.length, 0, 'no money moves for a bot game');

  // It is still visible to the player, labelled as a bot.
  const history = await player.get('/api/bots/games');
  const row = history.body.items.find((entry: { id: string }) => entry.id === started.body.gameId);
  assert.ok(row, 'the finished fallback game is listed');
  assert.match(String(row.opponent), /^\[BOT\]/, 'history labels the opponent as a bot');
  assert.equal(row.source, 'quick_fallback');
});

test('bot fallback: a ladder game still crowns exactly as before', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const player = harness.client();
  await player.register('LadderStillWorks', 'ladder-still@example.com');
  const started = await player.post('/api/bots/games', { botId: 'bot-01', colour: 'black' });
  assert.equal(started.body.source, 'ladder');
  const finished = await player.post(`/api/bots/games/${started.body.gameId}/finish`, {
    moves: ['f2f3', 'e7e5', 'g2g4', 'd8h4'],
  });
  assert.equal(finished.body.crownAwarded, true, 'the ladder is unchanged');
  assert.equal(finished.body.ladder.defeated, 1);
});

test('player search: signed-in only, four fields, and wildcards are literal', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const searcher = harness.client();
  await searcher.register('SearcherOne', 'searcher-one@example.com');
  const names = ['SearchAlpha', 'SearchBeta', 'Search_Gamma', 'SearchXGamma'];
  for (const [index, name] of names.entries()) {
    const client = harness.client();
    await client.register(name, `search-${index}@example.com`);
  }

  const anonymous = await harness.client().get('/api/users/search?q=Search');
  assert.equal(anonymous.status, 401, 'a visitor may not enumerate players');

  const found = await searcher.get('/api/users/search?q=search&limit=10');
  assert.equal(found.status, 200, JSON.stringify(found.body));
  assert.ok(found.body.items.length >= 4);
  for (const item of found.body.items) {
    assert.deepEqual(Object.keys(item).sort(), ['displayName', 'presence', 'rating', 'username'], 'only public fields are returned');
    assert.ok(['online', 'recent', 'hidden'].includes(item.presence));
    assert.doesNotMatch(JSON.stringify(item), /@example\.com/, 'no email is ever returned');
    assert.ok(!('id' in item), 'no internal id is returned');
  }
  assert.ok(!found.body.items.some((item: { username: string }) => item.username === 'SearcherOne'), 'you do not find yourself');

  // `_` is a character, not "any single character": it must not match
  // SearchXGamma, which a plain LIKE would have returned.
  const underscore = await searcher.get('/api/users/search?q=Search_G');
  assert.deepEqual(underscore.body.items.map((item: { username: string }) => item.username), ['Search_Gamma']);

  // No username may contain `%`, so an unescaped pattern would match everybody.
  const percent = await searcher.get(`/api/users/search?q=${encodeURIComponent('Search%')}`);
  assert.deepEqual(percent.body.items, [], '% is matched literally');

  const tooShort = await searcher.get('/api/users/search?q=a');
  assert.equal(tooShort.status, 400, 'one character is not a search');
  const tooBig = await searcher.get('/api/users/search?q=search&limit=50');
  assert.equal(tooBig.status, 400, 'the limit is capped at ten');
});

test('player search: blocks hide both directions and an opt-out answers as hidden', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { white, black } = await makeUsers(harness, 'Blocked');

  const blocker = harness.client();
  await blocker.register('BlockOwner', 'block-owner@example.com');
  const target = harness.client();
  await target.register('BlockTarget', 'block-target@example.com');

  const visible = await blocker.get('/api/users/search?q=BlockTarget');
  assert.equal(visible.body.items.length, 1);
  assert.equal(visible.body.items[0].presence, 'online', 'a live session counts as online');

  await blocker.post('/api/blocks', { username: 'BlockTarget' });
  const afterBlock = await blocker.get('/api/users/search?q=BlockTarget');
  assert.deepEqual(afterBlock.body.items, [], 'the blocker stops seeing the blocked player');
  const fromOtherSide = await target.get('/api/users/search?q=BlockOwner');
  assert.deepEqual(fromOtherSide.body.items, [], 'and the blocked player cannot find the blocker either');

  // A blocked player cannot send an invitation, and the refusal does not say why.
  const refused = await target.post('/api/challenges', {
    kind: 'direct', opponentUsername: 'BlockOwner', timeControl: blitz, stakeCents: 0, ratingRange: 300,
  });
  assert.equal(refused.status, 403);
  assert.match(String(refused.body.error?.message ?? ''), /cannot be challenged/i);
  assert.doesNotMatch(String(refused.body.error?.message ?? ''), /block/i, 'the reason is not disclosed');

  // Hiding activity is a separate, deliberate choice.
  await white.patch('/api/me/privacy', { hideOnlineStatus: true });
  const hidden = await black.get('/api/users/search?q=BlockedWhite');
  assert.equal(hidden.body.items[0]?.presence, 'hidden');

  // Turning invitations off stops them without hiding the player.
  await black.patch('/api/me/privacy', { allowDirectChallenges: false });
  const inviteRefused = await white.post('/api/challenges', {
    kind: 'direct', opponentUsername: 'BlockedBlack', timeControl: blitz, stakeCents: 0, ratingRange: 300,
  });
  assert.equal(inviteRefused.status, 403);
});

test('direct challenge: only the target can see it, accept it or decline it', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const creator = harness.client();
  const target = harness.client();
  const stranger = harness.client();
  await creator.register('InviteSender', 'invite-sender@example.com');
  await target.register('InviteTarget', 'invite-target@example.com');
  await stranger.register('InviteStranger', 'invite-stranger@example.com');

  const created = await creator.post('/api/challenges', {
    kind: 'direct', opponentUsername: 'InviteTarget', timeControl: blitz, stakeCents: 0, rated: true, ratingRange: 300,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.challenge.id;
  assert.equal(created.body.challenge.kind, 'direct');
  assert.equal(created.body.challenge.opponent.username, 'InviteTarget');
  assert.equal(created.body.challenge.stakeCents, 0, 'a direct challenge is always free');

  // Hidden from the open board, even when the board is asked for direct ones.
  const openList = await stranger.get('/api/challenges');
  assert.ok(!openList.body.items.some((item: { id: string }) => item.id === id), 'an invite is not a public listing');
  const filtered = await stranger.get('/api/challenges?kind=direct');
  assert.ok(!filtered.body.items.some((item: { id: string }) => item.id === id));

  // The third player can neither read nor answer it.
  assert.equal((await stranger.get(`/api/challenges/${id}`)).status, 404);
  assert.equal((await stranger.post(`/api/challenges/${id}/accept`, {})).status, 403);
  assert.equal((await stranger.post(`/api/challenges/${id}/decline`, {})).status, 403);

  // The target can, and the creator can still read their own invitation.
  assert.equal((await target.get(`/api/challenges/${id}`)).status, 200);
  assert.equal((await creator.get(`/api/challenges/${id}`)).status, 200);
  const inbox = await target.get('/api/challenges/incoming');
  assert.equal(inbox.body.count, 1);
  assert.equal(inbox.body.items[0].id, id);
  assert.deepEqual((await stranger.get('/api/challenges/incoming')).body.items, []);
  assert.deepEqual((await creator.get('/api/challenges/incoming')).body.items, [], 'a sent invite is not in your own inbox');

  // Accepting twice creates exactly one game.
  const first = await target.post(`/api/challenges/${id}/accept`, {});
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const second = await target.post(`/api/challenges/${id}/accept`, {});
  assert.equal(second.status, 409, 'a challenge creates at most one game');
  const games = await harness.ctx.db.query('SELECT id FROM games WHERE challenge_id = $1', [id]);
  assert.equal(games.rows.length, 1);
});

test('direct challenge: decline and expiry both end with no game', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const creator = harness.client();
  const target = harness.client();
  await creator.register('DeclineSender', 'decline-sender@example.com');
  await target.register('DeclineTarget', 'decline-target@example.com');

  const declined = await creator.post('/api/challenges', {
    kind: 'direct', opponentUsername: 'DeclineTarget', timeControl: blitz, stakeCents: 0, ratingRange: 300,
  });
  const declinedId = declined.body.challenge.id;
  const answer = await target.post(`/api/challenges/${declinedId}/decline`, {});
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.status, 'declined');

  const afterDecline = await harness.ctx.db.query('SELECT status FROM challenges WHERE id = $1', [declinedId]);
  assert.equal(afterDecline.rows[0].status, 'declined', 'declining is its own outcome, not a cancellation');
  assert.equal((await target.post(`/api/challenges/${declinedId}/accept`, {})).status, 409);
  assert.equal((await creator.delete(`/api/challenges/${declinedId}`)).status, 409, 'a declined invite cannot be cancelled');

  // Expiry: five minutes is the window, and an expired invite is finished. The
  // first invite to this pair is aged so the repeat window does not answer first.
  await harness.ctx.db.query(
    `UPDATE challenges SET created_at = now() - interval '10 minutes' WHERE id = $1`, [declinedId],
  );
  const expiring = await creator.post('/api/challenges', {
    kind: 'direct', opponentUsername: 'DeclineTarget', timeControl: blitz, stakeCents: 0, ratingRange: 300,
  });
  const expiringId = expiring.body.challenge.id;
  const ttl = new Date(expiring.body.challenge.expiresAt).getTime() - Date.now();
  assert.ok(ttl > 4 * 60_000 && ttl <= 5 * 60_000 + 5_000, `a direct challenge lasts five minutes, got ${ttl}ms`);
  await harness.ctx.db.query(`UPDATE challenges SET expires_at = now() - interval '1 second' WHERE id = $1`, [expiringId]);
  assert.deepEqual((await target.get('/api/challenges/incoming')).body.items, []);
  assert.equal((await target.post(`/api/challenges/${expiringId}/accept`, {})).status, 409);
  const status = await harness.ctx.db.query('SELECT status FROM challenges WHERE id = $1', [expiringId]);
  assert.equal(status.rows[0].status, 'expired');

  const games = await harness.ctx.db.query(
    'SELECT id FROM games WHERE challenge_id = ANY($1::uuid[])', [[declinedId, expiringId]],
  );
  assert.equal(games.rows.length, 0, 'no game was created by either path');
});

test('direct challenge: accept and cancel at the same moment produce one outcome', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const creator = harness.client();
  const target = harness.client();
  await creator.register('RaceSender', 'race-sender@example.com');
  await target.register('RaceTarget', 'race-target@example.com');

  for (let attempt = 0; attempt < 3; attempt += 1) {
    // Each round needs its own invite; the repeat window is per pair, so the
    // previous rows are aged instead of being deleted.
    await harness.ctx.db.query(
      `UPDATE challenges SET created_at = now() - interval '10 minutes'
        WHERE creator_id = (SELECT id FROM users WHERE username = 'RaceSender')`, [],
    );
    const created = await creator.post('/api/challenges', {
      kind: 'direct', opponentUsername: 'RaceTarget', timeControl: blitz, stakeCents: 0, ratingRange: 300,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.challenge.id;

    const [accept, cancel] = await Promise.all([
      target.post(`/api/challenges/${id}/accept`, {}),
      creator.delete(`/api/challenges/${id}`),
    ]);

    const row = await harness.ctx.db.query('SELECT status FROM challenges WHERE id = $1', [id]);
    const games = await harness.ctx.db.query('SELECT id FROM games WHERE challenge_id = $1', [id]);
    assert.ok(games.rows.length <= 1, 'never two games');
    if (accept.status === 201) {
      assert.equal(cancel.status, 409, 'the accept won, so the cancel must fail');
      assert.equal(games.rows.length, 1);
      assert.ok(['accepted', 'matched'].includes(row.rows[0].status), `status was ${row.rows[0].status}`);
    } else {
      assert.equal(accept.status, 409, 'the cancel won, so the accept must fail');
      assert.equal(cancel.status, 200);
      assert.equal(games.rows.length, 0, 'a cancelled invite starts nothing');
      assert.equal(row.rows[0].status, 'cancelled');
    }
  }
});

test('direct challenge: accepting frees both players from the queue', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const creator = harness.client();
  const target = harness.client();
  const creatorUser = await creator.register('QueueSender', 'queue-sender@example.com');
  const targetUser = await target.register('QueueTarget', 'queue-target@example.com');

  const created = await creator.post('/api/challenges', {
    kind: 'direct', opponentUsername: 'QueueTarget', timeControl: blitz, stakeCents: 0, ratingRange: 300,
  });
  // Both are also waiting in quick match when the invitation is answered. They
  // wait on different controls so the sweep cannot pair them first: if either
  // were left queued afterwards, the next arrival would pick them up and put
  // them in a second game.
  await creator.post('/api/matchmaking', { timeControl: rapid, stakeCents: 0, ratingRange: 300 });
  await target.post('/api/matchmaking', { timeControl: { category: 'bullet', baseMs: 60_000, incrementMs: 0 }, stakeCents: 0, ratingRange: 300 });
  assert.equal((await queuedTicket(harness, creatorUser.user.id)).length, 1);
  assert.equal((await queuedTicket(harness, targetUser.user.id)).length, 1);

  const accepted = await target.post(`/api/challenges/${created.body.challenge.id}/accept`, {});
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));

  for (const [client, user] of [[creator, creatorUser], [target, targetUser]] as const) {
    const queued = await queuedTicket(harness, user.user.id);
    assert.equal(queued.length, 0, 'neither player may stay in the queue once a game starts');
    const status = await client.get('/api/matchmaking');
    assert.equal(status.body.status, 'cancelled');
  }

  // And a player who is already on a board cannot accept another invitation.
  const third = harness.client();
  await third.register('ThirdParty', 'third-party@example.com');
  const second = await third.post('/api/challenges', {
    kind: 'direct', opponentUsername: 'QueueSender', timeControl: blitz, stakeCents: 0, ratingRange: 300,
  });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  // A second board is allowed under the multi-game rule (the cap is 8, and the
  // 409-with-activeGames refusal at the cap is covered by the quick-match test).
  const secondAccept = await creator.post(`/api/challenges/${second.body.challenge.id}/accept`, {});
  assert.equal(secondAccept.status, 201, JSON.stringify(secondAccept.body));
  const active = await creator.get('/api/games/active');
  assert.equal(active.body.items.length, 2, 'both boards are listed as active for the switcher');
});

test('direct challenge: stakes are refused, and rated rematches stop counting after the daily cap', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const creator = harness.client();
  const target = harness.client();
  await creator.register('StakeSender', 'stake-sender@example.com');
  await target.register('StakeTarget', 'stake-target@example.com');

  // Even with the exact terms hash, money may not ride on an invitation.
  const quote = await creator.post('/api/competitions/quote', {
    context: 'challenge', kind: 'direct', opponentUsername: 'StakeTarget',
    timeControl: blitz, stakeCents: 500, ratingRange: 300,
  });
  const staked = await creator.post('/api/challenges', {
    kind: 'direct', opponentUsername: 'StakeTarget', timeControl: blitz, stakeCents: 500,
    acceptedTermsHash: quote.body.termsHash ?? undefined, ratingRange: 300,
  });
  assert.equal(staked.status, 400, JSON.stringify(staked.body));
  assert.match(String(staked.body.error?.message ?? ''), /cannot carry a stake/i);

  // Three rated direct games in a day are counted; the fourth is casual, and the
  // server says so in the payload rather than silently dropping it.
  const pair = await harness.ctx.db.query(
    `SELECT (SELECT id FROM users WHERE username = 'StakeSender') AS a,
            (SELECT id FROM users WHERE username = 'StakeTarget') AS b`,
  );
  const { a, b } = pair.rows[0];
  for (let index = 0; index < 3; index += 1) {
    const challengeId = `00000000-0000-4000-8000-00000000000${index}`;
    await harness.ctx.db.query(
      `INSERT INTO challenges (id, creator_id, opponent_id, kind, time_control, stake_cents, terms_hash,
                               rating_range, status, expires_at, created_at, rated)
       VALUES ($1,$2,$3,'direct',$4::jsonb,0,NULL,300,'matched',now() + interval '1 hour',
               now() - interval '10 minutes', TRUE)`,
      [challengeId, a, b, JSON.stringify(blitz)],
    );
    const game = await harness.ctx.games.createGame({
      whiteId: a, blackId: b, mode: 'free', rated: true, timeControl: blitz, challengeId, terms: null,
    });
    await harness.ctx.db.query(
      `UPDATE games SET status = 'finished', result = 'white', termination = 'checkmate',
              started_at = now() - interval '5 minutes', ended_at = now() - interval '4 minutes'
        WHERE id = $1`, [game.gameId],
    );
  }
  await harness.ctx.db.query(
    `UPDATE challenges SET created_at = now() - interval '10 minutes'
      WHERE creator_id = $1 AND opponent_id = $2`, [a, b],
  );
  const capped = await creator.post('/api/challenges', {
    kind: 'direct', opponentUsername: 'StakeTarget', timeControl: blitz, stakeCents: 0, rated: true, ratingRange: 300,
  });
  assert.equal(capped.status, 201, JSON.stringify(capped.body));
  assert.equal(capped.body.challenge.rated, false, 'the daily rated cap turns a rematch casual');
});

test('direct challenge: self-invites, floods and immediate repeats are refused', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const sender = harness.client();
  await sender.register('FloodSender', 'flood-sender@example.com');
  for (const name of ['FloodOne', 'FloodTwo', 'FloodThree', 'FloodFour']) {
    await harness.client().register(name, `${name.toLowerCase()}@example.com`);
  }

  const self = await sender.post('/api/challenges', {
    kind: 'direct', opponentUsername: 'FloodSender', timeControl: blitz, stakeCents: 0, ratingRange: 300,
  });
  assert.equal(self.status, 409, 'you cannot challenge yourself');

  for (const name of ['FloodOne', 'FloodTwo', 'FloodThree']) {
    const sent = await sender.post('/api/challenges', {
      kind: 'direct', opponentUsername: name, timeControl: blitz, stakeCents: 0, ratingRange: 300,
    });
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
  }
  const flood = await sender.post('/api/challenges', {
    kind: 'direct', opponentUsername: 'FloodFour', timeControl: blitz, stakeCents: 0, ratingRange: 300,
  });
  assert.equal(flood.status, 409, 'three unanswered invitations is the limit');

  const repeat = await sender.post('/api/challenges', {
    kind: 'direct', opponentUsername: 'FloodOne', timeControl: blitz, stakeCents: 0, ratingRange: 300,
  });
  assert.equal(repeat.status, 409, 'the same player is not asked twice in a row');
});

test('existing open challenges still work and still accept in one tap', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { white, black } = await makeUsers(harness, 'OpenStill');
  const challenge = await white.post('/api/challenges', {
    kind: 'open', timeControl: blitz, stakeCents: 0, ratingRange: 400,
  });
  assert.equal(challenge.status, 201);
  const listed = await black.get('/api/challenges?kind=open');
  assert.ok(listed.body.items.some((item: { id: string }) => item.id === challenge.body.challenge.id));
  const accepted = await black.post(`/api/challenges/${challenge.body.challenge.id}/accept`, {});
  assert.equal(accepted.status, 201);
  const game = await black.get(`/api/games/${accepted.body.gameId}`);
  assert.equal(game.status, 200);
  assert.equal(game.body.status, 'active');
});
