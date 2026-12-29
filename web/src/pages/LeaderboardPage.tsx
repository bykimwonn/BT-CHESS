import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import type { LeaderboardEntry } from '@shared/contracts';
import { countryFlag, countryName } from '@shared/countries';
import { api, errorMessage } from '../lib/api';
import { SkeletonCards } from '../components/Skeleton';
import { PageHeader, EmptyState, ErrorState } from '../components/PageHeader';
import { Icon } from '../components/Icon';

export function LeaderboardPage() {
  const leaderboard = useQuery({
    queryKey: ['leaderboard'],
    queryFn: () => api<{ items: LeaderboardEntry[] }>('/leaderboard?limit=100'),
    refetchInterval: 60_000,
  });
  return (
    <div className="container">
      <PageHeader eyebrow="Ratings" title="Leaderboard" description="Top players ranked by Elo rating from completed games. Players without a finished game are not listed." />
      <section className="card">
        {leaderboard.isLoading && <SkeletonCards count={5} height={52} />}
        {leaderboard.error && <ErrorState message={errorMessage(leaderboard.error)} retry={() => void leaderboard.refetch()} />}
        {leaderboard.data?.items.length === 0 && <EmptyState title="No rated games have finished yet">Play a game against another real account to create the first leaderboard entry.</EmptyState>}
        {!!leaderboard.data?.items.length && <div className="table-wrap">
          <table className="table">
            <thead><tr><th>#</th><th>Player</th><th>Rating</th><th>Games</th><th>W</th><th>L</th><th>D</th><th>Record</th></tr></thead>
            <tbody>{leaderboard.data.items.map((entry) => (
              <tr key={entry.userId}>
                <td><strong>{entry.rank}</strong></td>
                <td><Link to={`/profile/${entry.username}`}><Icon name="user" size={14} /> {entry.displayName} <span className="muted">@{entry.username}</span></Link>
                  {entry.countryShared && <span title={countryName(entry.country)}> {countryFlag(entry.country)}</span>}</td>
                <td><strong>{entry.rating}</strong></td><td>{entry.gamesPlayed}</td><td className="positive">{entry.wins}</td><td className="negative">{entry.losses}</td><td>{entry.draws}</td>
                <td>{entry.gamesPlayed ? `${Math.round((entry.wins / entry.gamesPlayed) * 100)}%` : '—'}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>}
      </section>
      <div className="grid-3" style={{ marginTop: '1.5rem' }}>
        <div className="card"><h3><Icon name="shield" size={17} /> Ratings that count</h3><p className="small soft">Your rating moves after every rated game, and the full history is kept so you can see how you got there.</p></div>
        <div className="card"><h3><Icon name="clock" size={17} /> All time controls</h3><p className="small soft">Bullet, blitz, rapid and classical games all count. Aborted and voided games never do.</p></div>
        <div className="card"><h3><Icon name="analysis" size={17} /> Real results only</h3><p className="small soft">Only finished games count. No bots or filler accounts are added to make the table look busy.</p></div>
      </div>
    </div>
  );
}
