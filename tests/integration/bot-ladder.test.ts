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

test('beating each bot unlocks exactly the next one, rung by rung', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const player = harness.client();
  await player.register('BotClimber', 'botclimber@example.com');

  // The Stage-2+ progression promise: every crown opens precisely one door,
  // and that door is immediately startable — no refresh, no stale ladder.
  for (let level = 1; level <= 6; level += 1) {
    const botId = `bot-${String(level).padStart(2, '0')}`;
    const started = await player.post('/api/bots/games', { botId, colour: 'white' });
    assert.equal(started.status, 201, `level ${level} starts: ${JSON.stringify(started.body)}`);
    const finished = await player.post(`/api/bots/games/${started.body.gameId}/finish`, { moves: SCHOLARS_MATE });
    assert.equal(finished.status, 200, JSON.stringify(finished.body));
    assert.equal(finished.body.crownAwarded, true, `level ${level} crowned`);
    assert.equal(finished.body.ladder.defeated, level);
    assert.equal(finished.body.ladder.unlockedThrough, level + 1, `beating level ${level} unlocks level ${level + 1}`);
    assert.equal(finished.body.ladder.bots[level].state, 'unlocked', `bot-${String(level + 1).padStart(2, '0')} is unlocked`);
    assert.equal(finished.body.ladder.nextLevel, level + 1);
  }

  const ladder = await player.get('/api/bots/ladder');
  assert.equal(ladder.status, 200);
  assert.equal(ladder.body.defeated, 6);
  assert.equal(ladder.body.unlockedThrough, 7);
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
    //
    // Measured against the board's *own* `serverNow`, which is the instant its
    // view was built. The payload's top-level `serverNow` is stamped after every
    // board and the inventory queries have run, so on a slow machine a move can
    // land in that gap and a comparison against it fails for no good reason.
    const due = timeline.filter((move) => move.atMs <= board.serverNow).length;
    assert.equal(board.ply, due, 'ply is the move being shown right now');
    // A board can be inside its eight-second result window when this runs, so the
    // phase decides which of the two true statements applies.
    if (board.phase === 'live') {
      assert.ok(board.ply < board.totalPly, 'a live board has moves still to come');
      assert.equal(board.result, null, 'no result is announced before the game ends');
      assert.ok(board.serverNow < board.endsAt);
    } else {
      assert.equal(board.phase, 'result');
      assert.equal(board.ply, board.totalPly, 'a finished board holds the final position');
      assert.ok(['white', 'black', 'draw'].includes(board.result), 'a finished board reports its result');
      assert.ok(board.serverNow >= board.endsAt, 'the result card appears at the end of the game');
    }

    // The board also carries its place in the shuffled cycle, so a spectator can
    // see that the hall never repeats a game.
    assert.equal(board.cycleRemaining, board.cycleSize - board.cyclePosition - 1);
    assert.ok(board.cycleRemaining >= 0);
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
  // same timeline, not a replayed-from-scratch copy. (If the slot boundary falls
  // between the two requests the cycle has legitimately moved on by one.)
  const second = await harness.client().get('/api/exhibitions/live');
  assert.deepEqual(
    second.body.boards.map((board: { timeControl: string }) => board.timeControl),
    first.body.boards.map((board: { timeControl: string }) => board.timeControl),
  );
  for (const [index, board] of second.body.boards.entries()) {
    const before = first.body.boards[index];
    if (board.gameId === before.gameId) {
      assert.deepEqual(board.timeline, before.timeline, `${board.timeControl}: the same recording`);
    } else {
      assert.ok(
        board.cyclePosition === 0 || board.cyclePosition === before.cyclePosition + 1,
        `${board.timeControl}: a rollover advances the cycle by exactly one game`,
      );
    }
  }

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

test('the result holds the final position with stopped clocks, then the next game starts', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { ExhibitionService } = await import('../../server/bots/exhibitions.js');
  const { createLogger } = await import('../../server/services/logger.js');
  const { EXHIBITION_RESULT_MS } = await import('../../shared/exhibitions.js');

  // A service with a clock the test owns, sharing the harness database. This is
  // the only way to sit inside the eight-second result window on purpose.
  const anchor = Date.now();
  const service = new ExhibitionService(harness.db, createLogger(), { now: () => anchor });
  const first = await service.live();
  const blitz = first.boards.find((board: { timeControl: string }) => board.timeControl === 'blitz');
  assert.ok(blitz, 'the blitz board is present');
  assert.equal(blitz.phase, 'live');

  const finalClock = blitz.timeline.at(-1);
  assert.ok(finalClock, 'the recording has moves');

  // 1 s after the last move the game is over but the result card is still up.
  const afterEnd = blitz.endsAt + 1_000;
  const ended = await new ExhibitionService(harness.db, createLogger(), { now: () => afterEnd }).live();
  const finished = ended.boards.find((board: { timeControl: string }) => board.timeControl === 'blitz');
  assert.equal(finished.phase, 'result');
  assert.equal(finished.gameId, blitz.gameId, 'the finished game is still the board on show');
  assert.equal(finished.ply, finished.totalPly, 'the board holds the final position');
  assert.ok(['white', 'black', 'draw'].includes(finished.result));
  assert.equal(finished.clockWhiteMs, finalClock.whiteClockMs, 'the clocks stop at the end of the game');
  assert.equal(finished.clockBlackMs, finalClock.blackClockMs);

  // Later in the same result window the position is still the final one and the
  // clocks have not moved: a finished game never drains, and nothing is invented.
  const heldAt = blitz.endsAt + EXHIBITION_RESULT_MS - 500;
  const muchLater = await new ExhibitionService(harness.db, createLogger(), { now: () => heldAt }).live();
  const held = muchLater.boards.find((board: { timeControl: string }) => board.timeControl === 'blitz');
  assert.equal(held.gameId, blitz.gameId);
  assert.equal(held.ply, held.totalPly);
  assert.equal(held.clockWhiteMs, finalClock.whiteClockMs, 'seven seconds later the clock has not moved');
  assert.equal(held.clockBlackMs, finalClock.blackClockMs);

  // Past the result window the cycle advances. The schedule is contiguous, so the
  // next game's anchor is the end of the previous slot, not the moment of asking.
  const slotEnd = blitz.endsAt + EXHIBITION_RESULT_MS;
  const rolloverAt = slotEnd + 1_000;
  const rolled = await new ExhibitionService(harness.db, createLogger(), { now: () => rolloverAt }).live();
  const next = rolled.boards.find((board: { timeControl: string }) => board.timeControl === 'blitz');
  assert.notEqual(next.gameId, blitz.gameId, 'the next game in the cycle takes the board');
  assert.equal(next.phase, 'live');
  assert.equal(next.result, null);
  const expectedPly = next.timeline.filter((move: { atMs: number }) => move.atMs <= rolloverAt).length;
  assert.equal(next.ply, expectedPly, 'the new game is exactly as far in as the schedule says');
  assert.ok(next.ply < next.totalPly / 2, 'and it is still near the start of the recording');
  assert.equal(next.cyclePosition, 1, 'the cycle moved on by exactly one game');
  assert.equal(next.cycleRemaining, next.cycleSize - 2);
});

