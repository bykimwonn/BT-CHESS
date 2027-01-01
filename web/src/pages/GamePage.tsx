import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Chess, type Square } from 'chess.js';
import { api, errorMessage, isNetworkError } from '../lib/api';
import { useAuth } from '../app/AuthProvider';
import { BerserkPanel } from '../components/BerserkPanel';
import { usePreferences } from '../app/ThemeProvider';
import { useToast } from '../app/ToastProvider';
import {
  capturedPieces, formatCents,
  type ActiveGameView, type ChallengeView, type GameResult, type Termination, type TimeControl,
} from '@shared/contracts';
import { useQuery } from '@tanstack/react-query';
import { ChessBoard } from '../features/chess/ChessBoard';
import { PlayerBar } from '../features/chess/PlayerBar';
import { MoveList } from '../features/chess/MoveList';
import { ChatPanel } from '../features/chess/ChatPanel';
import { useGame } from '../features/chess/useGame';
import { ConfirmDialog, Modal } from '../components/Modal';
import { PotBreakdown } from '../components/PotBreakdown';
import { haptic, playSound, setSoundsEnabled, soundsEnabled } from '../lib/sounds';
import { useFocusTelemetry } from '../features/fairplay/useFocusTelemetry';
import { ReportGame } from '../components/ReportGame';
import type { CompetitionQuote } from '../components/Competition';
import { Icon } from '../components/Icon';
import { ErrorState } from '../components/PageHeader';
import { SignalBars } from '../components/SignalBars';
import { BrandLogo } from '../components/BrandLogo';

interface MoveQuality {
  ply: number; san: string; uci: string; bestMove: string | null;
  bestScoreCp: number | null; playedScoreCp: number | null; lossCp: number | null;
  quality: string; depth: number; engine: string | null;
}
interface GameAnalysis {
  gameId: string; engine: string | null; moves: MoveQuality[];
  summary: { white: { averageLossCp: number | null; blunders: number; inaccuracies: number }; black: { averageLossCp: number | null; blunders: number; inaccuracies: number } };
  note: string;
}

type Outcome = 'win' | 'loss' | 'draw' | 'neutral';

const DRAW_LABELS: Partial<Record<Termination, string>> = {
  stalemate: 'Draw by stalemate',
  'insufficient-material': 'Draw · insufficient material',
  'threefold-repetition': 'Draw by repetition',
  'fifty-move-rule': 'Draw by fifty-move rule',
  'agreed-draw': 'Draw by agreement',
  abandonment: 'Draw · game abandoned',
};

/** The result as the person reading it experiences it. */
function outcomeOf(result: GameResult | null, viewerColor: 'white' | 'black' | null): Outcome {
  if (!result || result === 'void') return 'neutral';
  if (result === 'draw') return 'draw';
  if (!viewerColor) return 'neutral';
  return result === viewerColor ? 'win' : 'loss';
}

/**
 * One line that says what happened, in the player's words. Spectators get the
 * board's words ("White wins by resignation") because there is no "you".
 */
function outcomeHeadline(result: GameResult | null, termination: Termination | null, viewerColor: 'white' | 'black' | null): string {
  if (result === 'draw') return (termination && DRAW_LABELS[termination]) ?? 'Draw';
  if (result === 'void') return 'Game void';
  if (!result) return 'Game over';
  if (!viewerColor) {
    const winner = result === 'white' ? 'White' : 'Black';
    switch (termination) {
      case 'checkmate': return `Checkmate · ${winner} wins`;
      case 'resignation': return `${winner} wins by resignation`;
      case 'timeout': return `${winner} wins on time`;
      case 'abandonment': return `${winner} wins · opponent abandoned`;
      case 'administrator': return `${winner} wins by decision`;
      default: return `${winner} wins`;
    }
  }
  const won = result === viewerColor;
  switch (termination) {
    case 'checkmate': return won ? 'Checkmate · You won!' : 'Checkmate · You lost';
    case 'resignation': return won ? 'Opponent resigned' : 'You resigned';
    case 'timeout': return won ? 'You won on time' : 'You ran out of time';
    case 'abandonment': return won ? 'Opponent abandoned' : 'You abandoned the game';
    case 'administrator': return won ? 'Win by decision' : 'Loss by decision';
    default: return won ? 'You won!' : 'You lost';
  }
}

/**
 * Live-game menu: every other unfinished board, one tap away.
 *
 * `/game/:id` is deliberately outside the lobby layout, so the lobby strip has
 * no home here. This popover is the same list, opened from the board; switching
 * is an ordinary navigation, never a reload.
 */
