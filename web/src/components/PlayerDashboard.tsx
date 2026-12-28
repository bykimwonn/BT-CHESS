import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ALLOWED_STAKES_CENTS, TIME_PRESETS, formatStakeCents, type ChallengeView, type PlatformStatus, type TimeControl } from '@shared/contracts';
import { api } from '../lib/api';
import { useAuth } from '../app/AuthProvider';
import { useToast } from '../app/ToastProvider';
import { Icon } from '../components/Icon';
import { ChessBoard } from '../features/chess/ChessBoard';
import { PlayAFriend } from './PlayAFriend';
import { DeviceStatusBar } from './DeviceStatusBar';

interface HistoryRow {
  id: string; status: string; result: string | null; outcome: 'win' | 'loss' | 'draw' | 'ongoing';
  time_control: TimeControl; white_name: string; black_name: string; played_white: boolean; started_at: string;
}

const QUICK: Array<{ key: string; label: string; hint: string; timeControl: TimeControl }> = [
  { key: '1+0', label: '1+0', hint: 'Bullet', timeControl: { category: 'bullet', baseMs: 60_000, incrementMs: 0 } },
  { key: '3+2', label: '3+2', hint: 'Blitz', timeControl: TIME_PRESETS.blitz },
  { key: '10+0', label: '10+0', hint: 'Rapid', timeControl: { category: 'rapid', baseMs: 600_000, incrementMs: 0 } },
  { key: '15+10', label: '15+10', hint: 'Classical', timeControl: TIME_PRESETS.classical },
];

