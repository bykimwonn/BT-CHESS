import { Chess, type Square } from 'chess.js';

/**
 * Puzzle line logic, shared by the attempt route and the reply route.
 *
 * A stored puzzle is `fen` (the position the solver starts from, after the
 * opponent's blunder), `solution` (the full line the solver must produce, with
 * the opponent's forced answers interleaved at odd indices) and `theme`.
 *
 * The important rule: the solver only ever plays *their* moves. The opponent's
 * answers are part of the stored line and are played back by the server. Before
 * this module existed the board made the player move for the opponent too, and
 * verification demanded one specific answer — so a mate-in-2 whose defence had
 * two legal replies was unsolvable even when the player found the mate.
 */
export interface StoredPuzzle {
  fen: string;
  solution: string[];
  theme: string;
}

export type MoveCheck =
  | { correct: false; reason: string }
  | { correct: true; complete: boolean; reply?: string; fen: string };

const UCI = /^[a-h][1-8][a-h][1-8][qrbn]?$/;

/** How many moves the solver themselves must play. */
export function solverMoveCount(solution: string[]): number {
  return Math.ceil(solution.length / 2);
}

function apply(chess: Chess, uci: string): boolean {
  if (!UCI.test(uci)) return false;
  try {
    const move = chess.move({
      from: uci.slice(0, 2) as Square,
      to: uci.slice(2, 4) as Square,
      promotion: uci[4],
    });
    return Boolean(move);
  } catch {
    return false;
  }
}

/**
 * Check the solver's moves so far and, when the line continues, name the
 * opponent's answer. `moves` must be the solver's moves only.
 */
export function checkSolverMoves(puzzle: StoredPuzzle, moves: string[]): MoveCheck {
  if (!moves.length) return { correct: false, reason: 'No moves played yet' };
  if (moves.length > solverMoveCount(puzzle.solution)) {
    return { correct: false, reason: 'More moves than the puzzle has' };
  }
  const chess = new Chess();
  try { chess.load(puzzle.fen); } catch { return { correct: false, reason: 'Puzzle position is unreadable' }; }

  let lastAnswer: string | undefined;
  for (let i = 0; i < moves.length; i += 1) {
    const expected = puzzle.solution[i * 2];
    if (!expected || moves[i] !== expected) return { correct: false, reason: 'That is not the puzzle move' };
    if (!apply(chess, moves[i]!)) return { correct: false, reason: 'That is not the puzzle move' };
    const answer = puzzle.solution[i * 2 + 1];
    if (answer) {
      // The opponent's answer is forced by the stored line; if it is not legal
      // here the row itself is broken, which is a data problem, not a player one.
      if (!apply(chess, answer)) return { correct: false, reason: 'Puzzle line is broken' };
      lastAnswer = answer;
    }
  }

  // The line is complete once the solver has played every move of it, i.e. when
  // there is no further solver move at this index.
  const complete = puzzle.solution[moves.length * 2] === undefined;
  return { correct: true, complete, reply: complete ? undefined : lastAnswer, fen: chess.fen() };
}

/**
 * Exact-solution verification for a recorded attempt.
 *
 * Two shapes are accepted so old clients keep working: the solver's moves only,
 * or the whole line with the opponent's answers included. Odd (opponent) moves
 * in a full line must match the stored line exactly, which is what the previous
 * implementation required.
 *
 * Checkmate is required only for mate themes. Requiring it everywhere made every
 * non-mate puzzle (forks, pins, endgames — the majority of a real puzzle set)
 * impossible to solve: the moves matched and the answer was still marked wrong.
 */
export function verifySolution(puzzle: StoredPuzzle, moves: string[]): boolean {
  const { solution, theme } = puzzle;

  if (moves.length === solution.length) {
    const chess = new Chess();
    try { chess.load(puzzle.fen); } catch { return false; }
    for (let i = 0; i < moves.length; i += 1) {
      if (!apply(chess, moves[i]!)) return false;
    }
    const lineMatches = moves.every((move, index) => move === solution[index]);
    if (!lineMatches) return false;
    return /^mateIn\d$/.test(theme) ? chess.isCheckmate() : true;
  }

  if (moves.length === solverMoveCount(solution)) {
    const check = checkSolverMoves(puzzle, moves);
    if (!check.correct || !check.complete) return false;
    if (!/^mateIn\d$/.test(theme)) return true;
    const chess = new Chess();
    chess.load(check.fen);
    return chess.isCheckmate();
  }

  return false;
}