test('the schedule survives a restart: a fresh service serves the same game', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { ExhibitionService } = await import('../../server/bots/exhibitions.js');
  const { createLogger } = await import('../../server/services/logger.js');

  // Two independent instances stand in for two serverless workers (or a restart):
  // the schedule lives in the database, not in a browser and not in memory.
  const shared = Date.now();
  const one = await new ExhibitionService(harness.db, createLogger(), { now: () => shared }).live();
  const two = await new ExhibitionService(harness.db, createLogger(), { now: () => shared }).live();
  assert.deepEqual(
    two.boards.map((board: { gameId: string }) => board.gameId),
    one.boards.map((board: { gameId: string }) => board.gameId),
  );
  assert.deepEqual(
    two.boards.map((board: { phase: string }) => board.phase),
    one.boards.map((board: { phase: string }) => board.phase),
  );

  // Restarting later in the *same* game shows the same recording, further in. The
  // instant is chosen from the boards' own end times so the test cannot land in a
  // result window and read that as a failure.
  const latestInsideSlot = Math.min(...one.boards.map((board: { endsAt: number }) => board.endsAt)) - 1_000;
  const later = Math.max(shared + 100, Math.min(shared + 20_000, latestInsideSlot));
  const three = await new ExhibitionService(harness.db, createLogger(), { now: () => later }).live();
  assert.deepEqual(
    three.boards.map((board: { gameId: string }) => board.gameId),
    one.boards.map((board: { gameId: string }) => board.gameId),
    'a restart inside the slot serves the same game',
  );
  const advanced = three.boards.filter((board: { ply: number }, index: number) => board.ply > one.boards[index].ply);
  if (later - shared >= 2_000) {
    assert.ok(advanced.length >= 1, 'a restart later in the game is further into the recording');
  }
  for (const [index, board] of three.boards.entries()) {
    assert.ok(board.ply >= one.boards[index].ply, 'a restart never rewinds a board');
  }
});

test('exhibition live payload is cached briefly, then recomputed on the injected clock', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { ExhibitionService } = await import('../../server/bots/exhibitions.js');
  const { createLogger } = await import('../../server/services/logger.js');

  let clock = Date.now();
  const service = new ExhibitionService(harness.db, createLogger(), { now: () => clock });
  const first = await service.live();
  const second = await service.live();
  assert.equal(second, first, 'within the cache window the same payload object is served — no DB recompute');

  // The TTL runs on the service clock, so advancing it past the window forces
  // a recompute (and a later board position), exactly as production polls do.
  clock += 2_500;
  const third = await service.live();
  assert.notEqual(third, first, 'after the window the payload is recomputed');
  assert.equal(third.serverNow, clock);
});
