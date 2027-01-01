import { useCallback, useEffect, useRef, useState } from 'react';
import {
  QUICK_MATCH_BOT_AFTER_MS, QUICK_MATCH_POLL_MS,
  type CancelMatchResult, type QuickMatchState,
} from '@shared/matchmaking';
import type { TimeControl } from '@shared/contracts';
import { API_PREFIX, api, cookie, errorMessage } from '../../lib/api';

/**
 * The queue, as the player experiences it.
 *
 * Three rules shape this hook:
 *
 * 1. **One ticket.** A double tap, a slow network retry, or a second control
 *    pressed while the first request is still in flight must not create two
 *    queue entries. The server enforces it with a unique index; the client
 *    refuses to send the second request at all, so the common case never reaches
 *    the database.
 * 2. **The poll is the heartbeat.** Every status read tells the server this tab
 *    is still here. A ticket that stops being refreshed is not matched with a
 *    real player, which is what stops a closed tab from being paired.
 * 3. **Leaving is atomic.** Cancelling is a request that can answer "too late, a
 *    human was matched with you". When it does, the caller must open that game
 *    and never start a bot.
 */

export interface JoinInput {
  timeControl: TimeControl;
  stakeCents: number;
  acceptedTermsHash?: string;
}

export interface QuickMatchApi {
  state: QuickMatchState;
  /** Milliseconds spent in the queue, ticking once a second. */
  elapsedMs: number;
  /** True once the bot offer should be shown. The player is never moved by it. */
  botOfferAvailable: boolean;
  busy: boolean;
  error: string | null;
  join: (input: JoinInput) => Promise<void>;
  /** Leave the queue. Resolves with the server's answer, which may be `matched`. */
  leave: () => Promise<CancelMatchResult | null>;
  reset: () => void;
}

export function useQuickMatch(options: {
  onMatched: (gameId: string) => void;
  onEnded?: (reason: 'cancelled' | 'expired') => void;
}): QuickMatchApi {
  const { onMatched, onEnded } = options;
  const [state, setState] = useState<QuickMatchState>({ status: 'idle' });
  const [elapsedMs, setElapsedMs] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Refs because these are read inside timers and event handlers that must see
  // the current values without re-subscribing.
  const joining = useRef(false);
  const queuedAt = useRef<number | null>(null);
  const matchedRef = useRef(false);
  const onMatchedRef = useRef(onMatched);
  const onEndedRef = useRef(onEnded);
  onMatchedRef.current = onMatched;
  onEndedRef.current = onEnded;

  const settle = useCallback((gameId: string) => {
    if (matchedRef.current) return;
    matchedRef.current = true;
    queuedAt.current = null;
    setState({ status: 'matched', gameId });
    onMatchedRef.current(gameId);
  }, []);

  const join = useCallback(async (input: JoinInput) => {
    if (joining.current) return;
    joining.current = true;
    matchedRef.current = false;
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ status: 'queued' | 'matched'; gameId?: string; ticketId: string }>('/matchmaking', {
        method: 'POST',
        body: {
          timeControl: input.timeControl,
          stakeCents: input.stakeCents,
          ratingRange: 300,
          acceptedTermsHash: input.acceptedTermsHash,
        },
      });
      if (result.status === 'matched' && result.gameId) { settle(result.gameId); return; }
      if (!result.ticketId) { setState({ status: 'idle' }); return; }
      queuedAt.current = Date.now();
      setElapsedMs(0);
      setState({ status: 'queued', ticketId: result.ticketId, queuedAt: queuedAt.current });
    } catch (failure) {
      setError(errorMessage(failure));
      setState({ status: 'idle' });
    } finally {
      joining.current = false;
      setBusy(false);
    }
  }, [settle]);

  const leave = useCallback(async (): Promise<CancelMatchResult | null> => {
    try {
      const result = await api<CancelMatchResult>('/matchmaking', { method: 'DELETE' });
      // A human may have been matched in the moment before the cancel landed.
      if (result.status === 'matched' && result.gameId) { settle(result.gameId); return result; }
      queuedAt.current = null;
      setState({ status: 'cancelled' });
      onEndedRef.current?.('cancelled');
      return result;
    } catch (failure) {
      setError(errorMessage(failure));
      return null;
    }
  }, [settle]);

  const reset = useCallback(() => {
    matchedRef.current = false;
    queuedAt.current = null;
    setElapsedMs(0);
    setError(null);
    setState({ status: 'idle' });
  }, []);

  // The elapsed clock. One second is enough to be reassuring and cheap enough to
  // ignore; the queue's own granularity is the poll interval.
  useEffect(() => {
    if (state.status !== 'queued') return undefined;
    const started = Date.now();
    const timer = window.setInterval(() => setElapsedMs(Date.now() - started), 1_000);
    return () => window.clearInterval(timer);
  }, [state.status]);

  // Polling. Each read is also the heartbeat the matcher requires.
  useEffect(() => {
    if (state.status !== 'queued') return undefined;
    let stopped = false;
    let timer = 0;
    const tick = async () => {
      try {
        const result = await api<{ status: string; gameId?: string }>('/matchmaking');
        if (stopped) return;
        if (result.status === 'matched' && result.gameId) { settle(result.gameId); return; }
        if (result.status !== 'queued') {
          queuedAt.current = null;
          setState({ status: result.status === 'expired' ? 'expired' : 'cancelled' });
          onEndedRef.current?.(result.status === 'expired' ? 'expired' : 'cancelled');
          return;
        }
      } catch {
        // A dropped poll is not a dropped ticket: keep waiting and try again.
      }
      if (!stopped) timer = window.setTimeout(() => void tick(), QUICK_MATCH_POLL_MS);
    };
    timer = window.setTimeout(() => void tick(), QUICK_MATCH_POLL_MS);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [state, settle]);

  // A closed tab must leave the queue. `keepalive` lets the request outlive the
  // page, and the CSRF header is what makes it acceptable to the server.
  useEffect(() => {
    if (state.status !== 'queued') return undefined;
    const send = () => {
      void fetch(`${API_PREFIX}/matchmaking`, {
        method: 'DELETE',
        keepalive: true,
        credentials: 'same-origin',
        headers: { 'X-CSRF-Token': cookie('rs_csrf') },
      }).catch(() => undefined);
    };
    window.addEventListener('pagehide', send);
    window.addEventListener('beforeunload', send);
    return () => {
      window.removeEventListener('pagehide', send);
      window.removeEventListener('beforeunload', send);
    };
  }, [state.status]);

  return {
    state,
    elapsedMs,
    botOfferAvailable: state.status === 'queued' && elapsedMs >= QUICK_MATCH_BOT_AFTER_MS,
    busy,
    error,
    join,
    leave,
    reset,
  };
}
