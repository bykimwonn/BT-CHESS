import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { useAuth } from '../app/AuthProvider';
import { PageHeader } from '../components/PageHeader';
import { Icon } from '../components/Icon';
import { api, transientReadRetry } from '../lib/api';
import type { LadderView } from '@shared/bots';

/**
 * The bot ladder.
 *
 * Twenty opponents, one door at a time: level 1 is always open, a win opens the
 * next, and a crown is kept for good. Everything here is a trophy — no rating,
 * no money, no tournament entry — because a bot's moves come from the player's
 * own browser and can never be proven.
 */

const STATE_LABEL: Record<string, string> = { crowned: 'Crowned', unlocked: 'Ready', locked: 'Locked' };

export function BotsPage() {
  const { user } = useAuth();
  const ladder = useQuery({
    queryKey: ['bot-ladder', user?.id ?? 'guest'],
    queryFn: () => api<LadderView>('/bots'),
    staleTime: 30_000,
    ...transientReadRetry,
  });

  const data = ladder.data;
  const progress = data ? Math.round((data.defeated / data.total) * 100) : 0;

  return (
    <div className="container">
      <PageHeader
        eyebrow="Practice"
        title="Bot ladder"
        description="Twenty bots, from a beginner that gives pieces away to one that does not. Beat one to unlock the next and keep the crown."
      />

      {data && (
        <section className="card ladder-progress" aria-label="Ladder progress">
          <div className="spread">
            <div>
              <strong>{data.defeated} of {data.total} bots defeated</strong>
              <p className="tiny muted" style={{ margin: '.2rem 0 0' }}>
                {data.nextLevel ? `Next up: Level ${data.nextLevel}.` : 'Every bot is crowned.'}
              </p>
            </div>
            <span className="pill gold">{data.defeated}/{data.total} crowns</span>
          </div>
          <div className="progress-track" role="img" aria-label={`${progress}% of the ladder crowned`}>
            <span style={{ width: `${progress}%` }} />
          </div>
        </section>
      )}

      {!user && (
        <div className="alert alert-info">
          <strong>Sign in to start the ladder.</strong>
          <div className="small">You can look at every bot now; crowns are saved to your account.</div>
          <Link className="btn btn-primary btn-sm" style={{ marginTop: '.5rem' }} to="/auth?next=/bots">Sign in</Link>
        </div>
      )}

      {ladder.isLoading && <div className="card"><span className="loading" /> Loading the ladder…</div>}
      {ladder.isError && (
        <div className="alert alert-danger">
          <strong>The ladder could not load.</strong>
          <div className="small">Check your connection and try again.</div>
          <button className="btn btn-sm" style={{ marginTop: '.5rem' }} onClick={() => void ladder.refetch()}>Try again</button>
        </div>
      )}

      <div className="bot-grid">
        {(data?.bots ?? []).map((bot) => {
          const locked = bot.state === 'locked';
          const crowned = bot.state === 'crowned';
          return (
            <article
              key={bot.id}
              className={`card bot-card ${locked ? 'is-locked' : ''} ${crowned ? 'is-crowned' : ''}`}
              data-testid={`bot-${bot.id}`}
            >
              <div className="bot-avatar" aria-hidden="true">{locked ? '🔒' : bot.avatar}</div>
              <div className="bot-body">
                <div className="spread">
                  <strong>{bot.name}</strong>
                  <span className={`pill ${crowned ? 'gold' : locked ? '' : 'accent'}`}>
                    {crowned ? '👑 ' : ''}{STATE_LABEL[bot.state] ?? bot.state}
                  </span>
                </div>
                <div className="tiny muted">Level {bot.level} · {bot.style} · sees {bot.think}</div>
                <p className="small soft" style={{ margin: '.35rem 0 .55rem' }}>{bot.description}</p>
                {locked ? (
                  <span className="tiny muted">Beat Level {bot.level - 1} to unlock.</span>
                ) : (
                  <Link className="btn btn-sm btn-primary" to={`/bots/${bot.id}`}>
                    <Icon name="play" size={14} /> {crowned ? 'Play again' : 'Play'}
                  </Link>
                )}
              </div>
            </article>
          );
        })}
      </div>

      <p className="tiny muted" style={{ marginTop: '1.25rem' }}>
        Bots are clearly marked and always play against you in your own browser. Their games never affect ratings,
        money, tournaments or prizes — a bot result is a trophy, nothing else. Level numbers are the ladder order, not
        measured ratings.
      </p>
    </div>
  );
}
