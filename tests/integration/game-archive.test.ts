import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from 'chess.js';
import { createHarness, makeUsers } from '../helpers.js';
import { ArchiveService, positionKey } from '../../server/bots/archive.js';
import { BOOK_MIN_GAMES } from '../../shared/bots.js';

/**
 * The opening book is learned from human games, and it must learn *nothing about
 * people*: no ids, no names, no timestamps survive. It must also be safe to run
 * twice, skip anything under review or opted out, and stay empty of a move until
 * enough games support it.
 */

const OPENING = [
  { from: 'e2', to: 'e4' },
  { from: 'e7', to: 'e5' },
  { from: 'g1', to: 'f3' },
  { from: 'b8', to: 'c6' },
  { from: 'f1', to: 'b5' },
  { from: 'a7', to: 'a6' },
];

async function finishedGame(harness: Awaited<ReturnType<typeof createHarness>>, prefix: string) {
  const { whiteId, blackId, white, black } = await makeUsers(harness, prefix);
  const created = await harness.ctx.games.createGame({
    whiteId, blackId, mode: 'free',
    timeControl: { category: 'blitz', baseMs: 180_000, incrementMs: 2_000 },
  });
  let version = 1;
  for (const [index, move] of OPENING.entries()) {
    const player = index % 2 === 0 ? whiteId : blackId;
    await harness.ctx.games.submitMove(player, {
      gameId: created.gameId, version, from: move.from, to: move.to, nonce: `archive-${prefix}-${index}`,
    });
    version += 1;
  }
  // White resigns: a decisive, finished, rated-eligible game with real moves.
  await harness.ctx.games.resign(whiteId, created.gameId);
  return { gameId: created.gameId, whiteId, blackId, white, black };
}

test('a finished game becomes counts, and nothing that could point at a person', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { gameId, whiteId, blackId } = await finishedGame(harness, 'Archive');

  const run = await harness.ctx.archive.ingestPending();
  assert.equal(run.archived, 1, JSON.stringify(run));

  const archive = await harness.db.query<Record<string, unknown>>('SELECT * FROM game_archive');
  assert.equal(archive.rows.length, 1);
  const row = archive.rows[0];
  assert.equal(row.source_hash, ArchiveService.sourceHash(gameId), 'keyed by the salted hash, not the id');
  assert.equal(String(row.result), 'black', 'White resigned');
  const serialised = JSON.stringify(row);
  for (const secret of [gameId, whiteId, blackId]) {
    assert.equal(serialised.includes(secret), false, 'no game or player id is stored');
  }
  const plies = row.plies as string[];
  assert.ok(plies.length <= 16, 'only the first sixteen plies are kept');
  assert.deepEqual(plies.slice(0, 2), ['e2e4', 'e7e5']);

  // The book counts from the mover's point of view: White played 1.e4 and lost,
  // so that move is 0 wins, 1 loss for White.
  const startFen = new Chess().fen();
  const startKey = positionKey(startFen);
  const book = await harness.db.query<Record<string, unknown>>(
    'SELECT * FROM opening_book WHERE move_uci = $1 ORDER BY ply ASC', ['e2e4'],
  );
  assert.equal(book.rows.length, 1);
  const entry = book.rows[0];
  assert.equal(Number(entry.games), 1);
  assert.equal(Number(entry.wins), 0);
  assert.equal(Number(entry.losses), 1, 'the mover lost, and the book records it as a loss for that move');
  assert.equal(Number(entry.draws), 0);
  assert.equal(String(entry.position_key).length > 0, true);

  // Black's 1...e5 was played by the winner: a win for that move.
  const reply = await harness.db.query<Record<string, unknown>>(
    'SELECT wins, losses FROM opening_book WHERE move_uci = $1', ['e7e5'],
  );
  assert.equal(Number(reply.rows[0].wins), 1);
  assert.equal(Number(reply.rows[0].losses), 0);

  // One game is not yet evidence: a bot is not told the move.
  const suggestion = await harness.ctx.archive.bookMove(startKey, 20);
  assert.equal(suggestion.move, null, `the book stays silent below ${BOOK_MIN_GAMES} games`);

  // Re-running the pass cannot double-count the same game.
  const again = await harness.ctx.archive.ingestPending();
  assert.equal(again.archived, 0, JSON.stringify(again));
  assert.equal(again.scanned, 0, 'an ingested game is not a candidate a second time');
  assert.equal(await harness.ctx.archive.archiveGame(gameId), 'already');
  const after = await harness.db.query<Record<string, unknown>>('SELECT games FROM opening_book WHERE move_uci = $1', ['e2e4']);
  assert.equal(Number(after.rows[0].games), 1);
});

