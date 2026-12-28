import { Link } from 'react-router-dom';
import { apiUrl } from '../lib/api';
import { Icon } from './Icon';

/**
 * One row shape for persisted games, shared by `/history` and a player profile.
 * Every value is copied from the server row: opponent, opponent rating, the
 * viewer's rating movement, time control, PGN opening header and date. Nothing
 * is estimated, and a missing rating change simply prints nothing.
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

export function GameHistoryCells({ game }: { game: GameHistoryRow }) {
  const opponent = game.played_white ? game.black_name : game.white_name;
  const opponentRating = game.opponent_rating === null || game.opponent_rating === undefined ? null : Number(game.opponent_rating);
  const delta = game.rating_delta === null || game.rating_delta === undefined ? null : Number(game.rating_delta);
  const opening = openingFromPgn(game.pgn);
  const tone = game.outcome === 'win' ? 'pill-success' : game.outcome === 'loss' ? 'pill-danger' : '';
  return (
    <>
      <td>
        <span className={`color-dot ${game.played_white ? 'white' : 'black'}`} title={game.played_white ? 'You played White' : 'You played Black'} aria-label={game.played_white ? 'White' : 'Black'} />
      </td>
      <td>
        <div className="row" style={{ gap: '.4rem' }}>
          <strong>{opponent}</strong>
          {opponentRating !== null && <span className="tiny muted">({opponentRating})</span>}
        </div>
        <div className="tiny muted capitalize">{game.mode} · {game.termination ?? game.status}</div>
      </td>
      <td>
        <span className={`pill ${tone}`}>{gameOutcomeLabel(game.outcome)}</span>
        {delta !== null && delta !== 0 && <span className="tiny muted" style={{ marginLeft: '.35rem' }}>{delta > 0 ? '+' : '−'}{Math.abs(delta)}</span>}
      </td>
      <td className="small">{controlLabel(game)}</td>
      <td className="small muted">{opening ?? '—'}</td>
      <td className="small muted">{new Date(game.started_at).toLocaleDateString()}</td>
      <td>
        <div className="row" style={{ gap: '.35rem' }}>
          <Link className="btn btn-sm" to={`/analysis?gameId=${game.id}`}>Analyze</Link>
          <a className="btn btn-sm btn-ghost" href={apiUrl(`/games/${game.id}/pgn`)}><Icon name="download" size={14} /> PGN</a>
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
