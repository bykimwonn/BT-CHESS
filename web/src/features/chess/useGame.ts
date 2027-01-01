import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import type { GameSnapshot } from '@shared/contracts';
import { api, errorMessage, isNetworkError } from '../../lib/api';
import { useAuth } from '../../app/AuthProvider';
import { boardDelay, chatDelay, presenceDelay } from './polling';

interface ChatMessage { username: string; text: string; at: string }

/**
 * A move the player queued during the opponent's turn.
 *
 * One premove at a time, the Lichess rule: it is executed the instant the
 * opponent's move arrives if it is legal in the new position, and dropped (with a
 * one-line notice, never a dialog) if it is not. Chess.com allows several queued
 * premoves; one is the honest default for a server-authoritative board because
 * every queued move still has to be accepted by the server.
 */
export interface Premove { from: string; to: string; promotion?: string }

export function useGame(gameId: string) {
  const { user } = useAuth();
  const [snapshot, setSnapshot] = useState<GameSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [chat, setChat] = useState<ChatMessage[]>([]);
  const [replayPly, setReplayPly] = useState<number | null>(null);
  const [pendingMove, setPendingMove] = useState(false);
  const [premove, setPremove] = useState<Premove | null>(null);
  const [premoveNotice, setPremoveNotice] = useState<string | null>(null);
  const premoveRef = useRef<Premove | null>(null);
  const [apiReachable, setApiReachable] = useState(false);
  const serverOffset = useRef(0);
  const pollInFlight = useRef(false);

  useEffect(() => {
    if (!user || !gameId) return;
    try { localStorage.setItem(`rookstone:last-game:${user.id}`, gameId); } catch { /* storage may be disabled */ }
  }, [gameId, user?.id]);

  const refresh = useCallback(async () => {
    if (pollInFlight.current) return null;
    pollInFlight.current = true;
    try {
      const next = await api<GameSnapshot>(`/games/${gameId}`);
      serverOffset.current = Date.parse(next.serverTime) - Date.now();
      setSnapshot(next);
      setError(null);
      setApiReachable(true);
      return next;
    } catch (err) {
      // A network blip is not news: the header's signal bars show it, the board
      // keeps the last confirmed position, and the next poll fixes it. Only a
      // server answer is worth a sentence on screen.
      setApiReachable(false);
      if (!isNetworkError(err)) setError(errorMessage(err));
      throw err;
    } finally {
      setLoading(false);
      pollInFlight.current = false;
    }
  }, [gameId]);

  const status = snapshot?.status ?? null;

  useEffect(() => {
    // Register presence on mount, before the first snapshot arrives: matchmaking
    // drops both players into /game/:id and the opponent's board reads presence
    // immediately, so waiting for status === 'active' showed a false "offline".
    if (!user) return;
    let stopped = false;
    let timer = 0;
    async function beat() {
      await api(`/games/${gameId}/presence`, { method: 'POST', body: {} }).catch(() => undefined);
      if (stopped) return;
      const delay = presenceDelay({ status, hidden: document.hidden });
      if (delay === null) return; // game decided: no more heartbeats to send
      timer = window.setTimeout(beat, delay);
    }
    void beat();
    // Returning to the tab re-announces presence straight away instead of
    // waiting out the slow hidden cadence.
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      window.clearTimeout(timer);
      void beat();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [gameId, user?.id, status]);

  useEffect(() => {
    let stopped = false;
    let timer = 0;
    async function poll() {
      try { await refresh(); } catch { /* keep retrying while this view is mounted */ }
      if (stopped) return;
      timer = window.setTimeout(poll, boardDelay({ status, hidden: document.hidden, premove: !!premoveRef.current }));
    }
    void poll();
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      window.clearTimeout(timer);
      void poll();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refresh, status]);

  useEffect(() => {
    let stopped = false;
    let timer = 0;
    async function loadChat() {
      try {
        const data = await api<{ items: ChatMessage[] }>(`/games/${gameId}/chat`);
        if (!stopped) setChat(data.items);
      } catch { /* chat is ancillary to the board */ }
      if (stopped) return;
      const delay = chatDelay({ status, hidden: document.hidden });
      if (delay === null) return; // hidden or finished: nothing to read
      timer = window.setTimeout(loadChat, delay);
    }
    void loadChat();
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      window.clearTimeout(timer);
      void loadChat();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [gameId, status]);

  const [clockTick, setClockTick] = useState(0);
  useEffect(() => {
    if (snapshot?.status !== 'active') return;
    const timer = window.setInterval(() => setClockTick((n) => n + 1), 200);
    return () => window.clearInterval(timer);
  }, [snapshot?.status]);
  const displayClocks = useMemo(() => {
    if (!snapshot) return { white: 0, black: 0 };
    let white = snapshot.whiteClockMs, black = snapshot.blackClockMs;
    if (snapshot.status === 'active' && snapshot.turnStartedAt) {
      const serverNow = Date.now() + serverOffset.current;
      const elapsed = Math.max(0, serverNow - Date.parse(snapshot.turnStartedAt));
      if (snapshot.fen.split(' ')[1] === 'w') white = Math.max(0, white - elapsed);
      else black = Math.max(0, black - elapsed);
    }
    return { white, black };
    // clockTick intentionally triggers local display countdown between polls.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot, clockTick]);

  const submitMove = useCallback(async (from: string, to: string, promotion?: string) => {
    if (!snapshot) throw new Error('Game state is not loaded');
    const nonce = crypto.randomUUID();
    setPendingMove(true);
    try {
      const result = await api<{ snapshot: GameSnapshot }>(`/games/${gameId}/moves`, {
        method: 'POST', body: { gameId, version: snapshot.version, from, to, promotion, nonce },
      });
      serverOffset.current = Date.parse(result.snapshot.serverTime) - Date.now();
      setSnapshot(result.snapshot);
      setError(null);
      return result.snapshot;
    } catch (err) {
      await refresh().catch(() => undefined);
      const message = errorMessage(err);
      if (!isNetworkError(err)) setError(message);
      throw new Error(message);
    } finally { setPendingMove(false); }
  }, [snapshot, gameId, refresh]);

  // --------------------------------------------------------------- premoves
  const queuePremove = useCallback((from: string, to: string, promotion?: string) => {
    setPremoveNotice(null);
    setPremove({ from, to, promotion });
    // Ask for a snapshot straight away: the opponent may have moved while the
    // player was still placing the piece.
    void refresh().catch(() => undefined);
  }, [refresh]);

  const clearPremove = useCallback(() => setPremove(null), []);

  useEffect(() => { premoveRef.current = premove; }, [premove]);

  // The game ended or the board is not ours to act on: nothing to wait for.
  useEffect(() => {
    if (snapshot && snapshot.status !== 'active') setPremove(null);
  }, [snapshot?.status]);

  const action = useCallback(async (restPath: string, payload: Record<string, unknown> = {}) => {
    try {
      await api(`/games/${gameId}/${restPath}`, { method: 'POST', body: payload });
      await refresh();
    } catch (err) {
      if (!isNetworkError(err)) setError(errorMessage(err));
      throw err;
    }
  }, [gameId, refresh]);

  const resign = useCallback(() => action('resign'), [action]);
  /** Only offered by the board before real play starts; the server re-checks. */
  const abort = useCallback(() => action('abort'), [action]);
  const offerDraw = useCallback(() => action('draw-offer'), [action]);
  const answerDraw = useCallback((accept: boolean) => action('draw-answer', { accept }), [action]);
  const claimDraw = useCallback(() => action('claim-draw'), [action]);
  const sendChat = useCallback(async (text: string) => {
    const message = await api<ChatMessage>(`/games/${gameId}/chat`, { method: 'POST', body: { text } });
    setChat((list) => [...list.slice(-49), message]);
  }, [gameId]);

  const viewerColor = useMemo<'white' | 'black' | null>(() => {
    if (!snapshot || !user) return null;
    if (snapshot.white.userId === user.id) return 'white';
    if (snapshot.black.userId === user.id) return 'black';
    return null;
  }, [snapshot, user]);
  const isSpectator = !!snapshot && !viewerColor;
  const isMyTurn = !!snapshot && snapshot.status === 'active' && !!viewerColor &&
    ((snapshot.fen.split(' ')[1] === 'w' && viewerColor === 'white') ||
      (snapshot.fen.split(' ')[1] === 'b' && viewerColor === 'black'));

  // Fire the queued premove the moment it becomes our turn. Whether it is legal
  // is only knowable now — that is the whole point of a premove.
  useEffect(() => {
    if (!premove || !snapshot || snapshot.status !== 'active' || !isMyTurn || pendingMove) return;
    const queued = premove;
    setPremove(null);
    let legal = false;
    try {
      legal = new Chess(snapshot.fen).moves({ verbose: true }).some((move) =>
        move.from === queued.from && move.to === queued.to &&
        (!queued.promotion || move.promotion === queued.promotion));
    } catch { legal = false; }
    if (!legal) {
      setPremoveNotice('Premove dropped — it is not legal in this position.');
      return;
    }
    void submitMove(queued.from, queued.to, queued.promotion)
      .catch((error: unknown) => setPremoveNotice(`Premove dropped — ${errorMessage(error)}`));
  }, [premove, snapshot?.fen, isMyTurn, pendingMove, submitMove]); // eslint-disable-line react-hooks/exhaustive-deps

  const replayFen = replayPly === null || !snapshot
    ? snapshot?.fen ?? null
    : replayPly === 0 ? snapshot.initialFen : snapshot.moves[replayPly - 1]?.fen ?? snapshot.fen;
  const replayUciMoves = replayPly === null || !snapshot
    ? snapshot?.moves.map((m) => m.uci) ?? []
    : snapshot.moves.slice(0, replayPly).map((m) => m.uci);

  return {
    snapshot, loading, error, refresh, chat, clocks: displayClocks,
    submitMove, pendingMove, resign, abort, offerDraw, answerDraw, claimDraw, sendChat,
    premove, queuePremove, clearPremove, premoveNotice, clearPremoveNotice: () => setPremoveNotice(null),
    viewerColor, isSpectator, isMyTurn, connected: apiReachable,
    orientation: (viewerColor ?? 'white') as 'white' | 'black',
    replayPly, setReplayPly, replayFen, replayUciMoves,
  };
}
