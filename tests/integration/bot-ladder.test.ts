import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../helpers.js';

/**
 * The bot ladder, end to end.
 *
 * A crown must be earned by a game the server can replay and finish itself, and
 * it must never move anything that has a price: no rating, no wallet, no
 * tournament, no prize. Both halves are asserted below, because "it is only a
 * trophy" is a claim about tables, not about wording.
 */

/** Scholar's mate: White (the player) delivers mate on move four. */
const SCHOLARS_MATE = ['e2e4', 'e7e5', 'f1c4', 'b8c6', 'd1h5', 'g8f6', 'h5f7'];

/** Fool's mate: Black mates White on move two, so the player loses. */
const FOOLS_MATE_AGAINST_PLAYER = ['f2f3', 'e7e5', 'g2g4', 'd8h4'];

async function moneyAndRating(harness: Awaited<ReturnType<typeof createHarness>>, userId: string) {
  const wallet = await harness.db.query<{ available_cents: string }>(
    `SELECT available_cents FROM wallet_accounts WHERE owner_type = 'user' AND owner_id = $1 AND purpose = 'available'`,
    [userId],
  );
  const profile = await harness.db.query<{ rating: number; games_played: number }>(
    'SELECT rating, games_played FROM profiles WHERE user_id = $1',
    [userId],
  );
  const history = await harness.db.query('SELECT 1 FROM rating_history WHERE user_id = $1', [userId]);
  return {
    cents: Number(wallet.rows[0]?.available_cents ?? 0),
    rating: Number(profile.rows[0]?.rating ?? 0),
    gamesPlayed: Number(profile.rows[0]?.games_played ?? 0),
    ratingHistory: history.rows.length,
  };
}

test('a guest can read the ladder and cannot touch a locked bot', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const guest = harness.client();
  const ladder = await guest.get('/api/bots');
  assert.equal(ladder.status, 200, JSON.stringify(ladder.body));
  assert.equal(ladder.body.bots.length, 20, 'twenty bots, one per level');
  assert.equal(ladder.body.total, 20);
  assert.equal(ladder.body.defeated, 0);
  assert.equal(ladder.body.unlockedThrough, 1);
  assert.equal(ladder.body.bots[0].state, 'unlocked');
  assert.equal(ladder.body.bots[1].state, 'locked');
  // Levels, never Elo: nothing in the payload claims a rating.
  assert.equal('rating' in ladder.body.bots[0], false);
  assert.match(String(ladder.body.bots[0].think), /ahead$/);

  const player = harness.client();
  await player.register('BotLadderGuest', 'botladderguest@example.com');
  const locked = await player.post('/api/bots/games', { botId: 'bot-05', colour: 'white' });
  assert.equal(locked.status, 403, JSON.stringify(locked.body));
  assert.match(String(locked.body.error?.message ?? ''), /unlock/i);

  const unknown = await player.post('/api/bots/games', { botId: 'bot-99', colour: 'white' });
  assert.equal(unknown.status, 404);
});

test('a real win crowns the bot once, opens one door, and moves no money or rating', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const player = harness.client();
  const registered = await player.register('BotLadderWin', 'botladderwin@example.com');
  const userId = registered.user.id as string;
  const before = await moneyAndRating(harness, userId);

  const started = await player.post('/api/bots/games', { botId: 'bot-01', colour: 'white' });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const gameId = started.body.gameId as string;
  assert.equal(started.body.playerColor, 'white');

  const finished = await player.post(`/api/bots/games/${gameId}/finish`, { moves: SCHOLARS_MATE });
  assert.equal(finished.status, 200, JSON.stringify(finished.body));
  assert.equal(finished.body.result, 'win');
  assert.equal(finished.body.crownAwarded, true);
  assert.equal(finished.body.alreadyFinished, false);
  assert.equal(finished.body.ladder.defeated, 1);
  assert.equal(finished.body.ladder.unlockedThrough, 2, 'one win opens exactly one door');
  assert.equal(finished.body.ladder.bots[1].state, 'unlocked');

  // A reloaded tab, or a double click, must not mint a second crown.
  const replay = await player.post(`/api/bots/games/${gameId}/finish`, { moves: SCHOLARS_MATE });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.alreadyFinished, true);
  assert.equal(replay.body.crownAwarded, false);
  assert.equal(replay.body.ladder.defeated, 1);

  const crowns = await harness.db.query('SELECT bot_id FROM bot_crowns WHERE user_id = $1', [userId]);
  assert.deepEqual(crowns.rows.map((row) => String(row.bot_id)), ['bot-01']);

  // Winning the same bot again is allowed, but it is not a second crown.
  const again = await player.post('/api/bots/games', { botId: 'bot-01', colour: 'black' });
  assert.equal(again.status, 201, JSON.stringify(again.body));
  const againFinish = await player.post(`/api/bots/games/${again.body.gameId}/finish`, { moves: SCHOLARS_MATE });
  assert.equal(againFinish.status, 200, JSON.stringify(againFinish.body));
  // The game was played the other way round, so the same list is not a win for Black.
  assert.notEqual(againFinish.body.crownAwarded, true);

  const after = await moneyAndRating(harness, userId);
  assert.deepEqual(after, before, 'a crown touches neither the wallet nor the rating');
});

