import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../app/AuthProvider';
import { SkeletonProfile } from '../components/Skeleton';
import { countryFlag, countryName, formatLocalDateTime } from '@shared/countries';
import { PageHeader, EmptyState, ErrorState } from '../components/PageHeader';
import { Icon } from '../components/Icon';
import { GameHistoryCells, GameHistoryHead, type GameHistoryRow } from '../components/GameHistoryTable';
import { NationalIdCard } from '../components/NationalIdCard';

interface ProfileResponse {
  user: {
    id: string; username: string; displayName: string; rating: number; puzzleRating: number;
    gamesPlayed: number; wins: number; losses: number; draws: number; winPercentage: number;
    favouriteTimeControl: string | null; country: string; countryShared: boolean;
    timezone: string | null; timezoneShared: boolean; accountCurrency: string; memberSince: string;
    emailVerified: boolean; ageVerified: boolean;
    ratingHistory: Array<{ rating: number; at: string; delta: number }> | null;
  };
  recentGames: Array<Record<string, unknown>>;
  achievements: Array<{ id: string; title: string; earnedAt: string | null }>;
}

const TIME_FILTERS = ['all', 'bullet', 'blitz', 'rapid', 'classical'] as const;
type TimeFilter = typeof TIME_FILTERS[number];

function RatingChart({ points }: { points: Array<{ rating: number; at: string }> }) {
  if (!points.length) return <div className="rating-chart" style={{ display: 'grid', placeItems: 'center', textAlign: 'center' }}><span className="small muted">No rating history yet. Finish a rated game to create the first point.</span></div>;
  const ratings = points.map((p) => p.rating);
  const min = Math.min(...ratings) - 20, max = Math.max(...ratings) + 20;
  const coords = points.map((point, index) => {
    const x = (index / Math.max(1, points.length - 1)) * 600;
    const y = 160 - ((point.rating - min) / Math.max(1, max - min)) * 140 - 10;
    return `${x},${y}`;
  }).join(' ');
  return (
    <svg className="rating-chart" viewBox="0 0 600 160" role="img" aria-label={`Rating history from ${points[0].rating} to ${points[points.length - 1].rating}`}>
      <line x1="0" y1="150" x2="600" y2="150" stroke="var(--border)" />
      <polyline points={coords} fill="none" stroke="var(--teal)" strokeWidth="3" />
      {points.map((point, index) => { const [x, y] = coords.split(' ')[index].split(','); return <circle key={point.at + index} cx={x} cy={y} r="3" fill="var(--accent)" />; })}
    </svg>
  );
}

/** W/D/L as one bar; widths come from the profile's stored counts. */
function ResultBar({ wins, draws, losses }: { wins: number; draws: number; losses: number }) {
  const total = wins + draws + losses;
  if (!total) return <div className="result-bar" aria-label="No finished games"><span className="result-bar-empty">No finished games yet</span></div>;
  const pct = (value: number) => `${(value / total) * 100}%`;
  return (
    <div className="result-bar" role="img" aria-label={`${wins} wins, ${draws} draws, ${losses} losses`}>
      {wins > 0 && <span className="result-bar-win" style={{ width: pct(wins) }} />}
      {draws > 0 && <span className="result-bar-draw" style={{ width: pct(draws) }} />}
      {losses > 0 && <span className="result-bar-loss" style={{ width: pct(losses) }} />}
    </div>
  );
}

