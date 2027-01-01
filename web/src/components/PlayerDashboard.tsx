import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { formatCents, type PlatformStatus, type WalletView, type TimeControl } from '@shared/contracts';
import { api } from '../lib/api';
import { useAuth } from '../app/AuthProvider';
import { Icon } from '../components/Icon';
import { ChessBoard } from '../features/chess/ChessBoard';
import { summarizeMode } from '../lib/platformMode';
import { CreateGameCard } from './CreateGameCard';
import { LiveNowStrip } from './LiveNowStrip';
import { OpenChallenges } from './OpenChallenges';

interface HistoryRow {
  id: string; status: string; result: string | null; outcome: 'win' | 'loss' | 'draw' | 'ongoing';
  time_control: TimeControl; white_name: string; black_name: string; played_white: boolean; started_at: string;
}

interface PuzzleRow {
  id: string; fen: string; rating: number; theme: string;
  solverMoves?: number; difficulty?: { key: string; label: string };
}

/**
 * The signed-in dashboard: a compact greeting, one place to create a game, the
 * live lobby beside it, and two small panels below the fold.
 *
 * There is deliberately no second stake picker and no second payout example —
 * `CreateGameCard` owns the stake, the time control, the rated/casual choice and
 * the single live payout preview; `OpenChallenges` owns accepting.
 */
export function PlayerDashboard() {
  const { user } = useAuth();

  const history = useQuery({
    queryKey: ['dashboard-history', user?.id],
    queryFn: () => api<{ items: HistoryRow[] }>('/games?limit=8'),
    enabled: Boolean(user),
    refetchInterval: 20_000,
  });
  const profile = useQuery({
    queryKey: ['dashboard-profile', user?.username],
    queryFn: () => api<Record<string, any>>(`/users/${encodeURIComponent(user!.username)}/profile`),
    enabled: Boolean(user),
  });
  const wallet = useQuery({
    queryKey: ['wallet'],
    queryFn: () => api<WalletView>('/wallet'),
    enabled: Boolean(user),
    staleTime: 20_000,
  });
  const status = useQuery({
    queryKey: ['platform-status'],
    queryFn: () => api<PlatformStatus>('/status'),
    staleTime: 60_000,
  });
  // The same call the trainer makes, so the card shows the puzzle this player will
  // actually get next — the one they left unfinished, on any device.
  const puzzle = useQuery({
    queryKey: ['dashboard-puzzle'],
    queryFn: () => api<{ item: PuzzleRow | null; resumed: boolean; exhausted: boolean }>('/puzzles/next'),
    staleTime: 60_000,
  });

  const activeGame = history.data?.items.find((row) => row.status === 'active');
  const recent = (history.data?.items ?? []).filter((row) => row.status !== 'active').slice(0, 3);
  const rating = Number(profile.data?.rating ?? user?.rating ?? 1500);
  const balance = wallet.data?.availableCents;
  const mode = summarizeMode(status.data);

  return (
    <div className="dashboard stack">
      <section className="welcome-strip dashboard-greeting" data-testid="dashboard-greeting">
        <div className="avatar-badge" aria-hidden="true">{user?.username.slice(0, 1).toUpperCase()}</div>
        <div className="welcome-text">
          <h1 className="welcome-title">Welcome back, {user?.displayName || user?.username}</h1>
          <div className="welcome-sub">
            <span className="pill pill-accent">Rating {rating}</span>
            <Link className="pill pill-wallet" to="/wallet" title="Open your wallet">
              <Icon name="wallet" size={13} />
              {balance === undefined ? 'Balance …' : `${formatCents(balance)} available`}
            </Link>
            <span className={`pill ${mode.tone}`} title={mode.message}>{mode.label}</span>
          </div>
        </div>
        {activeGame && (
          <Link className="btn btn-sm btn-primary" to={`/game/${activeGame.id}`} data-testid="resume-game">
            <Icon name="play" size={15} /> Resume game
          </Link>
        )}
      </section>

      <div className="dashboard-hero">
        <CreateGameCard />
        <OpenChallenges compact />
      </div>

      {/* The boards the platform runs itself. They belong here as well as on the
          lobby: this is the page a signed-in player lands on. */}
      <LiveNowStrip
        heading="Live now"
        subtitle="Bot exhibitions, played on the server's shared schedule."
        testId="dashboard-live"
      />

      <div className="dashboard-row">
        <section className="card" data-testid="recent-games">
          <div className="card-header">
            <div>
              <h2 className="card-title">Recent games</h2>
              <p className="card-subtitle">Your last three finished games.</p>
            </div>
            <Link className="btn btn-sm btn-pill" to="/history"><Icon name="clock" size={14} /> History</Link>
          </div>
          <div className="mini-list">
            {recent.map((row) => (
              <div className="mini-row" key={row.id}>
                <span className={`pill ${row.outcome === 'win' ? 'pill-success' : row.outcome === 'loss' ? 'pill-danger' : ''}`}>{row.outcome}</span>
                <span className="mini-name">{row.played_white ? row.black_name : row.white_name}</span>
                <span className="tiny muted">{row.time_control.category}</span>
                <Link className="btn btn-sm btn-ghost" to={`/analysis?gameId=${row.id}`} title="Open this game in the analysis board">
                  <Icon name="analysis" size={14} /> Analyze
                </Link>
              </div>
            ))}
            {!recent.length && (
              <p className="small muted" style={{ margin: 0 }}>
                No finished games yet — post a challenge above and your results appear here.
              </p>
            )}
          </div>
        </section>

        <section className="card" data-testid="daily-puzzle">
          <div className="card-header">
            <div>
              <h2 className="card-title">{puzzle.data?.resumed ? 'Finish your puzzle' : 'Your next puzzle'}</h2>
              <p className="card-subtitle">{puzzle.data?.resumed ? 'Where you stopped last time.' : 'Picked for your puzzle rating.'}</p>
            </div>
            <Link className="btn btn-sm btn-pill" to="/puzzles"><Icon name="puzzle" size={14} /> All puzzles</Link>
          </div>
          {puzzle.data?.item ? (
            <>
              <div className="dashboard-board">
                <ChessBoard fen={puzzle.data.item.fen} showCaption={false} />
              </div>
              <div className="row-between" style={{ marginTop: '.5rem' }}>
                <span className="tiny muted">
                  {puzzle.data.item.difficulty?.label ?? puzzle.data.item.theme} · rated {puzzle.data.item.rating}
                  {puzzle.data.item.solverMoves ? ` · ${puzzle.data.item.solverMoves} move${puzzle.data.item.solverMoves === 1 ? '' : 's'}` : ''}
                </span>
                <Link className="btn btn-sm btn-primary" to="/puzzles">Solve now</Link>
              </div>
            </>
          ) : <p className="small muted" style={{ margin: 0 }}>
            {puzzle.data?.exhausted ? 'You have tried every puzzle — new ones are on the way.' : 'Loading a position…'}
          </p>}
        </section>
      </div>

    </div>
  );
}