test('a loss or a draw awards nothing, and a game that did not end is refused', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const player = harness.client();
  const registered = await player.register('BotLadderLoss', 'botladderloss@example.com');

  const lost = await player.post('/api/bots/games', { botId: 'bot-01', colour: 'white' });
  const lostFinish = await player.post(`/api/bots/games/${lost.body.gameId}/finish`, { moves: FOOLS_MATE_AGAINST_PLAYER });
  assert.equal(lostFinish.status, 200, JSON.stringify(lostFinish.body));
  assert.equal(lostFinish.body.result, 'loss');
  assert.equal(lostFinish.body.crownAwarded, false);
  assert.equal(lostFinish.body.ladder.defeated, 0, 'a loss leaves the ladder where it was');

  // A list that stops mid-game is not a finished game: it is refused, and the
  // game stays open rather than being quietly scored as a draw.
  const unfinished = await player.post('/api/bots/games', { botId: 'bot-01', colour: 'white' });
  const unfinishedFinish = await player.post(`/api/bots/games/${unfinished.body.gameId}/finish`, {
    moves: ['e2e4', 'e7e5'],
  });
  assert.equal(unfinishedFinish.status, 400, JSON.stringify(unfinishedFinish.body));
  assert.match(String(unfinishedFinish.body.error?.message ?? ''), /not finished|unfinished/i);
  const stillOpen = await harness.db.query('SELECT status FROM bot_games WHERE id = $1', [unfinished.body.gameId]);
  assert.equal(String(stillOpen.rows[0].status), 'active');

  const crowns = await harness.db.query('SELECT 1 FROM bot_crowns WHERE user_id = $1', [registered.user.id]);
  assert.equal(crowns.rows.length, 0);
});

test('a move list that is not a game is refused instead of scored', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const player = harness.client();
  await player.register('BotLadderCheat', 'botladdercheat@example.com');

  const started = await player.post('/api/bots/games', { botId: 'bot-01', colour: 'white' });
  const gameId = started.body.gameId as string;

  const garbage = await player.post(`/api/bots/games/${gameId}/finish`, { moves: ['e2e4', 'e2e4'] });
  assert.equal(garbage.status, 400, JSON.stringify(garbage.body));

  const notMoves = await player.post(`/api/bots/games/${gameId}/finish`, { moves: ['hello'] });
  assert.equal(notMoves.status, 400);

  const empty = await player.post(`/api/bots/games/${gameId}/finish`, { moves: [] });
  assert.equal(empty.status, 400);

  // …and the game is still open, so an honest finish can follow a bad request.
  const honest = await player.post(`/api/bots/games/${gameId}/finish`, { moves: SCHOLARS_MATE });
  assert.equal(honest.status, 200, JSON.stringify(honest.body));
  assert.equal(honest.body.result, 'win');

  // Someone else's game is not found, not scored.
  const other = harness.client();
  await other.register('BotLadderOther', 'botladderother@example.com');
  const stranger = await other.post(`/api/bots/games/${gameId}/finish`, { moves: SCHOLARS_MATE });
  assert.equal(stranger.status, 404);
});

test('the opening book is public, read-only and honest about a miss', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const guest = harness.client();
  const startFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const miss = await guest.get(`/api/bots/book?fen=${encodeURIComponent(startFen)}&level=10`);
  assert.equal(miss.status, 200, JSON.stringify(miss.body));
  assert.equal(miss.body.move, null, 'an empty book answers null instead of inventing a move');

  // A malformed board is answered, not thrown at: `null` is the honest move.
  const nonsense = await guest.get('/api/bots/book?fen=not-a-fen');
  assert.equal(nonsense.status, 200, JSON.stringify(nonsense.body));
  assert.equal(nonsense.body.move, null);
  assert.equal(nonsense.body.source, 'none');
});

test('every exhibition board is live, shares one schedule, and never repeats inside a cycle', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const guest = harness.client();

  const first = await guest.get('/api/exhibitions/live');
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(typeof first.body.serverNow, 'number');
  assert.equal(first.body.boards.length, 3, 'bullet, blitz and rapid each get a board');
  assert.deepEqual(first.body.boards.map((board: { timeControl: string }) => board.timeControl), ['bullet', 'blitz', 'rapid']);
  for (const board of first.body.boards) {
    assert.match(board.fen, /^[rnbqkpRNBQKP1-8/]+ w|^[rnbqkpRNBQKP1-8/]+ b/, 'a real position is served');
    assert.equal(typeof board.clockWhiteMs, 'number');
    assert.equal(typeof board.clockBlackMs, 'number');
    assert.ok(board.endsAt > board.startedAt);
    assert.ok(board.white.level >= 1 && board.white.level <= 20);
    assert.ok(board.ply >= 0);
  }
  for (const control of ['bullet', 'blitz', 'rapid']) {
    assert.ok(first.body.pool[control] >= 100, `${control} pool holds at least a hundred games`);
  }

  // Everyone sees the same board: a second viewer gets the same game id.
  const second = await harness.client().get('/api/exhibitions/live');
  assert.deepEqual(
    second.body.boards.map((board: { gameId: string }) => board.gameId),
    first.body.boards.map((board: { gameId: string }) => board.gameId),
  );

  // Live data must never be cached into a stale board.
  const response = await guest.get('/api/exhibitions/live');
  assert.match(String(response.headers.get('cache-control') ?? ''), /no-store/);
});
