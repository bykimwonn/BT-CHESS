import assert from 'node:assert/strict';
import test from 'node:test';
import { Chess } from 'chess.js';
import { EXHIBITION_POOL } from '../../server/seed/exhibitions.generated.js';
import { validateRecording, type RawGame } from '../../scripts/generate-exhibitions.js';

/**
 * The generator's gate is the only thing between a bad recording and a frozen
 * board, so it is tested directly: every case below must be *rejected*, and the
 * pool that ships must replay to exactly the position it claims to end on.
 */

const UCI_GAME = [
  'e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1b5', 'a7a6', 'b5a4', 'g8f6', 'e1g1', 'f8e7',
  'f1e1', 'b7b5', 'a4b3', 'd7d6', 'c2c3', 'e8g8', 'h2h3', 'c6a5', 'b3c2', 'c7c5',
];

/* ------------------------------------------------------------------ generator */

/**
 * The generator's gate is the only thing standing between a bad recording and a
 * frozen board, so it is tested directly: every case below must be *rejected*.
 */
function rawGame(overrides: Partial<RawGame> = {}): RawGame {
  return {
    timeControl: 'rapid',
    whiteBot: 'bot-01',
    blackBot: 'bot-02',
    whiteLevel: 1,
    blackLevel: 2,
    opening: 'Italian',
    moves: UCI_GAME.map((uci) => ({ uci, ms: 900 })),
    ply: UCI_GAME.length,
    durationMs: UCI_GAME.length * 900,
    result: 'draw',
    termination: 'agreement',
    ...overrides,
  } as RawGame;
}

test('the generator rejects a recording it cannot replay', () => {
  // An illegal move.
  const illegal = rawGame({
    moves: [{ uci: 'e2e4', ms: 900 }, { uci: 'e7e5', ms: 900 }, { uci: 'a1a8', ms: 900 },
      ...UCI_GAME.slice(3).map((uci) => ({ uci, ms: 900 }))],
  });
  assert.equal(typeof validateRecording(illegal, 1), 'string', 'an illegal ply is refused');

  // A time control the hall no longer runs.
  assert.equal(typeof validateRecording(rawGame({ timeControl: 'bullet' as never }), 1), 'string');
  // Too short to be an exhibition.
  assert.equal(typeof validateRecording(rawGame({ moves: UCI_GAME.slice(0, 4).map((uci) => ({ uci, ms: 900 })) }), 1), 'string');
  // A nonsense result string.
  assert.equal(typeof validateRecording(rawGame({ result: 'nonsense' as never }), 1), 'string');
  // A negative think time.
  const negative = rawGame();
  negative.moves = negative.moves.map((move, index) => (index === 2 ? { ...move, ms: -1 } : move));

  assert.equal(typeof validateRecording(negative, 1), 'string');
});

test('the generator rejects a declared result that disagrees with the board', () => {
  // The Legal trap: thirteen plies, ending in checkmate delivered by White.
  const legalTrap = ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1c4', 'd7d6', 'b1c3', 'c8g4',
    'f3e5', 'g4d1', 'c4f7', 'e8e7', 'c3d5'].map((uci) => ({ uci, ms: 800 }));

  // Scoring that mate for Black is a corrupt recording, not a close call.
  assert.equal(typeof validateRecording(rawGame({ moves: legalTrap, result: 'black' }), 1), 'string');
  // So is calling a checkmate a draw.
  assert.equal(typeof validateRecording(rawGame({ moves: legalTrap, result: 'draw' }), 1), 'string');

  const honest = validateRecording(rawGame({ moves: legalTrap, result: 'white' }), 1);
  assert.equal(typeof honest, 'object', 'the truthful recording is accepted');
  assert.ok(typeof honest === 'object');
  assert.equal(honest.sans?.length, legalTrap.length, 'a SAN is recorded for every ply');
  assert.equal(honest.sans?.at(-1), 'Nd5#', 'the mate is in the recording the client will replay');
  assert.equal(honest.initialFen, 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
  assert.match(honest.finalFen ?? '', /\bb\b/, 'the final position is recorded, not recomputed later');
  assert.equal(honest.generation?.generator, 'exhibitions-v2');
});

test('every shipped exhibition game is legal, complete and playable', () => {
  assert.ok(EXHIBITION_POOL.length >= 100, 'the pool is not empty');
  const seen = new Set<string>();
  for (const game of EXHIBITION_POOL) {
    assert.ok(['blitz', 'rapid'].includes(game.timeControl), 'bullet is retired from the pool');
    assert.equal(game.sans?.length, game.moves.length, `${game.sequenceHash}: one SAN per ply`);
    assert.equal(game.ply, game.moves.length);
    assert.ok(game.initialFen.startsWith('rnbqkbnr/pppppppp'), 'the start position is recorded');
    assert.ok(game.finalFen.includes(' '), 'the final position is recorded');
    assert.ok(game.moves.length >= 12, 'an exhibition is a real game');
    assert.ok(game.durationMs > 0);
    assert.equal(seen.has(game.sequenceHash), false, 'no duplicate recording inside the pool');
    seen.add(game.sequenceHash);

    // The whole game replays to the recorded final position — the same replay
    // the client performs, so a shipped row can never freeze a board.
    const chess = new Chess(game.initialFen);
    for (const move of game.moves) {
      chess.move({ from: move.uci.slice(0, 2), to: move.uci.slice(2, 4), promotion: move.uci.length > 4 ? move.uci[4] : undefined });
    }
    assert.equal(chess.fen(), game.finalFen, `${game.sequenceHash}: the move list matches the final position`);
  }
});