export function ActiveGamesMenu({ currentGameId }: { currentGameId: string }) {
  const [open, setOpen] = useState(false);
  const { data } = useQuery({
    queryKey: ['active-games'],
    queryFn: () => api<{ items: ActiveGameView[] }>('/games/active'),
    staleTime: 2_000,
    refetchInterval: 4_000,
    refetchOnWindowFocus: false,
  });
  const items = data?.items ?? [];
  if (items.length < 2) return null;
  return (
    <div className="notification-menu">
      <button className="btn btn-sm btn-ghost" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <Icon name="board" size={15} /> Games ({items.length})
      </button>
      {open && (
        <div className="notification-popover" role="menu" aria-label="Your active games">
          {items.map((game) => (
            <Link key={game.gameId} className="nav-link" to={`/game/${game.gameId}`} role="menuitem" onClick={() => setOpen(false)}>
              <Icon name="board" size={15} />
              <span style={{ flex: 1 }}>
                {game.opponent.username} · {game.label}
                <span className="tiny muted">{game.gameId === currentGameId ? ' (this game)' : game.yourTurn ? ' · your turn' : ''}</span>
              </span>
              {game.gameId !== currentGameId && <Icon name="arrowRight" size={14} />}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

function PostGameAnalysis({ gameId }: { gameId: string }) {
  const [analysis, setAnalysis] = useState<GameAnalysis | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setBusy(true); setError(null);
    try { setAnalysis(await api<GameAnalysis>(`/games/${gameId}/analysis?depth=12&maxMoves=40`)); }
    catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };
  return (
    <section className="card" aria-labelledby="post-game-title">
      <div className="card-header"><div><h2 className="card-title" id="post-game-title">Game review</h2><p className="card-subtitle">Server Stockfish, computed from the saved moves.</p></div>
        <button className="btn btn-sm btn-primary" onClick={() => void run()} disabled={busy}>{busy ? <span className="loading" /> : <Icon name="analysis" size={15} />} {analysis ? 'Re-run' : 'Review game'}</button></div>
      {error && <div className="alert alert-danger">{error}</div>}
      {analysis && <>
        <div className="grid-3" style={{ marginBottom: '.75rem' }}>
          <div className="stat"><div className="stat-label">White avg. loss</div><div className="stat-value" style={{ fontSize: '1.2rem' }}>{analysis.summary.white.averageLossCp === null ? '—' : `${analysis.summary.white.averageLossCp} cp`}</div></div>
          <div className="stat"><div className="stat-label">Black avg. loss</div><div className="stat-value" style={{ fontSize: '1.2rem' }}>{analysis.summary.black.averageLossCp === null ? '—' : `${analysis.summary.black.averageLossCp} cp`}</div></div>
          <div className="stat"><div className="stat-label">Engine</div><div className="stat-value mono" style={{ fontSize: '.9rem' }}>{analysis.engine ?? 'Unavailable'}</div></div>
        </div>
        <div className="table-wrap"><table className="table">
          <thead><tr><th>Ply</th><th>Played</th><th>Best</th><th>Loss</th><th>Quality</th><th>Depth</th></tr></thead>
          <tbody>{analysis.moves.map((move) => <tr key={move.ply}>
            <td>{move.ply}</td><td className="mono">{move.san}</td><td className="mono">{move.bestMove ?? '—'}</td>
            <td>{move.lossCp === null ? '—' : `${move.lossCp} cp`}</td><td>{move.quality}</td><td>{move.depth || '—'}</td>
          </tr>)}</tbody>
        </table></div>
        <p className="tiny muted" style={{ marginBottom: 0 }}>{analysis.note}</p>
      </>}
    </section>
  );
}

/** `BLITZ · 3+2`: the one line a phone needs above the board. */
export function controlHeadline(timeControl: TimeControl | null | undefined): string {
  if (!timeControl) return '';
  const minutes = Math.round(timeControl.baseMs / 60_000);
  const increment = Math.round(timeControl.incrementMs / 1000);
  const category = timeControl.category.charAt(0).toUpperCase() + timeControl.category.slice(1);
  return `${category.toUpperCase()} · ${minutes}+${increment}`;
}

/**
 * Is a draw claimable *right now*? The server is the authority; this only decides
 * whether the button is worth showing, so the "Claim draw" item never sits in the
 * menu as a dead option in a position nobody can claim.
 */
export function drawClaimable(snapshot: { initialFen: string; moves: Array<{ uci: string }>; fen: string } | null): boolean {
  if (!snapshot) return false;
  try {
    const chess = new Chess();
    if (snapshot.initialFen && snapshot.initialFen.includes('/')) chess.load(snapshot.initialFen);
    for (const move of snapshot.moves) {
      chess.move({ from: move.uci.slice(0, 2), to: move.uci.slice(2, 4), promotion: move.uci[4] });
    }
    const board = chess as unknown as {
      isThreefoldRepetition?: () => boolean;
      isDrawByFiftyMoves?: () => boolean;
      isInsufficientMaterial?: () => boolean;
    };
    return Boolean(board.isThreefoldRepetition?.() || board.isDrawByFiftyMoves?.() || board.isInsufficientMaterial?.());
  } catch { return false; }
}

/** The SAN of the last confirmed move, or '' before there is one. */
function lastMoveSan(snapshot: { moves: Array<{ san: string }> } | null): string {
  return snapshot?.moves[snapshot.moves.length - 1]?.san ?? '';
}

/** Narrowing helper so the low-time effect reads as a condition, not a cast. */
function s0(value: number | null | undefined): number | null {
  return typeof value === 'number' ? value : null;
}

/** A phone gets the compact chrome; a desktop keeps the roomy board column. */
function useCoarsePointer(): boolean {
  const [coarse, setCoarse] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches === true);
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return undefined;
    const query = window.matchMedia('(pointer: coarse)');
    const update = () => setCoarse(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return coarse;
}

export function GamePage() {
  const { id = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const { user } = useAuth();
  const prefs = usePreferences();
  const toast = useToast();
  const navigate = useNavigate();
  const game = useGame(id);
  const [initialPlyApplied, setInitialPlyApplied] = useState(false);
  const [confirm, setConfirm] = useState<'resign' | 'claim' | 'abort' | null>(null);
  const [rematchOpen, setRematchOpen] = useState(false);
  const [rematchQuote, setRematchQuote] = useState<CompetitionQuote | null>(null);
  const [rematchAccepted, setRematchAccepted] = useState(false);
  const [rematchBusy, setRematchBusy] = useState(false);
  // Optimistic board: the move is drawn locally the moment it is dropped, then
  // confirmed (or reverted) by the server's snapshot.
  const [optimistic, setOptimistic] = useState<{ fen: string; lastMove: { from: string; to: string } } | null>(null);
  const [soundOn, setSoundOn] = useState(() => soundsEnabled());
  const [flipped, setFlipped] = useState(false);
  /** The one sheet the bottom toolbar opens; null when it is closed. */
  const [sheet, setSheet] = useState<'more' | 'data' | null>(null);
  const [keyboardMode, setKeyboardMode] = useState(false);
  const movesRef = useRef<HTMLDivElement | null>(null);
  const chatRef = useRef<HTMLDivElement | null>(null);
  const coarsePointer = useCoarsePointer();
  const previousPly = useRef(0);
  /** Last clock second we ticked, so the low-time cue is one tick per second. */
  const lastTickSecond = useRef<number | null>(null);
  // Focus telemetry runs only for a player in a live game: a spectator's tab has
  // nothing to do with the result, and a finished game has nothing left to watch.
  const liveGame = !!game.snapshot && game.snapshot.status === 'active' && !game.isSpectator;
  const stakedGame = (game.snapshot?.competition?.stakeCents ?? 0) > 0;
  const focusTelemetry = useFocusTelemetry({
    gameId: id, active: liveGame, staked: stakedGame, ownTurn: !!game.isMyTurn,
    // The server is authoritative for the move count; this is only a stamp.
    ply: game.snapshot?.moves.length ?? 0,
  });

  // Ping presence immediately on arrival: useGame then keeps the 5s heartbeat
  // running, but the opponent's board must not read "offline" for the first
  // poll after a match is accepted or found in the queue.
  useEffect(() => {
    if (!user || !id) return;
    void api(`/games/${id}/presence`, { method: 'POST', body: {} }).catch(() => undefined);
  }, [id, user?.id]);

  useEffect(() => {
    if (!game.snapshot || initialPlyApplied) return;
    const ply = params.get('ply');
    if (ply !== null) game.setReplayPly(Math.max(0, Math.min(Number(ply) || 0, game.snapshot.moves.length)));
    setInitialPlyApplied(true);
  }, [game.snapshot, initialPlyApplied, params]); // eslint-disable-line react-hooks/exhaustive-deps

  const setReplayPly = useCallback((ply: number | null) => {
    game.setReplayPly(ply);
    const next = new URLSearchParams(params);
    if (ply === null) next.delete('ply'); else next.set('ply', String(ply));
    setParams(next, { replace: true });
  }, [game.setReplayPly, params, setParams]);

  const onMove = useCallback(async (from: string, to: string, promotion?: string) => {
    const current = game.snapshot?.fen;
    if (current) {
      try {
        const chess = new Chess(current);
        const move = chess.move({ from: from as Square, to: to as Square, promotion });
        if (!move) return;
        // Legal locally, so draw it immediately; the server still has the say.
        setOptimistic({ fen: chess.fen(), lastMove: { from, to } });
      } catch { /* fall through to the server for the confirmed answer */ }
    }
    try {
      await game.submitMove(from, to, promotion);
      setOptimistic(null);
    } catch {
      // Rollback: the server rejected the move. The board snaps back.
      setOptimistic(null);
    }
  }, [game.snapshot?.fen, game.submitMove, toast]);

  // Move sounds follow the confirmed move list, not the optimistic frame, so
  // a rejected move never makes a sound. Check outranks capture, capture outranks
  // the castling double thock, and everything else is the plain wooden move.
  useEffect(() => {
    const moves = game.snapshot?.moves ?? [];
    if (moves.length > previousPly.current && previousPly.current > 0) {
      const last = moves[moves.length - 1];
      const san = last?.san ?? '';
      if (san.includes('=')) playSound('promotion');
      else if (game.snapshot?.inCheck) playSound('check');
      else if (san.includes('x')) playSound('capture');
      else if (san.startsWith('O-O')) playSound('castle');
      else playSound('move');
      if (san.includes('x') || game.snapshot?.inCheck) haptic(12);
    }
    previousPly.current = moves.length;
  }, [game.snapshot?.moves, game.snapshot?.inCheck]);

  // The end-of-game tone is for the player, in the player's terms: a win rises, a
  // loss falls softly, a draw is neutral. Opening an already-finished game from
  // history stays silent — only the transition out of a live game makes a sound.
  const previousStatus = useRef<string | null>(null);
  useEffect(() => {
    if (!game.snapshot) return;
    const wasActive = previousStatus.current === 'active';
    const status = game.snapshot.status;
    previousStatus.current = status;
    if (!wasActive || status === 'active') return;
    const result = game.snapshot.result;
    const outcome = !result || result === 'draw' || result === 'void' || !game.viewerColor
      ? 'draw'
      : result === game.viewerColor ? 'win' : 'loss';
    playSound('gameover', outcome);
    if (outcome === 'win') haptic([12, 40, 18]);
  }, [game.snapshot?.status, game.snapshot?.result, game.viewerColor]); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * Ten seconds is where a clock stops being a number and starts being a warning.
   * One quiet tick per second on the clock that is *running*, and only for the
   * player whose clock it is: a spectator hears nothing.
   */
  const myClockMs = game.viewerColor === 'white' ? game.clocks.white
    : game.viewerColor === 'black' ? game.clocks.black : null;
  useEffect(() => {
    if (s0(myClockMs) === null || game.snapshot?.status !== 'active' || !game.isMyTurn) {
      lastTickSecond.current = null;
      return;
    }
    const seconds = Math.ceil((myClockMs as number) / 1000);
    if (seconds > 10 || seconds <= 0) { lastTickSecond.current = null; return; }
    if (lastTickSecond.current === seconds) return;
    lastTickSecond.current = seconds;
    playSound('lowTime');
  }, [myClockMs, game.snapshot?.status, game.isMyTurn]);

  const lastMoveFromServer = useMemo(() => {
    if (!game.snapshot) return null;
    const ply = game.replayPly;
    if (ply === null) return game.snapshot.lastMove;
    if (ply === 0) return null;
    const move = game.snapshot.moves[ply - 1];
    return move ? { from: move.uci.slice(0, 2), to: move.uci.slice(2, 4) } : null;
  }, [game.snapshot, game.replayPly]);

  const openRematch = async () => {
    const terms = game.snapshot?.competition?.stakeCents ?? 0;
    setRematchAccepted(false);
    setRematchQuote(null);
    setRematchOpen(true);
    if (terms <= 0) return;
    setRematchBusy(true);
    try {
      setRematchQuote(await api<CompetitionQuote>('/competitions/quote', {
        method: 'POST',
        body: {
          context: 'challenge', kind: 'direct',
          opponentUsername: (game.viewerColor === 'white' ? game.snapshot?.black : game.snapshot?.white)?.username,
          timeControl: game.snapshot?.timeControl, stakeCents: terms, ratingRange: 300,
        },
      }));
    } catch (error) {
      toast.error('Could not price the rematch', errorMessage(error));
    } finally { setRematchBusy(false); }
  };

  const sendRematch = async () => {
    if (!game.snapshot) return;
    const opponent = game.viewerColor === 'white' ? game.snapshot.black : game.snapshot.white;
    const stakeCents = game.snapshot.competition?.stakeCents ?? 0;
    if (stakeCents > 0) {
      if (!rematchQuote?.allowed) { toast.error('Stakes are closed', rematchQuote?.blockers[0] ?? 'The server has not enabled money play.'); return; }
      if (!rematchAccepted || !rematchQuote.termsHash) { toast.error('Accept the terms', 'Accept the match terms again for a new staked game.'); return; }
    }
    setRematchBusy(true);
    try {
      const result = await api<{ challenge: ChallengeView; inviteUrl: string | null }>('/challenges', {
        method: 'POST',
        body: {
          kind: 'direct', opponentUsername: opponent.username, timeControl: game.snapshot.timeControl,
          stakeCents, ratingRange: 300,
          ...(stakeCents > 0 ? { acceptedTermsHash: rematchQuote?.termsHash } : {}),
        },
      });
      setRematchOpen(false);
      toast.success('Rematch offered', 'Your opponent can accept the new contract from their lobby.');
      navigate(`/challenge/${result.challenge.id}`);
    } catch (error) {
      toast.error('Could not offer a rematch', errorMessage(error));
    } finally { setRematchBusy(false); }
  };

  const lastMove = optimistic?.lastMove ?? lastMoveFromServer;

  if (game.loading) return <div className="container section"><span className="loading" /> Loading game…</div>;
  if (!game.snapshot) return <div className="container section"><ErrorState message={game.error ?? 'Game not found'} retry={() => void game.refresh()} /><Link className="btn btn-sm" to="/play">Back to lobby</Link></div>;

  const s = game.snapshot;
  const replaying = game.replayPly !== null;
  const canMove = !game.isSpectator && game.isMyTurn && !replaying && s.status === 'active' && !game.pendingMove;
  /**
   * Premoves are offered exactly where Lichess offers them: you are a player in a
   * running game, the board is not in replay, and it is the opponent's turn.
   * Making a move of your own always wins over a queued premove.
   */
  const canPremove = prefs.premoves && !game.isSpectator && !!game.viewerColor && !game.isMyTurn && !replaying &&
    s.status === 'active' && !game.premove;
  const boardFen = optimistic?.fen ?? game.replayFen ?? s.fen;
  const captures = capturedPieces(boardFen);
  const bottomColor = game.orientation;
  const topColor = bottomColor === 'white' ? 'black' : 'white';
  const seat = (color: 'white' | 'black') => (color === 'white' ? s.white : s.black);
  const resultLabel = s.result === 'draw' ? 'Draw'
    : s.result === 'white' ? 'White wins'
      : s.result === 'black' ? 'Black wins'
        : s.result === 'void' ? 'Game void' : null;
  const outcome = outcomeOf(s.result, game.viewerColor);
  const headline = outcomeHeadline(s.result, s.termination, game.viewerColor);
  const ratingDelta = s.rated && game.viewerColor ? s.ratingDelta ?? null : null;
  const myRating = game.viewerColor ? seat(game.viewerColor).rating : null;
  /** Free games rematch in one tap; only a stake needs the terms confirmation. */
  const freeRematch = (s.competition?.stakeCents ?? 0) <= 0;
  const drawOfferedToMe = s.drawOfferBy !== null && s.drawOfferBy !== user?.id;
  const claimable = s.status === 'active' && !game.isSpectator && drawClaimable(s);
  const isLive = s.status === 'active';
  const controlLabel = controlHeadline(s.timeControl);
  /** The view the player asked for, unless they have not asked. */
  const boardOrientation = flipped ? (game.orientation === 'white' ? 'black' : 'white') : game.orientation;

  const scrollTo = (target: HTMLDivElement | null) => {
    target?.scrollIntoView({ behavior: prefs.reducedMotion ? 'auto' : 'smooth', block: 'center' });
    target?.querySelector<HTMLElement>('button, a, input, textarea')?.focus?.();
  };

  return (
    <div className="container play-screen"
      onCopy={stakedGame && s.status === 'active' ? focusTelemetry.noteCopy : undefined}
      onContextMenu={stakedGame && s.status === 'active' ? focusTelemetry.noteContextMenu : undefined}>
      <h1 className="sr-only">
        {s.white.username} vs {s.black.username}{s.status === 'active' ? '' : ` — ${resultLabel ?? s.status}`}
      </h1>

      {/* Nothing here reports a network blip any more: the header's signal bars
          say it, the board never moves, and the poll loop retries by itself. The
          only banner left is a fact about the game, not about the connection. */}
      {s.status === 'disputed' && <div className="alert alert-warning" style={{ marginBottom: '1rem' }}>Under review by an administrator.</div>}

      {/* The live-game chrome: brand, what this game is, the control, and the
          signal bars. It replaces a page header that pushed the board down. */}
      <div className="game-topbar" data-live={isLive ? 'true' : 'false'}>
        <BrandLogo size="sm" to="/play" className="game-topbar-brand" />
        <div className="game-topbar-copy">
          <strong className="game-topbar-title">{isLive ? 'Live game' : 'Game over'}</strong>
          <span className="game-topbar-control mono">
            {controlLabel}
            {s.competition && s.competition.stakeCents > 0
              ? ` · ${s.mode === 'real' ? 'Pot' : 'Demo pot'} ${formatCents(s.competition.potCents)}`
              : ' · Free game'}
          </span>
        </div>
        <SignalBars compact />
        <button className="btn btn-icon btn-ghost game-topbar-menu" aria-label="Game menu" aria-expanded={sheet === 'more'}
          onClick={() => setSheet('more')}>
          <Icon name="dots" size={20} />
        </button>
      </div>

      <div className="play-grid">
        <div className="play-board-column">
          <div className="game-seat game-seat-top">
            <PlayerBar seat={seat(topColor)} color={topColor} clockMs={topColor === 'white' ? game.clocks.white : game.clocks.black}
              active={s.fen.split(' ')[1] === (topColor === 'white' ? 'w' : 'b')} status={s.status}
              isViewer={game.viewerColor === topColor} captured={captures[bottomColor]} />
          </div>

          {drawOfferedToMe && (
            <div className="draw-offer" role="alert">
              <span>Draw offered</span>
              <button className="btn btn-sm btn-teal" onClick={() => void game.answerDraw(true)}>Accept</button>
              <button className="btn btn-sm" onClick={() => void game.answerDraw(false)}>Decline</button>
            </div>
          )}

          <ChessBoard fen={boardFen} orientation={boardOrientation} legalMoves={s.legalMoves} lastMove={lastMove}
            onMove={canMove ? onMove : undefined}
            disabled={game.isSpectator || replaying || s.status !== 'active' || game.pendingMove}
            premoveColor={canPremove || game.premove ? game.viewerColor ?? undefined : undefined}
            onPremove={canPremove ? game.queuePremove : undefined}
            premove={game.premove}
            onCancelPremove={game.clearPremove}
            lastMoveCaptured={lastMoveSan(s).includes('x')}
            keyboardMode={keyboardMode}
            onKeyboardModeChange={setKeyboardMode}
            showCaption={false} showControls={false} />

          {game.premove && (
            <div className="premove-bar" role="status">
              <span><Icon name="play" size={14} /> Premove queued: <strong className="mono">{game.premove.from}–{game.premove.to}</strong></span>
              <button className="btn btn-ghost btn-sm" onClick={game.clearPremove}>Cancel</button>
            </div>
          )}
          {!game.premove && game.premoveNotice && (
            <div className="premove-bar subtle" role="status">
              <span>{game.premoveNotice}</span>
              <button className="btn btn-ghost btn-sm" onClick={game.clearPremoveNotice}>Dismiss</button>
            </div>
          )}

          <div className="game-seat game-seat-bottom">
            <PlayerBar seat={seat(bottomColor)} color={bottomColor} clockMs={bottomColor === 'white' ? game.clocks.white : game.clocks.black}
              active={s.fen.split(' ')[1] === (bottomColor === 'white' ? 'w' : 'b')} status={s.status}
              isViewer={game.viewerColor === bottomColor} captured={captures[topColor]} />
          </div>

          {/* One toolbar, four jobs. Everything else is one tap deeper, so the
              board keeps every pixel it can on a 390px screen. */}
          <nav className="game-toolbar" aria-label="Game controls">
            <button type="button" className="game-tool" onClick={() => setSheet('more')} aria-expanded={sheet === 'more'}>
              <Icon name="dots" size={20} /><span>More</span>
            </button>
            <button type="button" className="game-tool" data-active={drawOfferedToMe ? 'true' : undefined}
              disabled={s.status !== 'active' || game.isSpectator || (!!s.drawOfferBy && !drawOfferedToMe)}
              onClick={() => void (drawOfferedToMe
                ? game.answerDraw(true)
                : claimable ? setConfirm('claim') : game.offerDraw())}>
              <Icon name="flag" size={20} /><span>{drawOfferedToMe ? 'Accept draw' : claimable ? 'Claim draw' : 'Draw'}</span>
            </button>
            <button type="button" className="game-tool" onClick={() => scrollTo(movesRef.current)}>
              <Icon name="list" size={20} /><span>Moves</span>
            </button>
            <button type="button" className="game-tool" onClick={() => scrollTo(chatRef.current)}>
              <Icon name="chat" size={20} /><span>Chat</span>
            </button>
          </nav>

          <BerserkPanel gameId={id} userId={user?.id ?? null} live={s.status === 'active' && !game.isSpectator}
            movesPlayed={s.moves.length} />
        </div>

        <div className="play-side">
          <div className="play-top play-status-row">
            {/* Switching between the games you have in progress (up to eight) is
                a game-screen affordance, so it stays in the game's own column. */}
            <ActiveGamesMenu currentGameId={s.id} />
            {s.competition && s.competition.stakeCents > 0 && (
              <span className="stake-badge" title={`${s.mode === 'real' ? 'Real money' : 'Test credits'} · fee ${(s.competition.feeBps / 100).toFixed(1)}%`}>
                <Icon name="trophy" size={14} />
                winner {formatCents(s.competition.payoutCents)}
              </span>
            )}
            {s.mode === 'test' && s.competition && <span className="pill pill-accent">Test credits</span>}
            {game.isSpectator && <span className="pill pill-accent">Spectating</span>}
            {replaying && <span className="pill pill-accent">Replay · ply {game.replayPly}</span>}
          </div>
          {s.status !== 'active' && resultLabel && (
            <section className={`card result-card result-${outcome}`} aria-live="polite" data-testid="result-card" data-outcome={outcome}>
              <div className="result-hero">
                <span className="result-accent" aria-hidden="true" />
                <div className="result-hero-copy">
                  <h2 className="card-title result-headline">{headline}</h2>
                  <p className="tiny muted result-meta">
                    {s.rated ? 'Rated' : 'Casual'} · {s.timeControl.category} · {s.moves.length} {s.moves.length === 1 ? 'move' : 'moves'}
                  </p>
                </div>
                {ratingDelta !== null && myRating !== null && (
                  <div className="result-rating" aria-label={`Rating ${myRating}, change ${ratingDelta >= 0 ? 'up' : 'down'} ${Math.abs(ratingDelta)}`}>
                    <span className="result-rating-value">{myRating}</span>
                    <span className={`result-delta ${ratingDelta >= 0 ? 'is-up' : 'is-down'}`} data-testid="rating-delta">
                      {ratingDelta >= 0 ? '+' : '−'}{Math.abs(ratingDelta)}
                    </span>
                  </div>
                )}
              </div>
              {s.competition && s.competition.stakeCents > 0 && (
                <div className="settlement-grid">
                  <div><span>Pot</span><strong>{formatCents(s.competition.potCents)}</strong></div>
                  <div><span>Platform fee ({(s.competition.feeBps / 100).toFixed(1)}%)</span><strong>−{formatCents(s.competition.feeCents)}</strong></div>
                  <div><span>Winner payout</span><strong>{formatCents(s.competition.payoutCents)}</strong></div>
                  <div><span>Settlement</span><strong>{s.mode === 'real' ? 'Recorded by the server' : 'Demo credits'}</strong></div>
                </div>
              )}
              <div className="result-actions">
                <button className="btn btn-primary" onClick={() => void (freeRematch ? sendRematch() : openRematch())} disabled={rematchBusy}>
                  {rematchBusy ? <span className="loading" /> : <Icon name="refresh" size={15} />} Rematch
                </button>
                <Link className="btn" to={`/analysis?gameId=${encodeURIComponent(s.id)}&autoRate=1`}>
                  <Icon name="analysis" size={15} /> Review &amp; retry mistakes
                </Link>
                <Link className="btn btn-ghost" to="/play"><Icon name="board" size={15} /> New game</Link>
              </div>
              {game.viewerColor && (
                <div className="result-report"><ReportGame gameId={id} /></div>
              )}
              <p className="tiny muted result-note">
                {s.competition && s.competition.stakeCents > 0
                  ? 'The server settled this match; nothing else is reserved.'
                  : 'Free game — no funds moved.'}
              </p>
            </section>
          )}
          <div ref={movesRef} className="game-anchor" id="game-moves">
            <MoveList game={s} replayPly={game.replayPly} setReplayPly={setReplayPly} displayFen={boardFen}
              lockNotation={stakedGame && s.status === 'active'} />
          </div>
          <div ref={chatRef} className="game-anchor" id="game-chat">
            <ChatPanel chat={game.chat} connected={game.connected} isSpectator={game.isSpectator} onChat={game.sendChat} />
          </div>
        </div>
      </div>

      {s.status !== 'active' && <div style={{ marginTop: '1rem' }}><PostGameAnalysis gameId={id} /></div>}

      {/* The one sheet behind "More". Speaker for sound, never a bell. */}
      <Modal open={sheet === 'more'} onClose={() => setSheet(null)} title="Game menu" footer={
        <button className="btn" onClick={() => setSheet(null)}>Close</button>
      }>
        <div className="game-menu" role="group" aria-label="Game menu items">
          <button type="button" className="game-menu-item" onClick={() => setFlipped((value) => !value)}>
            <Icon name="refresh" size={18} />
            <span><strong>Flip board</strong><span className="tiny muted">Show it from Black&rsquo;s side</span></span>
          </button>
          <button type="button" className="game-menu-item" aria-pressed={soundOn}
            onClick={() => { const next = !soundOn; setSoundsEnabled(next); setSoundOn(next); }}>
            <Icon name={soundOn ? 'speaker' : 'speakerOff'} size={18} />
            <span><strong>{soundOn ? 'Sound on' : 'Sound off'}</strong><span className="tiny muted">Moves, captures, checks, the last ten seconds</span></span>
          </button>
          {/* Typing squares is a desktop affordance; a phone gets no control for it
              here (Settings → Board & Play still offers it for accessibility). */}
          {!coarsePointer && (
            <button type="button" className="game-menu-item" aria-pressed={keyboardMode} onClick={() => setKeyboardMode((value) => !value)}>
              <Icon name="board" size={18} />
              <span><strong>Keyboard mode</strong><span className="tiny muted">Type moves as e2 → e4</span></span>
            </button>
          )}
          <button type="button" className="game-menu-item" onClick={() => setSheet('data')}>
            <Icon name="copy" size={18} />
            <span><strong>Game data</strong><span className="tiny muted">PGN and FEN</span></span>
          </button>
          {s.status === 'active' && !game.isSpectator && (
            s.moves.length < 2 ? (
              <button type="button" className="game-menu-item game-menu-danger" onClick={() => { setSheet(null); setConfirm('abort'); }}>
                <Icon name="close" size={18} />
                <span><strong>Abort game</strong><span className="tiny muted">Before real play: no rating, stakes returned</span></span>
              </button>
            ) : (
              <button type="button" className="game-menu-item game-menu-danger" onClick={() => { setSheet(null); setConfirm('resign'); }}>
                <Icon name="flag" size={18} />
                <span><strong>Resign</strong><span className="tiny muted">The opponent wins and the game is rated</span></span>
              </button>
            )
          )}
        </div>
      </Modal>

      <Modal open={sheet === 'data'} onClose={() => setSheet(null)} title="Game data" footer={
        <button className="btn" onClick={() => setSheet(null)}>Close</button>
      }>
        <div className="stack" style={{ gap: '.6rem' }}>
          <label className="field"><span className="field-label">PGN</span>
            <textarea className="textarea pgn-box mono small" readOnly aria-label="Portable Game Notation" value={s.pgn || '(no moves yet)'} />
          </label>
          <label className="field"><span className="field-label">FEN</span>
            <input className="input mono small" readOnly aria-label="Forsyth–Edwards Notation" value={boardFen} />
          </label>
        </div>
      </Modal>

      <Modal open={rematchOpen} onClose={() => setRematchOpen(false)} title="Rematch" footer={<>
        <button className="btn" onClick={() => setRematchOpen(false)}>Cancel</button>
        <button className="btn btn-primary" onClick={() => void sendRematch()} disabled={rematchBusy || (!!s.competition && s.competition.stakeCents > 0 && (!rematchQuote?.allowed || !rematchAccepted))}>
          {rematchBusy ? <span className="loading" /> : (s.competition && s.competition.stakeCents > 0 ? 'Offer staked rematch' : 'Offer rematch')}
        </button>
      </>}>
        <div className="stack">
          <p className="small soft" style={{ margin: 0 }}>
            Same opponent, same time control
            {s.competition && s.competition.stakeCents > 0 ? `, same ${formatCents(s.competition.stakeCents)} stake.` : ', no stake.'}
          </p>
          {s.competition && s.competition.stakeCents > 0 && (
            <>
              {rematchBusy && !rematchQuote && <span className="loading" />}
              <PotBreakdown stakeCents={s.competition.stakeCents} feeBps={rematchQuote?.feeBps ?? s.competition.feeBps}
                mode={rematchQuote?.mode ?? s.mode} terms={rematchQuote?.terms ?? s.competition} />
              {rematchQuote && !rematchQuote.allowed && (
                <div className="alert alert-warning">{rematchQuote.blockers.slice(0, 3).join(' ')}</div>
              )}
              {rematchQuote?.allowed && (
                <label className="check-row">
                  <input type="checkbox" checked={rematchAccepted} onChange={(event) => setRematchAccepted(event.target.checked)} />
                  <span className="tiny">Accept match terms &amp; stake</span>
                </label>
              )}
            </>
          )}
          <p className="tiny muted" style={{ margin: 0 }}>
            Nothing is reserved until your opponent accepts the new contract.
          </p>
        </div>
      </Modal>

      <ConfirmDialog open={confirm === 'abort'} onClose={() => setConfirm(null)} onConfirm={async () => {
        try { await game.abort(); toast.success('Game aborted', 'No rating changed and any stake went back to both players.'); }
        catch (error) { toast.error('Could not abort', errorMessage(error)); }
        setConfirm(null);
      }}
        title="Abort this game?" message="Use this before real play starts. Nothing is rated and both stakes are returned in full; the game is recorded as void." confirmLabel="Abort game" danger />
      <ConfirmDialog open={confirm === 'resign'} onClose={() => setConfirm(null)} onConfirm={async () => {
        try { await game.resign(); } catch (error) { toast.error('Could not resign', errorMessage(error)); }
        setConfirm(null);
      }}
        title="Resign this game?" message="The result is final and the opponent wins." confirmLabel="Resign" danger />
      <ConfirmDialog open={confirm === 'claim'} onClose={() => setConfirm(null)} onConfirm={async () => {
        try { await game.claimDraw(); await game.refresh().catch(() => undefined); }
        catch (error) { toast.error('Could not claim a draw', errorMessage(error)); }
        setConfirm(null);
      }}
        title="Claim a draw?" message="We check the position is a genuine threefold repetition or a fifty-move draw before ending the game." confirmLabel="Claim draw" />
    </div>
  );
}
