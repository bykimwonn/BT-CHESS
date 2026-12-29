import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { api, apiUrl, errorMessage } from '../lib/api';
import { useToast } from '../app/ToastProvider';
import { Icon } from './Icon';
import { ReportGame } from './ReportGame';

/**
 * One row shape for finished games, shared by `/history` and a player profile.
 * Every value is copied from the server row: opponent, opponent rating, the
 * viewer's rating movement, time control, PGN opening header and date. Nothing
 * is estimated, and a missing rating change simply prints nothing.
 *
 * `ply_count` and `abortable` are computed by the server, so an ongoing row can
 * offer Resume (and Abort before real play) without the client guessing whether
 * a game is still abandonable.
 */
export interface GameHistoryRow {
  id: string;
  status: string;
  result: string | null;
  termination: string | null;
  mode: string;
  time_control: { category?: string; baseMs?: number; incrementMs?: number } | null;
  started_at: string;
  ended_at: string | null;
  white_id: string;
  black_id: string;
  white_name: string;
  black_name: string;
  played_white: boolean;
  outcome: string;
  pgn?: string | null;
  rating_delta?: number | string | null;
  opponent_rating?: number | string | null;
  ply_count?: number | null;
  abortable?: boolean | null;
}

/** The PGN `Opening` header, when the server stored one. */
export function openingFromPgn(pgn: string | null | undefined): string | null {
  if (!pgn) return null;
  const match = /\[Opening\s+"([^"]+)"\]/.exec(pgn);
  return match?.[1]?.trim() || null;
}

export function gameOutcomeLabel(outcome: string): string {
  if (outcome === 'win') return 'Win';
  if (outcome === 'loss') return 'Loss';
  if (outcome === 'draw') return 'Draw';
  return outcome === 'ongoing' ? 'Ongoing' : '—';
}

function controlLabel(row: GameHistoryRow): string {
  const control = row.time_control;
  if (!control) return '—';
  const minutes = control.baseMs ? Math.round(control.baseMs / 60_000) : 0;
  return `${control.category ?? 'custom'} · ${minutes}+${(control.incrementMs ?? 0) / 1000}`;
}

/** A game is ongoing until the server gives it a result. */
export function isOngoing(game: GameHistoryRow): boolean {
  return !game.result && ['active', 'waiting'].includes(String(game.status));
}

/**
 * Abort, guarded by a short inline confirmation instead of a dialog: the rows
 * live inside a table, and a modal rendered between `<tr>` and `<td>` would be
 * invalid markup. Two taps in four seconds is the whole interaction.
 */
function AbortButton({ game }: { game: GameHistoryRow }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!confirming) return;
    const timer = window.setTimeout(() => setConfirming(false), 4_000);
    return () => window.clearTimeout(timer);
  }, [confirming]);

  const abort = async () => {
    setBusy(true);
    try {
      await api(`/games/${game.id}/abort`, { method: 'POST', body: {} });
      toast.success('Game aborted', 'Nothing was rated, and any stake returned to both players.');
      for (const key of ['game-history', 'profile-games', 'wallet', 'profile']) {
        void queryClient.invalidateQueries({ queryKey: [key] });
      }
    } catch (error) {
      toast.error('Could not abort the game', errorMessage(error));
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };

  return (
    <button
      type="button"
      className={`btn btn-sm ${confirming ? 'btn-danger' : 'btn-danger-outline'}`}
      aria-label={confirming ? 'Confirm abort' : `Abort game against ${game.played_white ? game.black_name : game.white_name}`}
      disabled={busy}
      onClick={() => { if (confirming) void abort(); else setConfirming(true); }}
      title={confirming ? 'Tap again to abort: both stakes are refunded and nothing is rated.' : 'Abort a game with no real play yet'}
    >
      {busy ? <span className="loading" /> : <Icon name={confirming ? 'close' : 'flag'} size={14} />}
      {confirming ? 'Confirm abort' : 'Abort'}
    </button>
  );
}

export function GameHistoryCells({ game, canReport = false }: { game: GameHistoryRow; canReport?: boolean }) {
  const opponent = game.played_white ? game.black_name : game.white_name;
  const opponentRating = game.opponent_rating === null || game.opponent_rating === undefined ? null : Number(game.opponent_rating);
  const delta = game.rating_delta === null || game.rating_delta === undefined ? null : Number(game.rating_delta);
  const opening = openingFromPgn(game.pgn);
  const tone = game.outcome === 'win' ? 'pill-success' : game.outcome === 'loss' ? 'pill-danger' : '';
  const ongoing = isOngoing(game);
  return (
    <>
      <td className="cell-color" data-label="Colour">
        <span className={`color-dot ${game.played_white ? 'white' : 'black'}`} title={game.played_white ? 'You played White' : 'You played Black'} aria-label={game.played_white ? 'White' : 'Black'} />
      </td>
      <td className="cell-opponent" data-label="Opponent">
        <div className="row" style={{ gap: '.4rem' }}>
          <strong>{opponent}</strong>
          {opponentRating !== null && <span className="tiny muted">({opponentRating})</span>}
        </div>
        <div className="tiny muted capitalize">{game.mode} · {game.termination ?? game.status}</div>
      </td>
      <td className="cell-result" data-label="Result">
        <span className={`pill ${tone}`}>{gameOutcomeLabel(game.outcome)}</span>
        {delta !== null && delta !== 0 && <span className="tiny muted" style={{ marginLeft: '.35rem' }}>{delta > 0 ? '+' : '−'}{Math.abs(delta)}</span>}
      </td>
      <td className="cell-control small" data-label="Time">{controlLabel(game)}</td>
      <td className="cell-opening small muted" data-label="Opening">{opening ?? '—'}</td>
      <td className="cell-date small muted" data-label="Date">{new Date(game.started_at).toLocaleDateString()}</td>
      <td className="cell-actions">
        <div className="row" style={{ gap: '.35rem', flexWrap: 'wrap' }}>
          {ongoing && (
            <>
              <Link className="btn btn-sm btn-primary" to={`/game/${game.id}`}><Icon name="play" size={14} /> Resume</Link>
              {game.abortable !== false && <AbortButton game={game} />}
            </>
          )}
          {!ongoing && (
            <>
              <Link className="btn btn-sm" to={`/analysis?gameId=${game.id}`}><Icon name="analysis" size={14} /> Analyze</Link>
              <a className="btn btn-sm btn-ghost" href={apiUrl(`/games/${game.id}/pgn`)}><Icon name="download" size={14} /> PGN</a>
              {canReport && <ReportGame gameId={game.id} compact assumeParticipant />}
            </>
          )}
        </div>
      </td>
    </>
  );
}

export function GameHistoryHead() {
  return (
    <thead><tr>
      <th><span className="sr-only">Colour</span></th>
      <th>Opponent</th>
      <th>Result</th>
      <th>Time control</th>
      <th>Opening</th>
      <th>Date</th>
      <th>Actions</th>
    </tr></thead>
  );
}
