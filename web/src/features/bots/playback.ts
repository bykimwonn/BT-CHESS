import { Chess } from 'chess.js';
import {
  EXHIBITION_RESULT_MS,
  clocksAt, type ExhibitionClockConfig, type TimelineMove, type TimelinePosition,
} from '@shared/exhibitions';

/**
 * Timeline playback for bot exhibitions.
 *
 * The server publishes a whole game as a list of moves stamped with absolute
 * server timestamps. This module turns that list into "where should the board be
 * at instant *t*" and nothing else: no fetching, no timers, no React. The hook
 * owns the timers, the tests own the clock.
 *
 * Two rules make the behaviour predictable:
 *
 *  - The board is never ahead of the timeline. A position exists because a move
 *    in the recording has a timestamp that has passed, never because time did.
 *  - A jump of more than one ply is a *recovery*, not a move. It is drawn
 *    directly (no animation) so waking a backgrounded tab does not replay thirty
 *    moves as a slideshow, and a single missed move still animates normally.
 */

/** A recording replayed into positions, ready to be played back. */
export interface ExhibitionTrack {
  gameId: string;
  /** `fens[0]` is the start position; `fens[n]` is after ply `n`. */
  fens: string[];
  timeline: TimelineMove[];
  startedAt: number;
  endsAt: number;
  /** How long the result stays on screen before the next game. */
  resultMs: number;
  clock: ExhibitionClockConfig;
}

/** Where one board currently stands locally. */
export interface Playhead {
  gameId: string;
  /** Plies applied to the board. */
  ply: number;
  /** Duration for the piece animation that produced this position; 0 = snap. */
  animationMs: number;
}

/** Animation bounds: long enough to read, short enough for a blitz game. */
export const ANIMATION_MIN_MS = 120;
export const ANIMATION_MAX_MS = 220;

/**
 * Replay a board's timeline into positions.
 *
 * This runs once per payload, not per frame and not per move: a move during
 * playback is then an array index, which is why a 1-move-per-second game costs
 * nothing on a low-powered phone.
 */
export function buildTrack(board: {
  gameId: string;
  initialFen: string;
  timeline: readonly TimelineMove[];
  startedAt: number;
  endsAt: number;
  baseMs: number;
  incrementMs: number;
}): ExhibitionTrack | null {
  if (!board.gameId || !Array.isArray(board.timeline)) return null;
  let chess: Chess;
  try { chess = new Chess(board.initialFen || undefined); } catch { return null; }
  const fens: string[] = [chess.fen()];
  const timeline: TimelineMove[] = [];
  for (const move of board.timeline) {
    try {
      chess.move({
        from: move.uci.slice(0, 2),
        to: move.uci.slice(2, 4),
        promotion: move.uci.length > 4 ? move.uci[4] : undefined,
      });
    } catch {
      // A corrupt tail stops the replay instead of inventing a position; the
      // generator refuses to write games like this, so this is defence in depth.
      break;
    }
    fens.push(chess.fen());
    timeline.push(move);
  }
  return {
    gameId: board.gameId,
    fens,
    timeline,
    startedAt: board.startedAt,
    endsAt: board.endsAt,
    resultMs: EXHIBITION_RESULT_MS,
    clock: { baseMs: board.baseMs, incrementMs: board.incrementMs },
  };
}

/** How many plies have happened at `now`. */
export function duePosition(track: ExhibitionTrack, now: number): TimelinePosition {
  const at = Math.min(now, track.endsAt);
  return clocksAt(track.timeline, track.clock, track.startedAt, at);
}

/** The instant the next unplayed move is due, or null when the game is over. */
export function nextMoveAt(track: ExhibitionTrack, ply: number): number | null {
  const next = track.timeline[ply];
  return next ? next.atMs : null;
}

/**
 * The animation to use for a move, shortened when the next one is close.
 *
 * A 3+2 game can move every 600 ms; a 220 ms animation would still be running
 * when the next move lands, so the duration follows the gap between moves.
 */
export function animationForMove(track: ExhibitionTrack, ply: number): number {
  const move = track.timeline[ply - 1];
  const previous = ply >= 2 ? track.timeline[ply - 2] : null;
  if (!move || !previous) return ANIMATION_MIN_MS;
  const gap = Math.max(0, move.atMs - previous.atMs);
  return Math.round(Math.min(ANIMATION_MAX_MS, Math.max(ANIMATION_MIN_MS, gap * 0.55)));
}

/**
 * Move the playhead to where the clock says it belongs.
 *
 * Returning the same object when nothing is due is deliberate: it lets the
 * caller skip a re-render between moves, which is most of the time.
 */
export function advancePlayhead(head: Playhead, track: ExhibitionTrack, now: number): Playhead {
  const due = Math.min(duePosition(track, now).ply, track.timeline.length);
  if (due <= head.ply) return head;
  const missed = due - head.ply;
  return {
    gameId: head.gameId,
    ply: due,
    // One missed move plays like a move; a burst is a recovery and is drawn.
    animationMs: missed === 1 ? animationForMove(track, due) : 0,
  };
}

/** A fresh playhead at the current instant: used on load, refresh and rollover. */
export function playheadAt(track: ExhibitionTrack, now: number): Playhead {
  return { gameId: track.gameId, ply: Math.min(duePosition(track, now).ply, track.timeline.length), animationMs: 0 };
}

/** True when the game's result card should be showing. */
export function isShowingResult(track: ExhibitionTrack, now: number): boolean {
  return now >= track.endsAt;
}

/** The FEN for a playhead, clamped so a stale index can never blank a board. */
export function fenFor(track: ExhibitionTrack, ply: number): string {
  const index = Math.max(0, Math.min(ply, track.fens.length - 1));
  return track.fens[index] ?? track.fens[0] ?? '8/8/8/8/8/8/8/8 w - - 0 1';
}

/** The move that produced a position, for the board's highlight. */
export function lastMoveFor(track: ExhibitionTrack, ply: number): { from: string; to: string } | null {
  const move = track.timeline[ply - 1];
  if (!move) return null;
  return { from: move.uci.slice(0, 2), to: move.uci.slice(2, 4) };
}
