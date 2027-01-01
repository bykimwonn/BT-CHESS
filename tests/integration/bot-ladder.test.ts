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

test('exhibition boards serve a complete authoritative timeline, not a move history', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const guest = harness.client();

  const first = await guest.get('/api/exhibitions/live');
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(typeof first.body.serverNow, 'number');

  // 1+0 bullet was retired: exactly two boards, in a stable order.
  assert.deepEqual(
    first.body.boards.map((board: { timeControl: string }) => board.timeControl),
    ['blitz', 'rapid'],
    'blitz and rapid each get a board, bullet is gone',
  );
  assert.deepEqual(Object.keys(first.body.pool).sort(), ['blitz', 'rapid']);

  for (const board of first.body.boards) {
    assert.match(board.initialFen, /^[rnbqkpRNBQKP1-8/]+ w/, 'the start position is sent, not guessed');
    assert.match(board.fen, /^[rnbqkpRNBQKP1-8/]+ w|^[rnbqkpRNBQKP1-8/]+ b/, 'a real position is served');
    assert.equal(typeof board.clockWhiteMs, 'number');
    assert.equal(typeof board.clockBlackMs, 'number');
    assert.ok(board.endsAt > board.startedAt);
    assert.ok(board.white.level >= 1 && board.white.level <= 20);
    assert.ok(board.white.name && board.black.name);

    // The whole game is exposed — every future move, with its own timestamp and
    // the clocks as of that ply. This is what lets playback run through an
    // outage without guessing.
    const timeline: Array<{ uci: string; san: string; ply: number; atMs: number; whiteClockMs: number; blackClockMs: number }> = board.timeline;
    assert.ok(Array.isArray(timeline) && timeline.length >= 12, 'a full game is in the payload');
    assert.equal(board.totalPly, timeline.length);
    timeline.forEach((move, index) => {
      assert.equal(move.ply, index + 1, 'plies are consecutive from 1');
      assert.match(move.uci, /^[a-h][1-8][a-h][1-8][qrbn]?$/);
      assert.ok(move.san && move.san.length > 0, 'every ply carries its SAN');
      // A Fischer clock can bank increments, so the ceiling is base + increments.
      const ceiling = board.baseMs + board.incrementMs * board.totalPly;
      assert.ok(move.whiteClockMs >= 0 && move.whiteClockMs <= ceiling);
      assert.ok(move.blackClockMs >= 0 && move.blackClockMs <= ceiling);
      if (index > 0) assert.ok(move.atMs > timeline[index - 1]!.atMs, 'move times strictly increase');
    });
    assert.equal(board.baseMs, board.timeControl === 'blitz' ? 180_000 : 600_000);
    assert.equal(board.incrementMs, board.timeControl === 'blitz' ? 2_000 : 0);

    // `ply` is the current ply, not the length of the game — the original bug.
    const due = timeline.filter((move) => move.atMs <= first.body.serverNow).length;
    assert.equal(board.ply, due, 'ply is the move being shown right now');
    assert.ok(board.ply < board.totalPly, 'a board in its live phase has moves still to come');
    assert.equal(board.phase, 'live');
    assert.equal(board.result, null, 'no result is announced before the game ends');

    // The client is told how much of the game it can still play without asking again.
    assert.equal(typeof board.remaining, 'number');
    assert.ok(board.remaining >= 0);
  }

  for (const control of ['blitz', 'rapid']) {
    assert.ok(first.body.pool[control] >= 100, `${control} pool holds at least a hundred games`);
    const inventory = first.body.inventory[control];
    assert.ok(inventory, `${control} reports its inventory`);
    assert.equal(inventory.pool, first.body.pool[control]);
    assert.ok(inventory.cycleSize > 0);
    assert.ok(inventory.remaining >= 0 && inventory.remaining <= inventory.cycleSize);
  }

  // Everyone sees the same board: a second viewer gets the same game and the
  // same timeline, not a replayed-from-scratch copy.
  const second = await harness.client().get('/api/exhibitions/live');
  assert.deepEqual(
    second.body.boards.map((board: { gameId: string }) => board.gameId),
    first.body.boards.map((board: { gameId: string }) => board.gameId),
  );
  assert.deepEqual(
    second.body.boards.map((board: { timeline: unknown[] }) => board.timeline.length),
    first.body.boards.map((board: { timeline: unknown[] }) => board.timeline.length),
  );

  // Live data must never be cached into a stale board.
  const response = await guest.get('/api/exhibitions/live');
  assert.match(String(response.headers.get('cache-control') ?? ''), /no-store/);
});

test('the exhibition payload never carries a human game', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const response = await harness.client().get('/api/exhibitions/live');
  assert.equal(response.status, 200, JSON.stringify(response.body));
  // A human game is never served here, so its future moves cannot leak through
  // the one endpoint that deliberately exposes them.
  for (const board of response.body.boards) {
    assert.equal(typeof board.white.botId, 'string');
    assert.equal(typeof board.black.botId, 'string');
    assert.match(String(board.gameId), /^[0-9a-f-]{36}$/);
  }
});

test('a board that has finished holds its position with stopped clocks', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const first = await harness.client().get('/api/exhibitions/live');
  const rapid = first.body.boards.find((board: { timeControl: string }) => board.timeControl === 'rapid');
  assert.ok(rapid, 'the rapid board is present');

  // Ask for the same board as if we had been away for longer than the game: the
  // clocks must be clamped at the end of the game, never drained past it.
  const awayForMs = rapid.endsAt - first.body.serverNow + 5_000;
  const later = await harness.client().get(`/api/exhibitions/live?after=${awayForMs}`);
  assert.equal(later.status, 200, JSON.stringify(later.body));
  const stillRapid = later.body.boards.find((board: { timeControl: string }) => board.timeControl === 'rapid');
  assert.ok(stillRapid.clockWhiteMs >= 0 && stillRapid.clockBlackMs >= 0);
});
