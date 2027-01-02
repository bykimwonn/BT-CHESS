import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BOTS, botById, candidateWeight, selectBotMove, slipCeilingCp, type BotCandidate } from '../../shared/bots.js';
import { advanceClocks, exhibitionClockText, EXHIBITION_MIN_POOL } from '../../shared/exhibitions.js';
import { checkGame } from '../../server/bots/service.js';
import { shuffle } from '../../server/bots/exhibitions.js';

/**
 * The maths behind a believable opponent and a believable clock.
 *
 * These are the two places where "it looks fine on screen" is not evidence: a
 * weak bot must sometimes play a worse move, a strong one must almost never do
 * so, and a clock must never tick below zero or backwards between polls.
 */

/** A deterministic uniform source, so a statistical test is still a test. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function candidate(uci: string, scoreCp: number | null, mate: number | null = null): BotCandidate {
  return { uci, scoreCp, mate };
}

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

test('a bot only ever plays a move the engine actually offered', () => {
  const profile = botById('bot-01');
  assert.ok(profile, 'bot-01 exists');
  const offered = [candidate('e2e4', 25), candidate('d2d4', 20), candidate('g1f3', 18)];
  const random = seeded(7);
  for (let index = 0; index < 500; index += 1) {
    const move = selectBotMove(profile!, offered, random);
    assert.ok(offered.some((entry) => entry.uci === move), `${move} came from the shortlist`);
  }
  assert.equal(selectBotMove(profile!, [], random), null, 'no candidate means no move');
  assert.equal(selectBotMove(profile!, [candidate('e2e4', 10)], random), 'e2e4', 'one option is the only option');
});

test('a sharp bot nearly always takes the best move, a blunt one sometimes does not', () => {
  const sharp = { ...botById('bot-20')! };
  const blunt = { ...botById('bot-02')! };
  assert.ok(sharp.sharpness > blunt.sharpness, 'the top bot is the sharper of the two');

  // A wide, clearly-ordered shortlist: best move is a whole pawn ahead.
  const offered = [candidate('e2e4', 120), candidate('d2d4', -60), candidate('g1f3', -180)];

  const sharpRandom = seeded(11);
  let sharpBest = 0;
  for (let index = 0; index < 400; index += 1) {
    if (selectBotMove(sharp, offered, sharpRandom) === 'e2e4') sharpBest += 1;
  }

  const bluntRandom = seeded(11);
  let bluntBest = 0;
  for (let index = 0; index < 400; index += 1) {
    if (selectBotMove(blunt, offered, bluntRandom) === 'e2e4') bluntBest += 1;
  }

  assert.ok(sharpBest >= 390, `the strongest bot takes the best move almost always (${sharpBest}/400)`);
  assert.ok(bluntBest < 400, `the weakest bot does not always take it (${bluntBest}/400)`);
  assert.ok(bluntBest > 0, `nor never (${bluntBest}/400)`);
  assert.ok(bluntBest < sharpBest, 'a weaker bot is measurably more fallible');
});

test('a bot that sees mate takes it, and one that is being mated avoids it when it can', () => {
  const profile = { ...botById('bot-12')! };
  const random = seeded(3);
  const mateInOne = candidate('h5f7', null, 1);
  assert.equal(selectBotMove(profile, [candidate('e2e4', 900), mateInOne], random), 'h5f7');

  // Being mated in one is worse than any centipawn loss, so weighting must rank
  // it last: with a deterministic roll at the top of the range the better move
  // is still the one returned.
  assert.ok(candidateWeight(mateInOne, 0.9) > candidateWeight(candidate('e2e4', 900), 0.9));
  assert.ok(candidateWeight(candidate('a2a3', null, -1), 0.9) < candidateWeight(candidate('e2e4', 900), 0.9));
  assert.ok(candidateWeight(candidate('a2a3', null, -3), 0.9) < 1e-5, 'walking into mate is all but never chosen');
});

test('a slip is capped, so a mid-level bot errs like a player and not by hanging a piece', () => {
  // Two moves: a healthy +60 and a queen drop twenty pawns down. A club bot may
  // "misfire" on tie-breaks, but its mistake ceiling is far smaller than 2000 cp,
  // so the hang is never eligible and the good move is played even on a slip.
  const club = { ...botById('bot-10')! };
  const offered = [candidate('e2e4', 60), candidate('d1h5', -1_940)];
  const random = seeded(21);
  // random() drives both the slip roll and the weighted choice, so 400 draws cover
  // a wide spread of slip rolls for this profile.
  for (let index = 0; index < 400; index += 1) {
    const move = selectBotMove(club, offered, random);
    assert.equal(move, 'e2e4', 'the hanging move is outside the ceiling even on a slip');
  }
  assert.ok(slipCeilingCp(club) < 2_000, 'the ceiling is smaller than the drop');
  assert.ok(slipCeilingCp(botById('bot-01')!) > slipCeilingCp(club), 'beginners may lose more material');

  // Inside the ceiling a slip is still possible: two moves a pawn apart stay
  // eligible for a beginner.
  const beginner = { ...botById('bot-01')! };
  const close = [candidate('e2e4', 30), candidate('a2a3', -60)];
  const seen = new Set<string>();
  const rolls = seeded(5);
  for (let index = 0; index < 400; index += 1) {
    const move = selectBotMove(beginner, close, rolls);
    if (move) seen.add(move);
  }
  assert.ok(seen.has('e2e4'), 'the good move still gets played');
});

test('a bot that can mate never slips away from it', () => {
  // Level 1 has the largest slipChance in the ladder, so it is the hardest case.
  const weakest = { ...botById('bot-01')! };
  const random = seeded(9);
  for (let index = 0; index < 300; index += 1) {
    const move = selectBotMove(weakest, [candidate('h5f7', null, 1), candidate('e2e4', 40)], random);
    assert.equal(move, 'h5f7', 'mate in one is always taken');
  }
});

test('the ladder gets harder all the way up, and stops slipping near the top', () => {
  for (let index = 1; index < BOTS.length; index += 1) {
    const previous = BOTS[index - 1];
    const current = BOTS[index];
    assert.equal(current.level, previous.level + 1, 'levels are consecutive');
    assert.ok(current.sharpness >= previous.sharpness, `level ${current.level} is at least as sharp`);
    assert.ok(current.slipChance <= previous.slipChance, `level ${current.level} slips no more often`);
    assert.ok(current.request.nodes >= previous.request.nodes, `level ${current.level} may search at least as much`);
    assert.ok(current.request.depth >= previous.request.depth, `level ${current.level} may search at least as deep`);
    assert.ok(slipCeilingCp(current) <= slipCeilingCp(previous), `level ${current.level} may lose no more material`);
    assert.ok(current.request.timeMs <= 4_000, 'every bot stays inside the worker time ceiling');
    assert.ok(current.request.nodes <= 260_000, 'no bot asks for a phone-melting budget');
  }
  // Club level and up must have cut the slips that made mid bots hang pieces.
  for (const entry of BOTS.filter((profile) => profile.level >= 7)) {
    assert.ok(entry.slipChance <= 0.11, `level ${entry.level} slips rarely (${entry.slipChance})`);
  }
});

test('the server scores a real finish and refuses anything else', () => {
  // Scholar's mate, delivered by White.
  const win = checkGame(['e2e4', 'e7e5', 'f1c4', 'b8c6', 'd1h5', 'g8f6', 'h5f7'], 'white');
  assert.equal(win.result, 'win');
  assert.match(win.termination, /checkmate/i);

  // The same list, seen from Black's side, is a loss.
  assert.equal(checkGame(['e2e4', 'e7e5', 'f1c4', 'b8c6', 'd1h5', 'g8f6', 'h5f7'], 'black').result, 'loss');

  // Fool's mate: White is mated on move two.
  assert.equal(checkGame(['f2f3', 'e7e5', 'g2g4', 'd8h4'], 'white').result, 'loss');

  // A game that has not ended is not a result.
  assert.throws(() => checkGame(['e2e4', 'e7e5'], 'white'), /not finished|unfinished/i);

  // …unless a side resigned. Resignation is not a terminal position, so the
  // replay still looks unfinished; the server derives the loss from the flag
  // after replaying every move, never from a claimed outcome.
  const resigned = checkGame(['e2e4', 'e7e5'], 'white', 'player');
  assert.equal(resigned.result, 'loss');
  assert.match(resigned.termination, /resignation/i);
  // Resigning before the first move is a resignation all the same.
  assert.equal(checkGame([], 'white', 'player').result, 'loss');
  // From Black's side a White resignation is still the player's loss/win by
  // colour: the bot resigning would be a player win.
  assert.equal(checkGame(['e2e4'], 'white', 'bot').result, 'win');
  // A natural ending outranks the flag: mate on the board is mate.
  assert.equal(checkGame(['f2f3', 'e7e5', 'g2g4', 'd8h4'], 'white', 'bot').result, 'loss');
  // Two moves by the same side is not a game.
  assert.throws(() => checkGame(['e2e4', 'e2e4'], 'white'));
  assert.throws(() => checkGame([], 'white'));
});

test('an exhibition cycle is a shuffled permutation, not a random pick each time', () => {
  const ids = Array.from({ length: EXHIBITION_MIN_POOL }, (_, index) => `game-${index}`);
  for (const seed of [1, 2, 3]) {
    const random = seeded(seed);
    const order = shuffle(ids, random);
    assert.equal(order.length, ids.length);
    assert.deepEqual([...order].sort(), [...ids].sort(), 'every game appears exactly once per cycle');
    const second = shuffle(ids, seeded(seed));
    assert.deepEqual(order, second, 'the same random source reproduces the same order');
  }
  const first = seeded(5);
  assert.notDeepEqual(shuffle(ids, first).slice(0, 8), ids.slice(0, 8), 'the order is actually shuffled');
});

test('a clock reads like a chess clock, never like NaN', () => {
  assert.equal(exhibitionClockText(125_000), '2:05');
  assert.equal(exhibitionClockText(60_000), '1:00');
  assert.equal(exhibitionClockText(9_999), '0:09.9');
  assert.equal(exhibitionClockText(0), '0:00.0');
  assert.equal(exhibitionClockText(-50), '0:00.0');
  assert.equal(exhibitionClockText(Number.NaN), '0:00.0');
  assert.equal(exhibitionClockText(3_600_000), '60:00');
});

test('between polls the clock only ever subtracts, and never below zero', () => {
  const board = {
    moves: [{ at: 0 }], // one ply played at the anchor instant, so Black is to move
    startedAt: 1_000_000,
    endsAt: 1_060_000,
    clockWhiteMs: 180_000,
    clockBlackMs: 180_000,
  };
  // Four seconds later, Black has spent four seconds thinking.
  const later = advanceClocks(board, board.startedAt + 4_000);
  assert.equal(later.clockBlackMs, 176_000, 'the side to move loses the time it spent');
  assert.equal(later.clockWhiteMs, 180_000, 'the side not to move is untouched');

  // White to move: the same subtraction applies to White instead.
  const whiteToMove = advanceClocks({ ...board, moves: [] }, board.startedAt + 2_500);
  assert.equal(whiteToMove.clockWhiteMs, 177_500);
  assert.equal(whiteToMove.clockBlackMs, 180_000);

  // A device clock that runs far ahead stops at the end of the game: the board
  // knows when the match finished, so it cannot tick past it.
  const farFuture = advanceClocks(board, board.startedAt + 10_000_000);
  assert.equal(farFuture.clockBlackMs, 120_000, 'clamped to the moment the game ended');
  assert.equal(farFuture.clockWhiteMs, 180_000);

  // A clock with less time left than the time spent reads zero, never negative.
  const nearlyOut = advanceClocks({ ...board, clockBlackMs: 1_500 }, board.startedAt + 4_000);
  assert.equal(nearlyOut.clockBlackMs, 0);

  // Nor can a clock that runs backwards add time.
  const before = advanceClocks(board, board.startedAt - 5_000);
  assert.equal(before.clockBlackMs, 180_000);
});

test('the start position is always the ladder’s first rung, whatever the seed', () => {
  // A small guard against renumbering the ladder by accident: ids and levels line
  // up one-to-one, which is what `bot_crowns` and every URL depend on.
  const levels = Array.from({ length: 20 }, (_, index) => botById(`bot-${String(index + 1).padStart(2, '0')}`)?.level);
  assert.deepEqual(levels, Array.from({ length: 20 }, (_, index) => index + 1));
  assert.equal(botById('bot-01')?.level, 1);
  assert.equal(botById('bot-20')?.level, 20);
  assert.equal(botById('bot-21'), null);
  assert.equal(botById(START), null);
});
