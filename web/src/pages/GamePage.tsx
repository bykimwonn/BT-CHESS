import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Chess, type Square } from 'chess.js';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../app/AuthProvider';
import { usePreferences } from '../app/ThemeProvider';
import { useToast } from '../app/ToastProvider';
import { capturedPieces, formatCents, type ChallengeView, type TimeControl } from '@shared/contracts';
import { ChessBoard } from '../features/chess/ChessBoard';
import { PlayerBar } from '../features/chess/PlayerBar';
import { MoveList } from '../features/chess/MoveList';
import { ChatPanel } from '../features/chess/ChatPanel';
import { useGame } from '../features/chess/useGame';
import { ConfirmDialog, Modal } from '../components/Modal';
import { PotBreakdown } from '../components/PotBreakdown';
import { playSound, setSoundsEnabled, soundsEnabled } from '../lib/sounds';
import type { CompetitionQuote } from '../components/Competition';
import { Icon } from '../components/Icon';
import { ErrorState } from '../components/PageHeader';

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
  const previousPly = useRef(0);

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
      // Rollback: the server rejected the move. The board snaps back and the
      // existing error line explains why — a toast on top of it was noise.
      setOptimistic(null);
    }
  }, [game.snapshot?.fen, game.submitMove, toast]);

  // Move sounds follow the confirmed move list, not the optimistic frame, so
  // a rejected move never makes a sound.
  useEffect(() => {
    const moves = game.snapshot?.moves ?? [];
    if (moves.length > previousPly.current && previousPly.current > 0) {
      const last = moves[moves.length - 1];
      playSound(game.snapshot?.inCheck ? 'check' : last?.san.includes('x') ? 'capture' : 'move');
    }
    previousPly.current = moves.length;
  }, [game.snapshot?.moves, game.snapshot?.inCheck]);

  useEffect(() => {
    if (!game.snapshot) return;
    if (game.snapshot.status !== 'active') playSound('gameover');
  }, [game.snapshot?.status]); // eslint-disable-line react-hooks/exhaustive-deps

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
  const drawOfferedToMe = s.drawOfferBy !== null && s.drawOfferBy !== user?.id;

  return (
    <div className="container play-screen">
      <h1 className="sr-only">
        {s.white.username} vs {s.black.username}{s.status === 'active' ? '' : ` — ${resultLabel ?? s.status}`}
      </h1>

      {game.error && <div className="alert alert-danger" style={{ marginBottom: '1rem' }}>{game.error}</div>}
      {s.status === 'active' && !game.connected && <div className="alert alert-warning" style={{ marginBottom: '1rem' }}>Connection interrupted. The game continues on the server; reconnecting restores it.</div>}
      {s.status === 'disputed' && <div className="alert alert-warning" style={{ marginBottom: '1rem' }}>Under review by an administrator.</div>}

      <div className="play-grid">
        <div className="play-board-column">
          <PlayerBar seat={seat(topColor)} color={topColor} clockMs={topColor === 'white' ? game.clocks.white : game.clocks.black}
            active={s.fen.split(' ')[1] === (topColor === 'white' ? 'w' : 'b')} status={s.status}
            isViewer={game.viewerColor === topColor} captured={captures[bottomColor]} />

          {drawOfferedToMe && (
            <div className="draw-offer" role="alert">
              <span>Draw offered</span>
              <button className="btn btn-sm btn-teal" onClick={() => void game.answerDraw(true)}>Accept</button>
              <button className="btn btn-sm" onClick={() => void game.answerDraw(false)}>Decline</button>
            </div>
          )}

          <ChessBoard fen={boardFen} orientation={game.orientation} legalMoves={s.legalMoves} lastMove={lastMove}
            onMove={canMove ? onMove : undefined}
            disabled={game.isSpectator || replaying || s.status !== 'active' || game.pendingMove}
            premoveColor={canPremove || game.premove ? game.viewerColor ?? undefined : undefined}
            onPremove={canPremove ? game.queuePremove : undefined}
            premove={game.premove}
            onCancelPremove={game.clearPremove}
            showCaption={false} />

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

          <PlayerBar seat={seat(bottomColor)} color={bottomColor} clockMs={bottomColor === 'white' ? game.clocks.white : game.clocks.black}
            active={s.fen.split(' ')[1] === (bottomColor === 'white' ? 'w' : 'b')} status={s.status}
            isViewer={game.viewerColor === bottomColor} captured={captures[topColor]} />

          {s.status === 'active' && !game.isSpectator && (
            <div className="play-controls">
              <button className="btn btn-sm" onClick={() => void game.offerDraw()} disabled={!!s.drawOfferBy}><Icon name="flag" size={15} /> Draw</button>
              <button className="btn btn-sm" onClick={() => setConfirm('claim')}>Claim draw</button>
              {/* Before real play the honest exit is an abort (refunds, no rating);
                  once moves are on the board only a resignation is allowed. */}
              {s.moves.length < 2
                ? <button className="btn btn-sm btn-danger-outline" onClick={() => setConfirm('abort')}><Icon name="close" size={15} /> Abort</button>
                : <button className="btn btn-sm btn-danger" onClick={() => setConfirm('resign')}>Resign</button>}
            </div>
          )}
        </div>

        <div className="play-side">
          <div className="play-top play-status-row">
            {s.competition && s.competition.stakeCents > 0 ? (
              <span className="stake-badge" title={`${s.mode === 'real' ? 'Real money' : 'Test credits'} · fee ${(s.competition.feeBps / 100).toFixed(1)}%`}>
                <Icon name="trophy" size={14} />
                {s.mode === 'real' ? 'Pot' : 'Demo pot'} {formatCents(s.competition.potCents)}
                {' · '}winner {formatCents(s.competition.payoutCents)}
              </span>
            ) : (
              <span className="stake-badge free"><Icon name="board" size={14} /> Free game</span>
            )}
            {s.mode === 'test' && s.competition && <span className="pill pill-accent">Test credits</span>}
            {game.isSpectator && <span className="pill pill-accent">Spectating</span>}
            {replaying && <span className="pill pill-accent">Replay · ply {game.replayPly}</span>}
            {!game.connected && <span className="pill pill-danger">Reconnecting…</span>}
            <button className="btn btn-sm btn-ghost" aria-pressed={soundOn} title={soundOn ? 'Mute move sounds' : 'Enable move sounds'}
              onClick={() => { const next = !soundOn; setSoundsEnabled(next); setSoundOn(next); }}>
              <Icon name={soundOn ? 'bell' : 'bellOff'} size={15} /> {soundOn ? 'Sound on' : 'Sound off'}
            </button>
          </div>
          {s.status !== 'active' && resultLabel && (
            <section className="card result-card" aria-live="polite">
              <h2 className="card-title">{resultLabel}</h2>
              <p className="tiny muted" style={{ margin: 0 }}>{s.termination?.replace(/_/g, ' ')}</p>
              {s.competition && s.competition.stakeCents > 0 ? (
                <div className="settlement-grid">
                  <div><span>Pot</span><strong>{formatCents(s.competition.potCents)}</strong></div>
                  <div><span>Platform fee ({(s.competition.feeBps / 100).toFixed(1)}%)</span><strong>−{formatCents(s.competition.feeCents)}</strong></div>
                  <div><span>Winner payout</span><strong>{formatCents(s.competition.payoutCents)}</strong></div>
                  <div><span>Settlement</span><strong>{s.mode === 'real' ? 'Recorded by the server' : 'Demo credits'}</strong></div>
                </div>
              ) : (
                <p className="tiny muted" style={{ margin: '.4rem 0 0' }}>Free game — no funds moved.</p>
              )}
              <div className="row" style={{ marginTop: '.75rem', flexWrap: 'wrap', gap: '.4rem' }}>
                <button className="btn btn-sm btn-primary" onClick={() => void openRematch()}><Icon name="play" size={15} /> Rematch</button>
                <Link className="btn btn-sm" to={`/analysis?fen=${encodeURIComponent(s.fen)}`}>
                  <Icon name="analysis" size={15} /> Open in analysis
                </Link>
              </div>
            </section>
          )}
          <MoveList game={s} replayPly={game.replayPly} setReplayPly={setReplayPly} displayFen={boardFen} />
          <ChatPanel chat={game.chat} connected={game.connected} isSpectator={game.isSpectator} onChat={game.sendChat} />
        </div>
      </div>

      {s.status !== 'active' && <div style={{ marginTop: '1rem' }}><PostGameAnalysis gameId={id} /></div>}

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
        catch { /* game.error already explains why */ }
        setConfirm(null);
      }}
        title="Abort this game?" message="Use this before real play starts. Nothing is rated and both stakes are returned in full; the game is recorded as void." confirmLabel="Abort game" danger />
      <ConfirmDialog open={confirm === 'resign'} onClose={() => setConfirm(null)} onConfirm={async () => { await game.resign(); setConfirm(null); }}
        title="Resign this game?" message="The result is final and the opponent wins." confirmLabel="Resign" danger />
      <ConfirmDialog open={confirm === 'claim'} onClose={() => setConfirm(null)} onConfirm={async () => { await game.claimDraw(); setConfirm(null); }}
        title="Claim a draw?" message="We check the position is a genuine threefold repetition or a fifty-move draw before ending the game." confirmLabel="Claim draw" />
    </div>
  );
}