export function ProfilePage() {
  const { username = '' } = useParams();
  const { user: viewer } = useAuth();
  const [timeFilter, setTimeFilter] = useState<TimeFilter>('all');
  const profile = useQuery({ queryKey: ['profile', username], queryFn: () => api<ProfileResponse>(`/users/${encodeURIComponent(username)}/profile`) });
  const games = useQuery({ queryKey: ['profile-games', username], queryFn: () => api<{ items: GameHistoryRow[] }>(`/users/${encodeURIComponent(username)}/games?limit=50`) });
  const data = profile.data?.user;
  const history = useMemo(() => [...(data?.ratingHistory ?? [])].reverse(), [data?.ratingHistory]);
  const rows = useMemo(() => (games.data?.items ?? []).filter((game) => (
    timeFilter === 'all' ? true : game.time_control?.category === timeFilter
  )), [games.data, timeFilter]);

  // Head-to-head is counted from the same stored rows the table shows. It is
  // the viewer's record, so the owner's losses are the viewer's wins.
  const headToHead = useMemo(() => {
    if (!viewer || !data || viewer.username.toLowerCase() === data.username.toLowerCase()) return null;
    const against = (games.data?.items ?? []).filter((game) => {
      const opponent = String(game.played_white ? game.black_name : game.white_name).toLowerCase();
      return opponent === viewer.username.toLowerCase();
    });
    if (!against.length) return null;
    return {
      wins: against.filter((game) => game.outcome === 'loss').length,
      draws: against.filter((game) => game.outcome === 'draw').length,
      losses: against.filter((game) => game.outcome === 'win').length,
      total: against.length,
    };
  }, [games.data, viewer, data]);

  return (
    <div className="container">
      <PageHeader eyebrow="Player profile" title={data?.displayName ?? username} description="Stats & match history"
        actions={<Link className="btn btn-sm" to="/leaderboard"><Icon name="leaderboard" size={15} /> Leaderboard</Link>} />
      {profile.isLoading && <SkeletonProfile />}
      {profile.error && <ErrorState message={errorMessage(profile.error)} retry={() => void profile.refetch()} />}
      {data && <>
        <section className="card" style={{ marginBottom: '1.5rem' }}>
          <div className="spread" style={{ flexWrap: 'wrap' }}>
            <div className="row">
              <span className="avatar" style={{ width: 64, height: 64, fontSize: '1.8rem' }}>{data.username.slice(0, 1).toUpperCase()}</span>
              <div><h2 style={{ margin: 0 }}>@{data.username} {data.countryShared && <span title={countryName(data.country)}>{countryFlag(data.country)}</span>}</h2>
                <div className="small muted">Member since {formatLocalDateTime(data.memberSince)} · {data.countryShared ? countryName(data.country) : 'country not shared'} · {data.accountCurrency}</div>
                {data.timezoneShared && data.timezone && <div className="tiny muted">Opponents may see times in {data.timezone}</div>}
                <div className="row-wrap" style={{ marginTop: '.4rem' }}>
                  {data.emailVerified && <span className="pill pill-success">Email verified</span>}
                  {data.ageVerified && <span className="pill pill-teal">18+ verified</span>}
                </div>
              </div>
            </div>
            <div className="stat"><div className="stat-label">Rating</div><div className="stat-value">{data.rating}</div><div className="stat-foot">{data.favouriteTimeControl ? `Favourite: ${data.favouriteTimeControl}` : 'No favourite time control yet'}</div></div>
          </div>
          <div className="stack" style={{ gap: '.4rem', marginTop: '1rem' }}>
            <ResultBar wins={data.wins} draws={data.draws} losses={data.losses} />
            <div className="row-wrap small">
              <span className="positive">{data.wins}W</span>
              <span>{data.draws}D</span>
              <span className="negative">{data.losses}L</span>
              <span className="muted">of {data.gamesPlayed} {data.gamesPlayed === 1 ? 'game' : 'games'} · {data.winPercentage}% win rate · puzzle {data.puzzleRating}</span>
            </div>
            {headToHead && <div className="alert small" data-testid="head-to-head">
              <strong>You vs @{data.username}:</strong> {headToHead.wins}W – {headToHead.draws}D – {headToHead.losses}L
              <span className="tiny muted"> · from {headToHead.total} game{headToHead.total === 1 ? '' : 's'} in the last 50</span>
            </div>}
          </div>
        </section>

        <div className="split">
          <div className="stack">
            <section className="card">
              <div className="card-header"><h2 className="card-title">Rating history</h2>{history.length > 0 && <span className="pill">{history.length} {history.length === 1 ? 'game' : 'games'}</span>}</div>
              <RatingChart points={history} />
            </section>
            <section className="card">
              <div className="card-header"><h2 className="card-title">Game history</h2><Link className="btn btn-sm btn-pill" to="/history"><Icon name="clock" size={14} /> Full history</Link></div>
              <div className="segmented" role="group" aria-label="Filter games by time control">
                {TIME_FILTERS.map((value) => (
                  <button key={value} aria-pressed={timeFilter === value} onClick={() => setTimeFilter(value)}>
                    {value === 'all' ? 'All' : value.charAt(0).toUpperCase() + value.slice(1)}
                  </button>
                ))}
              </div>
              {games.isLoading && <span className="loading" />}
              {games.error && <ErrorState message={errorMessage(games.error)} retry={() => void games.refetch()} />}
              {!games.isLoading && !games.error && rows.length === 0 && <EmptyState title="No games here yet">This player has no games in that time control.</EmptyState>}
              {!!rows.length && <div className="table-wrap" style={{ marginTop: '.75rem' }}>
                <table className="table history-table"><GameHistoryHead />
                  <tbody>{rows.map((game) => <tr key={game.id}><GameHistoryCells game={game} /></tr>)}</tbody></table>
              </div>}
            </section>
          </div>
          <aside className="stack">
            {viewer && data && viewer.id === data.id && <NationalIdCard />}
            <div className="card">
            <div className="card-header"><h2 className="card-title">Achievements</h2></div>
            <div className="stack" style={{ gap: '.5rem' }}>
              {profile.data?.achievements.map((achievement) => <div className={`alert ${achievement.earnedAt ? 'alert-success' : ''}`} key={achievement.id}>
                <div className="spread"><strong>{achievement.title}</strong><Icon name={achievement.earnedAt ? 'check' : 'lock'} size={16} /></div>
                <div className="tiny muted">{achievement.earnedAt ? `Earned ${new Date(achievement.earnedAt).toLocaleDateString()}` : 'Not earned yet'}</div>
              </div>)}
            </div>
            </div>
          </aside>
        </div>
      </>}
    </div>
  );
}
