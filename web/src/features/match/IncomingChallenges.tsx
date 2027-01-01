import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ChallengeView } from '@shared/contracts';
import { api, errorMessage } from '../../lib/api';
import { useAuth } from '../../app/AuthProvider';
import { useToast } from '../../app/ToastProvider';
import { Icon } from '../../components/Icon';

/**
 * Invitations waiting for an answer.
 *
 * The list is server state, not client state: it is re-read on mount, on focus
 * and every few seconds, so a refresh, a dropped connection or a tab that was
 * asleep all recover to the same answer. There is nothing to "restore".
 */

const INBOX_KEY = ['incoming-challenges'];
const REFETCH_MS = 8_000;

export function useIncomingChallenges() {
  const { user } = useAuth();
  return useQuery({
    queryKey: INBOX_KEY,
    queryFn: () => api<{ items: ChallengeView[]; count: number }>('/challenges/incoming'),
    enabled: Boolean(user),
    refetchInterval: REFETCH_MS,
    refetchOnWindowFocus: true,
    staleTime: 2_000,
  });
}

function controlText(challenge: ChallengeView): string {
  const minutes = Math.round(challenge.timeControl.baseMs / 60_000);
  return `${minutes}+${challenge.timeControl.incrementMs / 1_000}`;
}

export function IncomingChallenges({ compact = false }: { compact?: boolean }) {
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const inbox = useIncomingChallenges();
  const [busyId, setBusyId] = useState<string | null>(null);

  if (!inbox.data?.items.length) return null;

  const accept = async (challenge: ChallengeView) => {
    setBusyId(challenge.id);
    try {
      const result = await api<{ gameId: string }>(`/challenges/${challenge.id}/accept`, { method: 'POST', body: {} });
      void queryClient.invalidateQueries({ queryKey: INBOX_KEY });
      navigate(`/game/${result.gameId}`);
    } catch (failure) {
      toast.error('Could not accept', errorMessage(failure));
      void queryClient.invalidateQueries({ queryKey: INBOX_KEY });
    } finally {
      setBusyId(null);
    }
  };

  const decline = async (challenge: ChallengeView) => {
    setBusyId(challenge.id);
    try {
      await api(`/challenges/${challenge.id}/decline`, { method: 'POST', body: {} });
      toast.info('Invitation declined', `${challenge.creator.username} was told you cannot play now.`);
      void queryClient.invalidateQueries({ queryKey: INBOX_KEY });
    } catch (failure) {
      toast.error('Could not decline', errorMessage(failure));
      void queryClient.invalidateQueries({ queryKey: INBOX_KEY });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className={`card incoming-challenges${compact ? ' compact' : ''}`} aria-live="polite" data-testid="incoming-challenges">
      <div className="card-header">
        <h2 className="card-title">
          <Icon name="user" size={16} /> Invitations
        </h2>
        <span className="pill pill-accent">{inbox.data.count}</span>
      </div>
      <ul className="incoming-list">
        {inbox.data.items.map((challenge) => (
          <li key={challenge.id} className="incoming-item">
            <div>
              <strong>{challenge.creator.username}</strong>
              <span className="tiny muted"> wants to play {controlText(challenge)} · {challenge.rated ? 'Rated' : 'Casual'}</span>
              <div className="tiny muted">Expires {new Date(challenge.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div>
            </div>
            <div className="row" style={{ gap: '.35rem' }}>
              <button className="btn btn-sm btn-primary" disabled={busyId === challenge.id} onClick={() => void accept(challenge)}>
                {busyId === challenge.id ? <span className="loading" /> : 'Accept'}
              </button>
              <button className="btn btn-sm btn-ghost" disabled={busyId === challenge.id} onClick={() => void decline(challenge)}>
                Decline
              </button>
            </div>
          </li>
        ))}
      </ul>
      {!compact && <p className="tiny muted" style={{ margin: '.4rem 0 0' }}>
        Invitations last five minutes. <Link to="/settings#privacy">Turn them off</Link> if you would rather not be asked.
      </p>}
    </section>
  );
}

/** The header badge: a count that opens the lobby, and nothing to dismiss. */
export function ChallengeInboxBadge() {
  const inbox = useIncomingChallenges();
  const count = inbox.data?.count ?? 0;
  if (!count) return null;
  return (
    <Link className="btn btn-sm btn-accent challenge-badge" to="/play#invitations" aria-label={`${count} invitations waiting`}>
      <Icon name="user" size={15} /> {count}
    </Link>
  );
}