function Sparkline({ points }: { points: number[] }) {
  if (points.length < 2) return null;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = Math.max(1, max - min);
  const path = points
    .map((value, index) => `${index === 0 ? 'M' : 'L'}${(index / (points.length - 1)) * 100},${28 - ((value - min) / span) * 24}`)
    .join(' ');
  return (
    <svg className="sparkline" viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true">
      <path d={path} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

export function PlayerDashboard() {
  const { user } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const [queue, setQueue] = useState<{ ticketId: string; label: string } | null>(null);
  const [starting, setStarting] = useState<string | null>(null);

  const history = useQuery({
    queryKey: ['dashboard-history', user?.id],
    queryFn: () => api<{ items: HistoryRow[] }>('/games?limit=6'),
    enabled: Boolean(user),
    refetchInterval: 20_000,
  });
  const profile = useQuery({
    queryKey: ['dashboard-profile', user?.username],
    queryFn: () => api<Record<string, any>>(`/users/${encodeURIComponent(user!.username)}/profile`),
    enabled: Boolean(user),
  });
  const lobby = useQuery({
    queryKey: ['dashboard-lobby'],
    queryFn: () => api<{ items: ChallengeView[] }>('/challenges?kind=open&limit=4'),
    refetchInterval: 15_000,
  });
  const status = useQuery({
    queryKey: ['platform-status'],
    queryFn: () => api<PlatformStatus>('/status'),
    staleTime: 60_000,
  });
  const stakingEnabled = Boolean(status.data?.competitionsEnabled);
  const puzzle = useQuery({
    queryKey: ['dashboard-puzzle'],
    queryFn: () => api<{ items: Array<{ id: string; fen: string; rating: number; theme: string }> }>('/puzzles'),
    staleTime: 120_000,
  });

  const activeGame = history.data?.items.find((row) => row.status === 'active');
  const recent = (history.data?.items ?? []).filter((row) => row.status !== 'active').slice(0, 5);
  const rating = Number(profile.data?.rating ?? user?.rating ?? 1500);
  const ratingHistory: number[] = useMemo(() => {
    const raw = profile.data?.rating_history ?? profile.data?.ratingHistory ?? [];
    if (!Array.isArray(raw)) return [];
    return raw
      .map((entry: any) => Number(entry?.rating ?? entry))
      .filter((value: number) => Number.isFinite(value))
      .reverse();
  }, [profile.data]);

  // Poll the queue while waiting; the server sweeps stale tickets on each poll.
  useEffect(() => {
    if (!queue) return;
    const timer = window.setInterval(() => {
      void api<{ status: string; gameId?: string }>('/matchmaking').then((result) => {
        if (result.status === 'matched' && result.gameId) {
          setQueue(null);
          navigate(`/game/${result.gameId}`);
        } else if (result.status !== 'queued') {
          setQueue(null);
          toast.info('Queue closed', 'Your ticket is no longer waiting.');
        }
      }).catch(() => undefined);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [queue, navigate, toast]);

  const quickPlay = async (choice: (typeof QUICK)[number]) => {
    setStarting(choice.key);
    try {
      const result = await api<{ status: 'queued' | 'matched'; ticketId: string; gameId?: string }>('/matchmaking', {
        method: 'POST',
        body: { timeControl: choice.timeControl, stakeCents: 0, ratingRange: 300 },
      });
      if (result.status === 'matched' && result.gameId) navigate(`/game/${result.gameId}`);
      else setQueue({ ticketId: result.ticketId, label: choice.label });
    } catch {
      toast.error('Could not join the queue', 'Try again in a moment.');
    } finally { setStarting(null); }
  };

  const cancelQueue = async () => {
    await api('/matchmaking', { method: 'DELETE' }).catch(() => undefined);
    setQueue(null);
  };

  return (
    <div className="dashboard stack">
      <section className="welcome-strip">
        <div className="avatar-badge" aria-hidden="true">{user?.username.slice(0, 1).toUpperCase()}</div>
        <div className="welcome-text">
          <h1 className="welcome-title">Welcome back, {user?.displayName || user?.username}</h1>
          <p className="welcome-sub">
            <span className="pill pill-accent">Rating {rating}</span>
            <Link className="pill" to={`/profile/${encodeURIComponent(user!.username)}`}>Your profile</Link>
            {recent.length > 0 && (
              <span className="pill">
                {recent.filter((row) => row.outcome === 'win').length} won of last {recent.length}
              </span>
            )}
          </p>
        </div>
        <span className="welcome-status"><DeviceStatusBar showReminders={false} /></span>
      </section>

      <div className="dashboard-grid">
        <section className="card quick-card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Quick play</h2>
              <p className="card-subtitle">One tap joins the queue for a real opponent.</p>
            </div>
          </div>
          {queue ? (
            <div className="alert alert-warning">
              <strong>Waiting for an opponent ({queue.label}).</strong>
              <div className="small muted">Keep this page open — you move to the board automatically.</div>
              <button className="btn btn-sm" style={{ marginTop: '.5rem' }} onClick={() => void cancelQueue()}>Cancel</button>
            </div>
          ) : (
            <div className="quick-grid">
              {QUICK.map((choice) => (
                <button key={choice.key} className="quick-tile" onClick={() => void quickPlay(choice)} disabled={starting !== null}>
                  <strong>{choice.label}</strong>
                  <span>{choice.hint}</span>
                </button>
              ))}
            </div>
          )}
          <div className="row" style={{ marginTop: '.75rem', flexWrap: 'wrap', gap: '.5rem' }}>
            <Link className="btn btn-primary btn-stakes" to="/play?mode=stakes"><Icon name="trophy" size={16} /> Play for stakes</Link>
            <Link className="btn btn-outline" to="/play"><Icon name="play" size={16} /> Play free</Link>
            <Link className="btn btn-ghost" to="/train"><Icon name="spark" size={16} /> Play Stockfish</Link>
            <Link className="btn btn-ghost" to="/play#bet-link"><Icon name="copy" size={16} /> Create bet link</Link>
          </div>
        </section>

        <div className="stack">
          <PlayAFriend compact />
        </div>
      </div>

      <div className="dashboard-grid">
        <section className="card">
          <div className="card-header"><h2 className="card-title">Your games</h2><Link className="small" to="/history">History</Link></div>
          {activeGame ? (
            <div className="alert alert-success row-between">
              <div>
                <strong>Game in progress</strong>
                <div className="small muted">
                  {activeGame.played_white ? activeGame.black_name : activeGame.white_name} · {activeGame.time_control.category}
                </div>
              </div>
              <Link className="btn btn-primary" to={`/game/${activeGame.id}`}>Resume</Link>
            </div>
          ) : <p className="small muted" style={{ margin: 0 }}>No game in progress. Start one above.</p>}
          <div className="mini-list">
            {recent.map((row) => (
              <div className="mini-row" key={row.id}>
                <span className={`pill ${row.outcome === 'win' ? 'pill-success' : row.outcome === 'loss' ? 'pill-danger' : ''}`}>{row.outcome}</span>
                <span className="mini-name">{row.played_white ? row.black_name : row.white_name}</span>
                <span className="tiny muted">{row.time_control.category}</span>
                <Link className="tiny" to={`/analysis?game=${row.id}`}>Analyse</Link>
              </div>
            ))}
            {!recent.length && <p className="small muted" style={{ margin: 0 }}>Your finished games will appear here.</p>}
          </div>
        </section>

        <div className="stack">
          <section className="card">
            <div className="card-header"><h2 className="card-title">Rating</h2><span className="pill pill-teal">{rating}</span></div>
            <Sparkline points={ratingHistory.length > 1 ? ratingHistory : []} />
            {ratingHistory.length < 2 && (
              <p className="small muted" style={{ margin: 0 }}>
                Your trend appears after two rated results. We never invent a rating line.
              </p>
            )}
          </section>

          <section className="card stake-promo">
            <div className="card-header">
              <h2 className="card-title">Staked matches</h2>
              <span className={`pill ${stakingEnabled ? 'pill-success' : 'pill-danger'}`}>
                {stakingEnabled ? 'Open' : 'Gated'}
              </span>
            </div>
            <p className="small muted" style={{ margin: 0 }}>
              Same board, a real pot. Terms are hashed, funds are escrowed by the server and settlement
              is exactly-once — never a client-side handshake.
            </p>
            <div className="stake-grid" style={{ marginTop: '.6rem' }}>
              {ALLOWED_STAKES_CENTS.slice(0, 3).map((amount) => (
                <button key={amount} className="stake-option" disabled={!stakingEnabled} aria-disabled={!stakingEnabled}>
                  {formatStakeCents(amount)}
                </button>
              ))}
            </div>
            <Link className="btn btn-block" to="/competitions" style={{ marginTop: '.6rem' }}>
              {stakingEnabled ? 'Pick a stake' : 'What is required to unlock stakes'}
            </Link>
          </section>

          <section className="card">
            <div className="card-header"><h2 className="card-title">Daily puzzle</h2><Link className="small" to="/puzzles">All puzzles</Link></div>
            {puzzle.data?.items[0] ? (
              <>
                <div className="dashboard-board">
                  <ChessBoard fen={puzzle.data.items[0].fen} showCaption={false} />
                </div>
                <div className="row-between" style={{ marginTop: '.5rem' }}>
                  <span className="tiny muted">{puzzle.data.items[0].theme} · {puzzle.data.items[0].rating}</span>
                  <Link className="btn btn-sm btn-primary" to="/puzzles">Solve now</Link>
                </div>
              </>
            ) : <p className="small muted" style={{ margin: 0 }}>Loading a position…</p>}
          </section>
        </div>
      </div>

      <section className="card">
        <div className="card-header"><h2 className="card-title">Open challenges</h2><Link className="small" to="/play">Lobby</Link></div>
        <div className="tile-grid">
          {(lobby.data?.items ?? []).map((challenge) => (
            <Link className="quick-tile" key={challenge.id} to="/play">
              <strong>{challenge.creator.username} · {challenge.timeControl.category}</strong>
              <span>{challenge.stakeCents === 0 ? 'Free' : `$${(challenge.stakeCents / 100).toFixed(2)} stake`} · rating {challenge.creator.rating}</span>
            </Link>
          ))}
          {lobby.data?.items.length === 0 && <p className="small muted" style={{ margin: 0 }}>No open challenges right now — invite a friend instead.</p>}
        </div>
      </section>

      <section className="tile-grid">
        <Link className="quick-tile" to="/tournaments"><strong>Tournaments</strong><span>Scheduled events</span></Link>
        <Link className="quick-tile" to="/learn"><strong>Learn</strong><span>Lessons and drills</span></Link>
        <Link className="quick-tile" to="/leaderboard"><strong>Leaderboard</strong><span>Top rated players</span></Link>
        <Link className="quick-tile" to="/boards"><strong>Board studio</strong><span>Boards and pieces</span></Link>
        <Link className="quick-tile" to="/wallet"><strong>Wallet</strong><span>Funds and statements</span></Link>
      </section>
    </div>
  );
}
