import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { advanceClocks, exhibitionClockText, type ExhibitionTimeControl } from '@shared/exhibitions';

/**
 * Live exhibitions, derived from the server's schedule.
 *
 * The server answers "what has happened so far and when did this game start".
 * Everything that moves between polls — the ticking clocks, the millisecond a
 * move lands — is recomputed here from the *server's* anchor time, never the
 * device's, so a phone with a wrong clock still shows the same board as everyone
 * else, and a refresh simply catches up.
 */

export interface LiveMove { uci: string; at: number }

export interface LiveBoard {
  timeControl: ExhibitionTimeControl;
  label: string;
  gameId: string;
  white: { name: string; level: number; avatar: string; botId: string };
  black: { name: string; level: number; avatar: string; botId: string };
  fen: string;
  moves: LiveMove[];
  ply: number;
  turn: 'white' | 'black';
  lastMove: { from: string; to: string } | null;
  clockWhiteMs: number;
  clockBlackMs: number;
  startedAt: number;
  endsAt: number;
  nextStartsAt: number;
  phase: 'live' | 'result';
  result?: 'white' | 'black' | 'draw';
  termination?: string;
  opening?: string;
  serverNow: number;
  cyclePosition: number;
  cycleSize: number;
}

interface LivePayload {
  serverNow: number;
  boards: LiveBoard[];
  pool: Record<string, number>;
}

export function useExhibitions(enabled = true, intervalMs = 2_000) {
  const query = useQuery({
    queryKey: ['exhibitions-live'],
    queryFn: () => api<LivePayload>('/exhibitions/live'),
    // Two seconds keeps a move landing close to its timestamp while staying
    // cheap enough for a phone on metered data.
    refetchInterval: enabled ? intervalMs : false,
    refetchIntervalInBackground: false,
    staleTime: 0,
    retry: 1,
  });

  // A payload without a clock (an error page, an old cache) must not poison the
  // arithmetic with NaN: fall back to this device's clock.
  const skew = useMemo(
    () => (query.data && Number.isFinite(query.data.serverNow) ? query.data.serverNow - Date.now() : 0),
    [query.data],
  );
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    // A quarter-second tick redraws the clocks; no request is involved.
    const timer = window.setInterval(() => setTick((value) => value + 1), 250);
    return () => window.clearInterval(timer);
  }, [enabled]);

  const serverNow = Date.now() + skew;
  const boards = useMemo(
    () => (Array.isArray(query.data?.boards) ? query.data.boards : []).map((board) => catchUp(board, serverNow)),
    // `tick` is the redraw trigger; `serverNow` changes with it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [query.data, tick],
  );

  return {
    boards,
    pool: query.data?.pool ?? {},
    serverNow,
    loading: query.isLoading,
    error: query.isError,
    refresh: () => void query.refetch(),
  };
}

/**
 * Where the board really is, right now.
 *
 * The server sends the moves that have happened and the clocks at that instant.
 * Between polls we only *subtract* from the mover's clock: a move cannot be
 * invented locally, so the board can never run ahead of what the server said.
 */
export function catchUp(board: LiveBoard, serverNow: number): LiveBoard {
  return {
    ...advanceClocks(board, serverNow),
    phase: serverNow >= board.endsAt ? 'result' : 'live',
  };
}

/** The clock formatter lives in `shared/exhibitions` so the server, the tests and
 *  the client all round a clock the same way. */
export const clockText = exhibitionClockText;
