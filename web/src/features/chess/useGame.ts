import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GameSnapshot } from '@shared/contracts';
import { api, errorMessage } from '../../lib/api';
import { useAuth } from '../../app/AuthProvider';

interface ChatMessage { username: string; text: string; at: string }

export function useGame(gameId: string) {
  const { user } = useAuth();
  const [snapshot, setSnapshot] = useState<GameSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [chat, setChat] = useState<ChatMessage[]>([]);
  const [replayPly, setReplayPly] = useState<number | null>(null);
  const [pendingMove, setPendingMove] = useState(false);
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
      setError(errorMessage(err));
      setApiReachable(false);
      throw err;
    } finally {
      setLoading(false);
      pollInFlight.current = false;
    }
  }, [gameId]);

  useEffect(() => {
    if (!user || snapshot?.status !== 'active') return;
    const heartbeat = () => { void api(`/games/${gameId}/presence`, { method: 'POST', body: {} }).catch(() => undefined); };
    heartbeat();
    const timer = window.setInterval(heartbeat, 5_000);
    return () => window.clearInterval(timer);
  }, [gameId, user?.id, snapshot?.status]);

  useEffect(() => {
    let stopped = false;
    let timer = 0;
    const poll = async () => {
      try { await refresh(); } catch { /* keep retrying while this view is mounted */ }
      if (!stopped) timer = window.setTimeout(poll, snapshot?.status === 'active' ? 1200 : 5000);
    };
    void poll();
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [refresh, snapshot?.status]);

  useEffect(() => {
    let stopped = false;
    const loadChat = async () => {
      try {
        const data = await api<{ items: ChatMessage[] }>(`/games/${gameId}/chat`);
        if (!stopped) setChat(data.items);
      } catch { /* chat is ancillary to the board */ }
    };
    void loadChat();
    const timer = window.setInterval(() => { void loadChat(); }, 2500);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [gameId]);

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
      setError(message);
      throw new Error(message);
    } finally { setPendingMove(false); }
  }, [snapshot, gameId, refresh]);

  const action = useCallback(async (restPath: string, payload: Record<string, unknown> = {}) => {
    try {
      await api(`/games/${gameId}/${restPath}`, { method: 'POST', body: payload });
      await refresh();
    } catch (err) { setError(errorMessage(err)); throw err; }
  }, [gameId, refresh]);

  const resign = useCallback(() => action('resign'), [action]);
  const offerDraw = useCallback(() => action('draw-offer'), [action]);
  const answerDraw = useCallback((accept: boolean) => action('draw-answer', { accept }), [action]);
  const claimDraw = useCallback(() => action('claim-draw'), [action]);
  const sendChat = useCallback(async (text: string) => {
    const message = await api<ChatMessage>(`/games/${gameId}/chat`, { method: 'POST', body: { text } });
    setChat((list) => [...list.slice(-49), message]);
  }, [gameId]);

  const viewerColor = useMemo(() => {
    if (!snapshot || !user) return null;
    if (snapshot.white.userId === user.id) return 'white';
    if (snapshot.black.userId === user.id) return 'black';
    return null;
  }, [snapshot, user]);
  const isSpectator = !!snapshot && !viewerColor;
  const isMyTurn = !!snapshot && snapshot.status === 'active' && !!viewerColor &&
    ((snapshot.fen.split(' ')[1] === 'w' && viewerColor === 'white') ||
      (snapshot.fen.split(' ')[1] === 'b' && viewerColor === 'black'));

  const replayFen = replayPly === null || !snapshot
    ? snapshot?.fen ?? null
    : replayPly === 0 ? snapshot.initialFen : snapshot.moves[replayPly - 1]?.fen ?? snapshot.fen;
  const replayUciMoves = replayPly === null || !snapshot
    ? snapshot?.moves.map((m) => m.uci) ?? []
    : snapshot.moves.slice(0, replayPly).map((m) => m.uci);

  return {
    snapshot, loading, error, refresh, chat, clocks: displayClocks,
    submitMove, pendingMove, resign, offerDraw, answerDraw, claimDraw, sendChat,
    viewerColor, isSpectator, isMyTurn, connected: apiReachable,
    orientation: (viewerColor ?? 'white') as 'white' | 'black',
    replayPly, setReplayPly, replayFen, replayUciMoves,
  };
}
