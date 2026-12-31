/**
 * Shared shapes for bot exhibitions.
 *
 * A pool game is data, not code: a legal move list with the think time each move
 * took. The server never plays chess for an exhibition — it reads one of these
 * and works out where the board is now from the server clock.
 */

export type ExhibitionTimeControl = 'bullet' | 'blitz' | 'rapid';

export interface PoolMove {
  /** UCI move, e.g. `e2e4`. */
  uci: string;
  /** Think time this move took, in milliseconds. This is the schedule. */
  ms: number;
}

export interface PoolGame {
  timeControl: ExhibitionTimeControl;
  whiteBot: string;
  blackBot: string;
  whiteLevel: number;
  blackLevel: number;
  result: 'white' | 'black' | 'draw';
  termination: string;
  opening: string;
  moves: PoolMove[];
  ply: number;
  durationMs: number;
  /** sha256 of the move sequence: the pool's uniqueness check. */
  sequenceHash: string;
}

export const EXHIBITION_CONTROLS: readonly ExhibitionTimeControl[] = ['bullet', 'blitz', 'rapid'];

/** Clock settings shown on the board, and used to tick the clocks. */
export const EXHIBITION_CLOCKS: Record<ExhibitionTimeControl, { label: string; baseMs: number; incrementMs: number }> = {
  bullet: { label: '1+0', baseMs: 60_000, incrementMs: 0 },
  blitz: { label: '3+2', baseMs: 180_000, incrementMs: 2_000 },
  rapid: { label: '10+0', baseMs: 600_000, incrementMs: 0 },
};

/** How long a finished match lingers on screen before the next one starts. */
export const EXHIBITION_RESULT_MS = 8_000;

/** Below this the pool cannot honour "no repeats until it is exhausted". */
export const EXHIBITION_MIN_POOL = 100;

/** `125000` → `2:05`. Tenths appear under ten seconds, like a real clock. */
export function exhibitionClockText(ms: number): string {
  const clamped = Math.max(0, Number.isFinite(ms) ? ms : 0);
  const totalSeconds = Math.floor(clamped / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (clamped < 10_000) {
    const tenths = Math.floor((clamped % 1000) / 100);
    return `${minutes}:${String(seconds).padStart(2, '0')}.${tenths}`;
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** The part of a live board the clocks need. */
export interface AdvancingBoard {
  moves: readonly { at: number }[];
  startedAt: number;
  endsAt: number;
  clockWhiteMs: number;
  clockBlackMs: number;
}

/**
 * Where the board's clocks really are, between polls.
 *
 * The server sends every move that has happened and the clocks at that instant.
 * Locally we only *subtract* the time the side to move has spent since its last
 * move landed: a move can never be invented on the client, so a board cannot run
 * ahead of what the server said.
 */
export function advanceClocks<B extends AdvancingBoard>(board: B, serverNow: number): B {
  const elapsed = Math.max(0, serverNow - board.startedAt);
  const played = Math.min(elapsed, Math.max(0, board.endsAt - board.startedAt));
  const seen = board.moves.reduce((last, move) => (move.at <= played ? move.at : last), 0);
  const thinking = Math.max(0, played - seen);
  const whiteToMove = board.moves.length % 2 === 0;
  return {
    ...board,
    clockWhiteMs: whiteToMove ? Math.max(0, board.clockWhiteMs - thinking) : board.clockWhiteMs,
    clockBlackMs: whiteToMove ? board.clockBlackMs : Math.max(0, board.clockBlackMs - thinking),
  };
}
