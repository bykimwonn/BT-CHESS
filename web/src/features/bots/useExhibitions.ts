import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';
import {
  exhibitionClockText, type ExhibitionTimeControl, type TimelineMove,
} from '@shared/exhibitions';
import {
  advancePlayhead, buildTrack, duePosition, fenFor, isShowingResult, lastMoveFor,
  nextMoveAt, playheadAt,
  type ExhibitionTrack, type Playhead,
} from './playback';

/**
 * Live exhibitions, played from the server's timeline.
 *
 * The old hook asked for a fresh snapshot every two seconds and could only tick
 * the clocks between answers, so a slow or failed request froze the board while
 * the clocks ran on — and the next answer dropped every missed move at once.
 *
 * This one fetches a whole game once: every remaining move, stamped with the
 * server instant it happens. A local scheduler plays those moves at their exact
 * timestamps, so playback no longer depends on the network at all. Requests are
 * the *exception*: on load, on rollover, when the tab comes back, when the
 * connection returns, when the buffer is nearly spent, and every 45 s to correct
 * clock drift.
 *
 * Nothing here is authoritative — the timeline is. If a re-sync fails, the board
 * keeps playing what it already has and never resets.
 */

export interface LiveMove { uci: string; at: number }

export interface LiveBoard {
  timeControl: ExhibitionTimeControl;
  label: string;
  gameId: string;
  white: { name: string; level: number; avatar: string; botId: string };
  black: { name: string; level: number; avatar: string; botId: string };
  /** Start position of this airing. */
  initialFen: string;
  /** The position at `serverNow`, as the server computed it. */
  fen: string;
  /** Every move of this airing, played and to come, on the server clock. */
  timeline: TimelineMove[];
  /** Moves already played (relative to `startedAt`), for the move list. */
  moves: LiveMove[];
  /** Plies played so far. */
  ply: number;
  totalPly: number;
  baseMs: number;
  incrementMs: number;
  turn: 'white' | 'black';
  lastMove: { from: string; to: string } | null;
  clockWhiteMs: number;
  clockBlackMs: number;
  startedAt: number;
  endsAt: number;
  nextStartsAt: number;
  phase: 'live' | 'result';
  result: 'white' | 'black' | 'draw' | null;
  termination: string | null;
  opening?: string;
  serverNow: number;
  cyclePosition: number;
  cycleSize: number;
  /** Unshown games left in this cycle after this one. */
  cycleRemaining: number;
  /** Animation the board should use for the move that produced this position. */
  animationMs: number;
}

export interface ExhibitionInventory {
  pool: number;
  cycleSize: number;
  /** Unshown games left in this cycle after the current one. */
  remaining: number;
}

interface LivePayload {
  serverNow: number;
  boards: LiveBoard[];
  pool: Record<string, number>;
  inventory?: Record<string, ExhibitionInventory>;
}

interface FetchResult {
  payload: LivePayload;
  /** `performance.now()` when the request left. */
  sentAt: number;
  /** `performance.now()` when the answer arrived. */
  receivedAt: number;
}

/** Drift correction while a timeline is already loaded. */
const RESYNC_MS = 45_000;
/** Ask again when only this many moves are left before the game ends. */
const BUFFER_LOW = 6;
/** Never ask more often than this, whatever the trigger. */
const MIN_FETCH_GAP_MS = 8_000;
/** Clocks redraw ten times a second: smooth to the eye, cheap on a phone. */
const CLOCK_FRAME_MS = 100;

