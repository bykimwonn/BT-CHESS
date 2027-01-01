/**
 * Shared shapes for bot exhibitions.
 *
 * A pool game is data, not code: a legal move list with the think time each move
 * took, and (for pools generated since v2) the SAN of each move so the integrity
 * of a recording can be checked without replaying it twice. The server never
 * plays chess for an exhibition — it reads one of these and publishes the whole
 * timeline with absolute server timestamps, which is what lets a viewer play it
 * back smoothly without asking again for every move.
 */

export type ExhibitionTimeControl = 'blitz' | 'rapid';

export interface PoolMove {
  /** UCI move, e.g. `e2e4`. */
  uci: string;
  /** Think time this move took, in milliseconds. This is the schedule. */
  ms: number;
}

/**
 * One move of an exhibition, placed on the server's clock.
 *
 * `atMs` is an absolute server timestamp (epoch milliseconds): the instant the
 * move appears on every board. The clocks are the values *after* the move. This
 * is the only move shape the live feed sends, and it is why a client can keep
 * playing when the network stops answering.
 */
export interface TimelineMove {
  uci: string;
  san: string;
  /** 1-based ply number, so a duplicated delivery is easy to spot. */
  ply: number;
  atMs: number;
  whiteClockMs: number;
  blackClockMs: number;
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
  /** Standard algebraic notation per ply; validated by the generator. */
  sans?: string[];
  /** FENs of the recording's ends, so a corrupted row is obvious. */
  initialFen?: string;
  finalFen?: string;
  /** How this game was produced, so the pool is reproducible. */
  generation?: { generator: string; seed: number };
}

/** Only the controls that are actually shown. 1+0 bullet was removed on purpose. */
export const EXHIBITION_CONTROLS: readonly ExhibitionTimeControl[] = ['blitz', 'rapid'];

/** Clock settings shown on the board, and used to tick the clocks. */
export const EXHIBITION_CLOCKS: Record<ExhibitionTimeControl, { label: string; baseMs: number; incrementMs: number }> = {
  blitz: { label: '3+2', baseMs: 180_000, incrementMs: 2_000 },
  rapid: { label: '10+0', baseMs: 600_000, incrementMs: 0 },
};

/** How long a finished match lingers on screen before the next one starts. */
export const EXHIBITION_RESULT_MS = 8_000;

/** Below this the pool cannot honour "no repeats until it is exhausted". */
export const EXHIBITION_MIN_POOL = 100;

/**
 * Unshown games left in the current cycle before the operator is warned. A
 * cycle is a shuffled pass through the whole pool, so when this runs out the
 * hall is about to start repeating itself.
 */
export const EXHIBITION_INVENTORY_MIN = 15;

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

/** The clock settings an exhibition game is played at. */
export interface ExhibitionClockConfig {
  baseMs: number;
  incrementMs: number;
}

/**
 * Place a recorded game on a wall clock, once.
 *
 * The schedule is the sum of the think times: move *n* lands `ms` after move
 * *n-1*, and the anchor is the instant the first move's clock started. The
 * increment goes to the side that moved, which is how the games were generated.
 *
 * The result is cached by the caller (it depends only on the recording and the
 * anchor), and every viewer of that airing gets exactly the same array.
 */
export function buildTimeline(input: {
  moves: readonly PoolMove[];
  sans?: readonly string[];
  clock: ExhibitionClockConfig;
  startedAt: number;
}): TimelineMove[] {
  let whiteMs = input.clock.baseMs;
  let blackMs = input.clock.baseMs;
  let at = input.startedAt;
  const timeline: TimelineMove[] = [];
  for (let index = 0; index < input.moves.length; index += 1) {
    const move = input.moves[index]!;
    const whiteMoved = index % 2 === 0;
    at += Math.max(0, move.ms);
    if (whiteMoved) whiteMs = Math.max(0, whiteMs - Math.max(0, move.ms)) + input.clock.incrementMs;
    else blackMs = Math.max(0, blackMs - Math.max(0, move.ms)) + input.clock.incrementMs;
    timeline.push({
      uci: move.uci,
      san: input.sans?.[index] ?? '',
      ply: index + 1,
      atMs: at,
      whiteClockMs: whiteMs,
      blackClockMs: blackMs,
    });
  }
  return timeline;
}

export interface TimelinePosition {
  /** How many plies have been played at this instant. */
  ply: number;
  turn: 'white' | 'black';
  whiteMs: number;
  blackMs: number;
  lastMove: TimelineMove | null;
}

/**
 * Where a timeline is at an arbitrary instant.
 *
 * This is the *only* clock arithmetic in the system: the server uses it to
 * publish "now", the client uses it every frame while the board plays. It never
 * invents a move — the position is the last move whose `atMs` has passed — so a
 * client can never run ahead of the recording.
 */
export function clocksAt(
  timeline: readonly TimelineMove[],
  clock: ExhibitionClockConfig,
  startedAt: number,
  now: number,
): TimelinePosition {
  const elapsed = Math.max(0, now - startedAt);
  // Binary search: the last ply whose timestamp has passed.
  let low = 0;
  let high = timeline.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (timeline[mid]!.atMs <= now) { found = mid; low = mid + 1; } else high = mid - 1;
  }
  if (found < 0) {
    const whiteMs = Math.max(0, clock.baseMs - elapsed);
    return { ply: 0, turn: 'white', whiteMs, blackMs: clock.baseMs, lastMove: null };
  }
  const last = timeline[found]!;
  const thinking = Math.max(0, now - last.atMs);
  // An even number of plies played means White is on the move.
  const whiteToMove = (found + 1) % 2 === 0;
  return {
    ply: found + 1,
    turn: whiteToMove ? 'white' : 'black',
    whiteMs: whiteToMove ? Math.max(0, last.whiteClockMs - thinking) : last.whiteClockMs,
    blackMs: whiteToMove ? last.blackClockMs : Math.max(0, last.blackClockMs - thinking),
    lastMove: last,
  };
}

/** The part of a live board the legacy clock helper needs. */
export interface AdvancingBoard {
  moves: readonly { at: number }[];
  startedAt: number;
  endsAt: number;
  clockWhiteMs: number;
  clockBlackMs: number;
}

/**
 * Legacy helper kept for the pre-timeline board shape.
 *
 * New code uses {@link clocksAt}, which knows each move's timestamp. This one
 * only *subtracts* from the side to move, which is all the old snapshot payload
 * made possible; it stays because archived snapshots and older tests use it.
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
