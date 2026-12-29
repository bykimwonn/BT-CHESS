import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  formatCents, formatStakeCents, type ChallengeView, type WalletView,
} from '@shared/contracts';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../app/AuthProvider';
import { useToast } from '../app/ToastProvider';
import { Icon } from './Icon';
import { Modal } from './Modal';
import { QuoteDisclosure, type CompetitionQuote } from './Competition';

/**
 * The live feed of posted challenges. It is the only place a player accepts
 * someone else's game, on the dashboard and in the lobby alike, so the balance
 * and terms rules are enforced in exactly one implementation:
 *
 * - free challenges accept in one tap;
 * - staked challenges need the server's exact terms hash and enough available
 *   balance, and when the balance is short the row offers "Deposit to join"
 *   instead of a button that would fail with a server error.
 */

const SPEEDS = [
  { value: '', label: 'All speeds' },
  { value: 'bullet', label: 'Bullet' },
  { value: 'blitz', label: 'Blitz' },
  { value: 'rapid', label: 'Rapid' },
  { value: 'classical', label: 'Classical' },
] as const;

function payoutFor(challenge: ChallengeView): number | null {
  if (challenge.stakeCents <= 0) return null;
  if (challenge.terms) return challenge.terms.payoutCents;
  // Same rounding rule the server quotes with; only used before a quote exists.
  const pot = challenge.stakeCents * 2;
  const fee = Number((BigInt(pot) * 500n + 5_000n) / 10_000n);
  return pot - fee;
}