test('the same move played by many games becomes the book’s suggestion', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const { createStakedGame } = await import('../helpers.js');
  const startFen = new Chess().fen();
  const startKey = positionKey(startFen);
  // Seed the aggregate directly with the same shape the ingester writes: this is
  // about the threshold and the weighting, not about replaying twenty games.
  for (let index = 0; index < BOOK_MIN_GAMES; index += 1) {
    await harness.db.query(
      `INSERT INTO opening_book (position_key, move_uci, ply, games, wins, draws, losses)
       VALUES ($1, 'e2e4', 1, 1, 1, 0, 0), ($1, 'd2d4', 1, 1, 1, 0, 0)
       ON CONFLICT (position_key, move_uci) DO UPDATE SET games = opening_book.games + 1`,
      [startKey],
    );
  }
  const suggestion = await harness.ctx.archive.bookMove(startFen, 20, () => 0.01);
  assert.ok(suggestion.move === 'e2e4' || suggestion.move === 'd2d4', 'a supported move is offered');
  assert.equal(suggestion.source, 'book');
  assert.equal(suggestion.games >= BOOK_MIN_GAMES, true);

  // A position with no data still answers honestly, and a bogus FEN is not a crash.
  const empty = await harness.ctx.archive.bookMove('8/8/8/8/8/8/8/8 w - - 0 1', 10);
  assert.equal(empty.move, null);
  const broken = await harness.ctx.archive.bookMove('not-a-fen', 10);
  assert.equal(broken.source, 'none');
  // Keep the helper import used for type checking of the staked path.
  assert.equal(typeof createStakedGame, 'function');
});

test('a game under review, or a player who opted out, is never learned from', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const optedOut = await finishedGame(harness, 'OptOut');
  // The player turns it off in Settings; the API is the only route they have.
  assert.equal((await optedOut.black.get('/api/me/privacy')).body.archiveGames, true, 'sharing is on by default');
  const patched = await optedOut.black.patch('/api/me/privacy', { archiveGames: false });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.archiveGames, false);
  assert.equal((await optedOut.black.get('/api/me/privacy')).body.archiveGames, false, 'the choice sticks');
  const run = await harness.ctx.archive.ingestPending();
  assert.equal(run.archived, 0, JSON.stringify(run));
  const rows = await harness.db.query('SELECT 1 FROM game_archive');
  assert.equal(rows.rows.length, 0, 'an opt-out is honoured before anything is written');

  // The opt-out is reversible, and the same game can then be learned from.
  await optedOut.black.patch('/api/me/privacy', { archiveGames: true });
  const second = await harness.ctx.archive.ingestPending();
  assert.equal(second.archived, 1, JSON.stringify(second));

  // A game with an open fair-play review is skipped while the review is open.
  const underReview = await finishedGame(harness, 'Review');
  await harness.db.query(
    `INSERT INTO match_reviews (id, game_id, status, reason)
     VALUES (gen_random_uuid(), $1, 'open', 'engine correlation')`,
    [underReview.gameId],
  );
  const third = await harness.ctx.archive.ingestPending();
  assert.equal(third.archived, 0, JSON.stringify(third));
  assert.equal(await harness.ctx.archive.archiveGame(underReview.gameId), 'skipped');
});