export function useExhibitions(enabled = true) {
  const query = useQuery<FetchResult>({
    queryKey: ['exhibitions-live'],
    queryFn: async () => {
      // The round-trip is measured around the request itself, so the offset is
      // taken from `performance.now()` on both sides: changing the device clock
      // while the page is open cannot move the board.
      const sentAt = performance.now();
      const payload = await api<LivePayload>('/exhibitions/live');
      const receivedAt = performance.now();
      return { payload, sentAt, receivedAt };
    },
    // A long interval, not a playback loop: the timeline is what plays.
    refetchInterval: enabled ? RESYNC_MS : false,
    refetchIntervalInBackground: false,
    staleTime: 20_000,
    retry: 2,
    retryDelay: (attempt) => Math.min(15_000, 1_500 * 2 ** attempt),
  });

  /** perf-clock → server-clock offset, from the lowest-latency sample so far. */
  const sync = useRef<{ skew: number; rtt: number } | null>(null);
  const tracks = useRef<Map<string, ExhibitionTrack>>(new Map());
  const heads = useRef<Map<string, Playhead>>(new Map());
  const timers = useRef<Map<string, number>>(new Map());
  const lastFetchAt = useRef(0);
  const lastRolloverRefetchAt = useRef(0);
  // A version counter, bumped by the move scheduler and the clock frame. The
  // refs above hold the hot state so a timer never captures a stale render.
  const [version, bump] = useState(0);
  const rerender = useCallback(() => bump((value) => value + 1), []);
  const refetchRef = useRef(query.refetch);
  useEffect(() => { refetchRef.current = query.refetch; }, [query.refetch]);

  /** Server time, measured on the monotonic clock. Never `Date.now()` alone. */
  const serverNow = useCallback((): number => {
    const offset = sync.current;
    if (offset) return performance.now() + offset.skew;
    // Before the first answer, the device clock is the only estimate there is.
    return Date.now();
  }, []);

  const refetchSoon = useCallback((minGapMs = MIN_FETCH_GAP_MS) => {
    if (performance.now() - lastFetchAt.current < minGapMs) return;
    lastFetchAt.current = performance.now();
    void refetchRef.current();
  }, []);

  /** Play forward to `now` on one board, then schedule its next move. */
  const step = useCallback((timeControl: string) => {
    const track = tracks.current.get(timeControl);
    const head = heads.current.get(timeControl);
    if (!track || !head) return;

    const now = serverNow();
    const next = advancePlayhead(head, track, now);
    if (next !== head) {
      heads.current.set(timeControl, next);
      rerender();
    }

    // The board is where the clock says; the next move is scheduled for its own
    // timestamp, not for the next poll.
    const at = nextMoveAt(track, next.ply);
    const existing = timers.current.get(timeControl);
    if (existing !== undefined) { window.clearTimeout(existing); timers.current.delete(timeControl); }
    if (at !== null) {
      const delay = Math.max(0, at - now);
      timers.current.set(timeControl, window.setTimeout(() => {
        timers.current.delete(timeControl);
        step(timeControl);
      }, delay));
      // The recording is nearly used up: ask for the next one early, quietly.
      if (track.timeline.length - next.ply <= BUFFER_LOW) refetchSoon(10_000);
    } else if (!isShowingResult(track, now)) {
      refetchSoon(10_000);
    }
    // The result has been on screen long enough that the next game should have
    // started: ask for it, but never faster than the server could advance.
    if (now > track.endsAt + track.resultMs) {
      if (now - lastRolloverRefetchAt.current > 5_000) {
        lastRolloverRefetchAt.current = now;
        refetchSoon(5_000);
      }
    }
  }, [refetchSoon, rerender, serverNow]);

  // Adopt a payload: sync the clock, rebuild tracks, keep playheads where they
  // are unless the game changed or the board has fallen behind.
  useEffect(() => {
    const data = query.data;
    if (!data) return;
    const { payload, sentAt, receivedAt } = data;
    const rtt = Math.max(0, receivedAt - sentAt);
    const previous = sync.current;
    // Prefer the fastest sample: a slow request drags its midpoint too late and
    // would make the board lag by half the round trip.
    if (!previous || rtt <= previous.rtt) {
      sync.current = { skew: payload.serverNow - (sentAt + receivedAt) / 2, rtt };
    }
    // A cold first request (a cold database, a waking dyno) can take seconds, and
    // its midpoint is then seconds away from the truth. Ask once more as soon as
    // it lands so a fast sample can replace that estimate.
    if (rtt > 1_000) refetchSoon(500);

    const now = serverNow();
    const seen = new Set<string>();
    // A 200 with an unexpected body (a proxy page, a half-deployed API) must not
    // throw inside an effect: the existing boards simply keep playing.
    const incoming = Array.isArray(payload.boards) ? payload.boards : [];
    for (const board of incoming) {
      const track = buildTrack(board);
      if (!track) continue;
      seen.add(board.timeControl);
      tracks.current.set(board.timeControl, track);
      const head = heads.current.get(board.timeControl);
      if (!head || head.gameId !== track.gameId) {
        heads.current.set(board.timeControl, playheadAt(track, now));
      } else {
        // Same game: never jump backwards, and catch up quietly if the tab was
        // asleep and the recording has moved further than we have.
        const due = duePosition(track, now).ply;
        if (head.ply > due) heads.current.set(board.timeControl, playheadAt(track, now));
        else if (due - head.ply > 2) heads.current.set(board.timeControl, { gameId: track.gameId, ply: due, animationMs: 0 });
      }
    }
    for (const key of [...tracks.current.keys()]) {
      if (!seen.has(key)) { tracks.current.delete(key); heads.current.delete(key); }
    }
    rerender();
    for (const control of seen) step(control);
  }, [query.data, refetchSoon, rerender, serverNow, step]);

  // Clock redraw: one animation frame loop for every board on the page.
  useEffect(() => {
    if (!enabled) return;
    let frame = 0;
    let last = 0;
    const loop = (time: number) => {
      frame = window.requestAnimationFrame(loop);
      if (time - last < CLOCK_FRAME_MS) return;
      last = time;
      if (document.visibilityState === 'hidden') return;
      if (tracks.current.size) rerender();
    };
    frame = window.requestAnimationFrame(loop);
    return () => window.cancelAnimationFrame(frame);
  }, [enabled, rerender]);

  // Coming back to the tab, or back online: reconcile with the server at once.
  useEffect(() => {
    if (!enabled) return;
    const reconcile = () => {
      if (document.visibilityState === 'hidden') return;
      refetchSoon(2_000);
      for (const control of tracks.current.keys()) step(control);
    };
    const onVisibility = () => { if (document.visibilityState === 'visible') reconcile(); };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', reconcile);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', reconcile);
    };
  }, [enabled, refetchSoon, step]);

  // Timers belong to the page, not to a render: clear them all on unmount.
  useEffect(() => () => {
    for (const timer of timers.current.values()) window.clearTimeout(timer);
    timers.current.clear();
  }, []);

  const boards = useMemo<LiveBoard[]>(() => {
    const payload = query.data?.payload;
    if (!payload || !Array.isArray(payload.boards)) return [];
    const now = serverNow();
    const views: LiveBoard[] = [];
    for (const board of payload.boards) {
      const track = tracks.current.get(board.timeControl);
      const head = heads.current.get(board.timeControl);
      if (!track || !head) continue;
      // Clocks always come from the timeline at `now`; the playhead only decides
      // how much of the recording has been *drawn*, which is at most one frame
      // behind during an animation.
      const position = duePosition(track, now);
      const phase: 'live' | 'result' = isShowingResult(track, now) ? 'result' : 'live';
      views.push({
        ...board,
        initialFen: track.fens[0] ?? board.initialFen,
        fen: fenFor(track, head.ply),
        ply: head.ply,
        totalPly: track.timeline.length,
        // Highlight the clock that matches the position actually drawn.
        turn: head.ply % 2 === 0 ? 'white' : 'black',
        lastMove: lastMoveFor(track, head.ply),
        clockWhiteMs: position.whiteMs,
        clockBlackMs: position.blackMs,
        phase,
        result: phase === 'result' ? board.result : null,
        termination: phase === 'result' ? board.termination : null,
        animationMs: head.animationMs,
        serverNow: now,
      });
    }
    return views;
    // `version` is the redraw trigger for the move scheduler and the clock frame.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query.data, serverNow, version]);

  return {
    boards,
    pool: query.data?.payload.pool ?? {},
    inventory: query.data?.payload.inventory ?? {},
    serverNow: serverNow(),
    loading: query.isLoading,
    // Only a failure with nothing to show is worth telling a viewer about: a
    // failed re-sync mid-game is invisible, because the timeline keeps playing.
    error: query.isError && !query.data,
    refresh: () => refetchSoon(0),
  };
}

/** The clock formatter lives in `shared/exhibitions` so the server, the tests and
 *  the client all round a clock the same way. */
export const clockText = exhibitionClockText;