export function OpenChallenges({
  compact = false,
  showFilters = false,
  limit,
  heading = 'Open challenges',
}: {
  compact?: boolean;
  showFilters?: boolean;
  limit?: number;
  heading?: string;
}) {
  const { user } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [search, setSearch] = useState('');
  const [speed, setSpeed] = useState<string>('');
  const [stakeFilter, setStakeFilter] = useState<'all' | 'free' | 'staked'>('all');
  const [accepting, setAccepting] = useState<ChallengeView | null>(null);
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const pageSize = limit ?? (compact ? 6 : 40);
  const params = new URLSearchParams();
  params.set('kind', 'open');
  params.set('limit', String(pageSize));
  if (search) params.set('search', search);
  if (speed) params.set('timeCategory', speed);
  if (stakeFilter === 'free') params.set('stakeCents', '0');

  const challenges = useQuery({
    queryKey: ['challenges', params.toString()],
    queryFn: () => api<{ items: ChallengeView[]; total: number }>(`/challenges?${params.toString()}`),
    refetchInterval: 8_000,
  });

  const wallet = useQuery({
    queryKey: ['wallet'],
    queryFn: () => api<WalletView>('/wallet'),
    enabled: Boolean(user),
    staleTime: 20_000,
  });
  const available = wallet.data?.availableCents;

  const acceptQuote = useQuery({
    queryKey: ['accept-quote', accepting?.id],
    queryFn: () => api<CompetitionQuote>('/competitions/quote', {
      method: 'POST',
      body: {
        context: 'challenge', kind: accepting!.kind,
        opponentUsername: accepting!.opponent?.username,
        timeControl: accepting!.timeControl,
        stakeCents: accepting!.stakeCents,
        ratingRange: Math.max(accepting!.ratingMax - accepting!.creator.rating, accepting!.creator.rating - accepting!.ratingMin),
      },
    }),
    enabled: !!accepting && accepting.stakeCents > 0,
  });

  const items = useMemo(() => {
    const all = challenges.data?.items ?? [];
    return stakeFilter === 'staked' ? all.filter((challenge) => challenge.stakeCents > 0) : all;
  }, [challenges.data, stakeFilter]);

  /** Both seats are marked online by the server once the game exists. */
  const openGame = async (gameId: string) => {
    await api(`/games/${gameId}/presence`, { method: 'POST', body: {} }).catch(() => undefined);
    navigate(`/game/${gameId}`);
  };

  const accept = async (challenge: ChallengeView, termsHash?: string | null) => {
    if (!user) {
      navigate(`/auth?next=${encodeURIComponent('/play')}`);
      return;
    }
    if (challenge.stakeCents > 0 && !termsHash) {
      toast.error('Accept the terms', 'Both players must accept the same match terms.');
      return;
    }
    setBusy(true);
    try {
      const result = await api<{ gameId: string }>(`/challenges/${challenge.id}/accept`, {
        method: 'POST',
        body: { acceptedTermsHash: termsHash },
      });
      setAccepting(null);
      toast.success('Challenge accepted', 'Opening the game board.');
      void queryClient.invalidateQueries({ queryKey: ['challenges'] });
      await openGame(result.gameId);
    } catch (error) {
      toast.error('Could not accept the challenge', errorMessage(error));
    } finally { setBusy(false); }
  };

  /** Withdraw an unaccepted challenge of my own; the lobby updates immediately. */
  const cancel = async (challenge: ChallengeView) => {
    setCancelling(challenge.id);
    try {
      await api(`/challenges/${challenge.id}`, { method: 'DELETE' });
      toast.success('Challenge cancelled', 'It is gone from the lobby and any reserved stake is back in your wallet.');
      void queryClient.invalidateQueries({ queryKey: ['challenges'] });
      void queryClient.invalidateQueries({ queryKey: ['open-challenges'] });
      void queryClient.invalidateQueries({ queryKey: ['wallet'] });
    } catch (error) {
      toast.error('Could not cancel the challenge', errorMessage(error));
    } finally { setCancelling(null); }
  };

  const copyInvite = async (challenge: ChallengeView) => {
    const link = challenge.inviteUrl ?? `${window.location.origin}/challenge/${challenge.id}`;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(challenge.id);
      window.setTimeout(() => setCopied((current) => current === challenge.id ? null : current), 2_000);
      toast.success('Invite link copied', 'Send it to the player you want to face.');
    } catch {
      toast.error('Could not copy the link', 'Copy it from the address bar of the challenge page.');
    }
  };

  const rowBalanceBlocked = (challenge: ChallengeView) => {
    if (!user || challenge.stakeCents <= 0) return false;
    return available !== undefined && available < challenge.stakeCents;
  };

  return (
    <section className="card open-challenges" data-testid="open-challenges">
      <div className="card-header">
        <div>
          <h2 className="card-title">{heading}</h2>
          <p className="card-subtitle">
            {challenges.data
              ? `${challenges.data.total} live challenge${challenges.data.total === 1 ? '' : 's'} from signed-in players.`
              : 'Reading the lobby…'}
          </p>
        </div>
        <button className="btn btn-sm" onClick={() => void challenges.refetch()} aria-label="Refresh open challenges">
          <Icon name="refresh" size={15} /> Refresh
        </button>
      </div>

      {showFilters && (
        <div className="filter-bar">
          <div className="segmented" role="group" aria-label="Stake filter">
            {([['all', 'All'], ['free', 'Free'], ['staked', 'Staked']] as const).map(([key, label]) => (
              <button key={key} type="button" aria-pressed={stakeFilter === key} onClick={() => setStakeFilter(key)}>{label}</button>
            ))}
          </div>
          <label className="sr-only" htmlFor="challenge-speed">Speed</label>
          <select id="challenge-speed" className="select" value={speed} onChange={(event) => setSpeed(event.target.value)}>
            {SPEEDS.map((entry) => <option key={entry.value} value={entry.value}>{entry.label}</option>)}
          </select>
          <label className="sr-only" htmlFor="challenge-search">Search by username</label>
          <input id="challenge-search" className="input" placeholder="Search player…" value={search}
            onChange={(event) => setSearch(event.target.value)} />
        </div>
      )}

      {challenges.isLoading && !challenges.data && (
        <div className="empty-state"><span className="loading" /> Loading live challenges…</div>
      )}
      {challenges.error && (
        <div className="empty-state">
          <span>The lobby could not be read: {errorMessage(challenges.error)}</span>
          <button className="btn btn-sm" onClick={() => void challenges.refetch()}>Try again</button>
        </div>
      )}
      {challenges.data && items.length === 0 && (
        <div className="empty-state">
          {user
            ? 'No open challenges match this view. Post one — it appears here for everyone eligible.'
            : 'No open challenges right now. Sign in to post the first one.'}
        </div>
      )}

      <div className="challenge-feed">
        {items.map((challenge) => {
          const mine = challenge.creator.id === user?.id;
          const payout = payoutFor(challenge);
          const blocked = rowBalanceBlocked(challenge);
          return (
            <article className="challenge-row" key={challenge.id} data-testid="challenge-row">
              <div className="challenge-row-main">
                <div className="challenge-row-who">
                  <Link to={`/challenge/${challenge.id}`} className="challenge-row-name">
                    @{challenge.creator.username}
                  </Link>
                  <span className="tiny muted">({challenge.creator.rating})</span>
                  <span className={`pill ${challenge.rated ? 'pill-teal' : ''}`}>{challenge.rated ? 'Rated' : 'Casual'}</span>
                </div>
                <div className="challenge-row-meta">
                  <span className="pill">
                    <Icon name="clock" size={13} /> {Math.round(challenge.timeControl.baseMs / 60_000)}+{challenge.timeControl.incrementMs / 1000}
                  </span>
                  <span className={`pill ${challenge.stakeCents > 0 ? 'pill-accent' : ''}`}>
                    {challenge.stakeCents > 0
                      ? <>{formatStakeCents(challenge.stakeCents)} each · winner {formatCents(payout ?? 0)}</>
                      : 'Free'}
                  </span>
                </div>
              </div>
              <div className="challenge-row-actions">
                {mine ? (
                  <div className="row" style={{ gap: '.35rem', flexWrap: 'wrap' }}>
                    <button className="btn btn-sm btn-danger-outline" type="button" disabled={cancelling === challenge.id}
                      onClick={() => void cancel(challenge)} title="Withdraw this challenge from the lobby">
                      {cancelling === challenge.id ? <span className="loading" /> : <Icon name="close" size={14} />} Cancel
                    </button>
                    <button className="btn btn-sm" type="button" onClick={() => void copyInvite(challenge)}>
                      <Icon name={copied === challenge.id ? 'check' : 'link'} size={14} /> {copied === challenge.id ? 'Copied' : 'Copy link'}
                    </button>
                  </div>
                ) : !user ? (
                  <Link className="btn btn-sm btn-primary" to={`/auth?next=${encodeURIComponent('/play')}`}>Sign in to accept</Link>
                ) : blocked ? (
                  <Link className="btn btn-sm" to="/wallet" title={`Balance covers ${formatCents(available ?? 0)}`}>
                    <Icon name="wallet" size={14} /> Deposit to join
                  </Link>
                ) : (
                  <button className="btn btn-sm btn-primary"
                    onClick={() => {
                      if (challenge.stakeCents === 0) void accept(challenge);
                      else { setAccepting(challenge); setTermsAccepted(false); }
                    }}
                    disabled={busy}>
                    Accept
                  </button>
                )}
              </div>
            </article>
          );
        })}
      </div>

      <Modal open={!!accepting} onClose={() => setAccepting(null)} title="Accept challenge" footer={<>
        <button className="btn" onClick={() => setAccepting(null)}>Cancel</button>
        <button className="btn btn-primary" onClick={() => void accept(accepting!, acceptQuote.data?.termsHash)}
          disabled={busy || !acceptQuote.data?.termsHash || !termsAccepted || !acceptQuote.data?.allowed}>
          {busy ? <span className="loading" /> : 'Accept and play'}
        </button>
      </>}>
        {accepting && (
          <div className="stack">
            <p style={{ margin: 0 }}>
              <strong>@{accepting.creator.username}</strong> ({accepting.creator.rating}) ·{' '}
              {Math.round(accepting.timeControl.baseMs / 60_000)}+{accepting.timeControl.incrementMs / 1000} ·{' '}
              {accepting.rated ? 'Rated' : 'Casual'} ·{' '}
              {accepting.stakeCents > 0 ? `${formatStakeCents(accepting.stakeCents)} stake` : 'Free game'}
            </p>
            {accepting.stakeCents > 0 && acceptQuote.data && (
              <QuoteDisclosure quote={acceptQuote.data} showAccept accepted={termsAccepted} onAccept={setTermsAccepted} />
            )}
            {accepting.stakeCents > 0 && acceptQuote.isLoading && <span className="loading" />}
            <p className="tiny muted" style={{ margin: 0 }}>
              Your session authenticates this action. Stakes are reserved atomically the moment you accept.
            </p>
          </div>
        )}
      </Modal>
    </section>
  );
}
