import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess, type Color, type Square } from 'chess.js';
import {
  BOOK_MAX_PLY, botEngineRequest, bookAffinity, selectBotMove,
  type BotCandidate, type BotProfile,
} from '@shared/bots';
import { api } from '../../lib/api';
import { useStockfish } from '../engine/useStockfish';

/**
 * One ladder game, played entirely in the browser.
 *
 * The player's moves and the bot's moves both happen here; the server only sees
 * the finished move list, which it replays to decide whether a crown is owed.
 * That division is deliberate: the engine never runs on the server, and the
 * server never has to trust anything except the rules of chess.
 */

export interface BotMove {
  uci: string;
  san: string;
  by: 'player' | 'bot';
}

export interface BotOutcome {
  /** From the player's point of view. */
  result: 'win' | 'draw' | 'loss';
  reason: string;
  /**
   * The player resigned. A resignation is not a terminal chess position, so
   * the finish request must carry it explicitly or the server would (rightly)
   * refuse an unfinished game — and the player would see the result banner and
   * a "not finished yet" error at the same time.
   */
  resigned?: boolean;
}

export interface BotGameOptions {
  profile: BotProfile;
  /** Server-side game row the finish request will be checked against. */
  gameId: string | null;
  playerColor: Color;
  /** Fired once, when the board reaches a terminal position. */
  onFinished: (moves: string[], outcome: BotOutcome) => void;
  /** Set false for a friendly game (takebacks allowed by the caller). */
  crownGame?: boolean;
}

const BOT_MIN_THINK_MS = 260;

function outcomeOf(chess: Chess, playerColor: Color): BotOutcome | null {
  if (!chess.isGameOver()) return null;
  if (chess.isCheckmate()) {
    const loser = chess.turn();
    return loser === playerColor
      ? { result: 'loss', reason: 'Checkmate — the bot got you this time.' }
      : { result: 'win', reason: 'Checkmate. The crown is yours.' };
  }
  if (chess.isStalemate()) return { result: 'draw', reason: 'Stalemate — nobody can move.' };
  if (chess.isInsufficientMaterial()) return { result: 'draw', reason: 'Not enough pieces left to checkmate.' };
  if (chess.isThreefoldRepetition()) return { result: 'draw', reason: 'The same position appeared three times.' };
  return { result: 'draw', reason: 'Fifty moves passed without a pawn move or capture.' };
}

export function useBotGame({ profile, gameId, playerColor, onFinished, crownGame = true }: BotGameOptions) {
  const engine = useStockfish();
  const chessRef = useRef(new Chess());
  const runRef = useRef(0);
  const finishedRef = useRef(false);
  /** One bot calculation at a time: two timers can both ask, only one may run. */
  const botBusyRef = useRef(false);
  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;

  const [fen, setFen] = useState(chessRef.current.fen());
  const [moves, setMoves] = useState<BotMove[]>([]);
  const [thinking, setThinking] = useState(false);
  const [outcome, setOutcome] = useState<BotOutcome | null>(null);
  const [bookNote, setBookNote] = useState<'book' | 'engine' | null>(null);
  const [startedAt] = useState(() => Date.now());
  const [elapsedMs, setElapsedMs] = useState(0);

  useEffect(() => {
    if (outcome) return;
    const timer = window.setInterval(() => setElapsedMs(Date.now() - startedAt), 1_000);
    return () => window.clearInterval(timer);
  }, [outcome, startedAt]);

  const turn = useMemo(() => { try { return new Chess(fen).turn(); } catch { return 'w' as Color; } }, [fen]);
  const lastMove = useMemo(() => {
    const last = moves[moves.length - 1];
    if (!last) return null;
    return { from: last.uci.slice(0, 2), to: last.uci.slice(2, 4) };
  }, [moves]);

  const publish = useCallback(() => {
    const chess = chessRef.current;
    setFen(chess.fen());
    setMoves(chess.history({ verbose: true }).map((move) => ({
      uci: `${move.from}${move.to}${move.promotion ?? ''}`,
      san: move.san,
      by: move.color === playerColor ? 'player' : 'bot',
    })));
  }, [playerColor]);

  /**
   * End the game if it is over. Returns true only when a result was just decided.
   *
   * The guard was inverted here: "no result yet" was answered with `true`, so the
   * first move a player made ended the game before the bot was ever asked for a
   * reply — the ladder froze on "Waiting" forever with the board looking fine.
   */
  const settle = useCallback(() => {
    const result = outcomeOf(chessRef.current, playerColor);
    if (!result) return false;
    if (finishedRef.current) return true;
    finishedRef.current = true;
    setOutcome(result);
    setThinking(false);
    onFinishedRef.current(chessRef.current.history({ verbose: true }).map((move) => `${move.from}${move.to}${move.promotion ?? ''}`), result);
    return true;
  }, [playerColor]);

  /** Ask the book first (only early, only if this bot studies), then the engine. */
  const botMove = useCallback(async () => {
    const chess = chessRef.current;
    const run = runRef.current;
    if (finishedRef.current || botBusyRef.current) return;
    if (chess.isGameOver() || chess.turn() === playerColor) return;
    botBusyRef.current = true;
    setThinking(true);
    const ply = chess.history().length;

    try {
      if (ply < BOOK_MAX_PLY && bookAffinity(profile) > 0 && Math.random() < bookAffinity(profile)) {
        const suggestion = await lookupBookMove(chess.fen(), profile.level).catch(() => null);
        if (run !== runRef.current) return;
        if (suggestion && playUci(chess, suggestion)) {
          setBookNote('book');
          publish();
          setThinking(false);
          settle();
          return;
        }
      }

      const request = botEngineRequest(profile);
      const result = await engine.analyse({
        fen: chess.fen(),
        depth: request.depth,
        nodes: request.nodes,
        multipv: request.multipv,
        skillLevel: request.skillLevel,
        timeMs: request.timeMs,
      });
      if (run !== runRef.current) return;

      const candidates: BotCandidate[] = result.lines.length
        ? result.lines.map((line) => ({ uci: line.pv[0], scoreCp: line.scoreCp, mate: line.mate }))
        : result.bestMove ? [{ uci: result.bestMove, scoreCp: result.scoreCp, mate: result.mate }] : [];
      const chosen = selectBotMove(profile, candidates) ?? result.bestMove;
      if (!chosen || !playUci(chess, chosen)) {
        // An engine that answers with something illegal is a bug, not a loss.
        throw new Error('The bot could not find a legal move.');
      }
      setBookNote('engine');
      publish();
      setThinking(false);
      settle();
    } catch (error) {
      if (run !== runRef.current) return;
      setThinking(false);
      setBotError((error as Error).message || 'The bot stopped responding.');
    } finally {
      botBusyRef.current = false;
    }
  }, [engine, playerColor, profile, publish, settle]);

  /** Milliseconds since the bot was asked for a reply, for the visible "Thinking…" timer. */
  const [thinkingMs, setThinkingMs] = useState(0);
  useEffect(() => {
    if (!thinking) { setThinkingMs(0); return undefined; }
    const started = Date.now();
    setThinkingMs(0);
    const timer = window.setInterval(() => setThinkingMs(Date.now() - started), 250);
    return () => window.clearInterval(timer);
  }, [thinking]);

  /**
   * A reply that has not arrived in ten seconds is a failure with a Retry button,
   * not a board that looks stuck. The engine already has its own, much longer
   * timeout for a slow phone; this is the safety net for a handshake that never
   * started or a worker that died mid-search.
   */
  useEffect(() => {
    if (!thinking) return undefined;
    const timer = window.setTimeout(() => {
      if (finishedRef.current) return;
      // Invalidate the calculation still in flight: when (if) it ever answers,
      // its continuation must not play a stale move over the Retry the player
      // is about to tap.
      runRef.current += 1;
      botBusyRef.current = false;
      setThinking(false);
      setBotError('The bot has not replied. Tap Retry to ask again.');
    }, 10_000);
    return () => window.clearTimeout(timer);
  }, [thinking]);

  /**
   * A reply may be due and nobody asked for it: the timer that follows a move can
   * be cancelled by a remount or a takeback landing first. Half a second after
   * any position change, if it is the bot's turn and nothing is thinking, ask.
   */
  useEffect(() => {
    if (outcome || thinking || finishedRef.current) return undefined;
    if (chessRef.current.isGameOver() || chessRef.current.turn() === playerColor) return undefined;
    const timer = window.setTimeout(() => { void botMoveRef.current(); }, 500);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fen, outcome, thinking]);

  const [botError, setBotError] = useState<string | null>(null);
  const botMoveRef = useRef(botMove);
  botMoveRef.current = botMove;

  // The bot opens when the player has chosen Black.
  useEffect(() => {
    if (playerColor !== 'b' || moves.length || outcome) return;
    const run = runRef.current;
    const timer = window.setTimeout(() => { if (run === runRef.current) void botMoveRef.current(); }, 220);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playerColor, outcome]);

  const playPlayerMove = useCallback((from: string, to: string, promotion?: string) => {
    const chess = chessRef.current;
    if (outcome || chess.turn() !== playerColor) return;
    let move = null;
    try { move = chess.move({ from: from as Square, to: to as Square, promotion }); } catch { move = null; }
    if (!move) return;
    publish();
    if (settle()) return;
    const run = runRef.current;
    window.setTimeout(() => { if (run === runRef.current) void botMoveRef.current(); }, BOT_MIN_THINK_MS);
  }, [outcome, playerColor, publish, settle]);

  /** Crown games have no takeback; the caller hides the button in that case. */
  const takeback = useCallback(() => {
    if (crownGame) return;
    const chess = chessRef.current;
    if (!chess.history().length) return;
    runRef.current += 1;
    botBusyRef.current = false;
    setThinking(false);
    setBotError(null);
    finishedRef.current = false;
    setOutcome(null);
    for (let guard = 0; guard < 4 && chess.history().length && chess.turn() !== playerColor; guard += 1) chess.undo();
    if (chess.history().length) chess.undo();
    publish();
  }, [crownGame, playerColor, publish]);

  const resign = useCallback(() => {
    if (outcome) return;
    finishedRef.current = true;
    const result: BotOutcome = { result: 'loss', reason: 'You resigned this game.', resigned: true };
    setOutcome(result);
    setThinking(false);
    onFinishedRef.current(chessRef.current.history({ verbose: true }).map((move) => `${move.from}${move.to}${move.promotion ?? ''}`), result);
  }, [outcome]);

  return {
    fen, moves, turn, lastMove, thinking, thinkingMs, outcome, playerColor, gameId,
    bookNote, botError, elapsedMs,
    engineStatus: engine.status,
    engineDetail: engine.detail,
    retryEngine: engine.retry,
    retryBot: () => {
      // A fresh generation: any calculation still in flight is stale and its
      // continuation will stand down instead of playing over the new reply.
      runRef.current += 1;
      botBusyRef.current = false;
      setBotError(null);
      void botMoveRef.current();
    },
    playPlayerMove, takeback, resign,
    /** True when the player is the side to move and nothing is thinking. */
    canMove: !outcome && turn === playerColor && !thinking,
  };
}

/** `e2e4q` → a legal move on this board, or false. */
function playUci(chess: Chess, uci: string): boolean {
  const from = uci.slice(0, 2);
  const to = uci.slice(2, 4);
  const promotion = uci.length > 4 ? uci[4] : undefined;
  try {
    return Boolean(chess.move({ from: from as Square, to: to as Square, promotion }));
  } catch { return false; }
}

/**
 * The book is a suggestion, never a requirement: a slow or broken lookup must
 * leave the bot playing normally rather than frozen.
 */
export async function lookupBookMove(fen: string, level: number): Promise<string | null> {
  const response = await api<{ move: string | null }>(
    `/bots/book?fen=${encodeURIComponent(fen)}&level=${level}`,
  );
  return response.move ?? null;
}
