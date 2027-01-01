import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { formatCents, type ChallengeView } from '@shared/contracts';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../app/AuthProvider';
import { useToast } from '../app/ToastProvider';
import { PageHeader, ErrorState } from '../components/PageHeader';
import { QuoteDisclosure, type CompetitionQuote } from '../components/Competition';
import { PotBreakdown } from '../components/PotBreakdown';
import { Icon } from '../components/Icon';

/**
 * A share link gets pasted into a sentence, and the sentence's full stop comes
 * with it: `/c/AbC123.` used to answer "Invite not found" for a link that was
 * perfectly good. No token or id ends in punctuation, so it is stripped before the
 * lookup — and the address bar is rewritten so a refresh, a re-share or the
 * sign-in return trip all point at the clean URL.
 */
function cleanCode(raw: string): string {
  return raw.trim().replace(/[.,;:!?)\]}>'"”’]+$/, '').replace(/\/+$/, '');
}

export function ChallengePage() {
  const params = useParams();
  // `/c/<token>` is the short share form; both routes land on this page.
  const rawCode = params.idOrToken ?? params.code ?? '';
  const idOrToken = cleanCode(rawCode);
  const isToken = idOrToken.length > 30;
  const location = useLocation();

  const { user } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  // Keep what is shown, copied and bookmarked equal to what was looked up.
  useEffect(() => {
    if (!rawCode || rawCode === idOrToken) return;
    navigate(location.pathname.replace(encodeURIComponent(rawCode), idOrToken), { replace: true });
  }, [rawCode, idOrToken, location.pathname, navigate]);
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);

  const challenge = useQuery({
    queryKey: ['challenge', idOrToken],
    queryFn: () => api<ChallengeView>(isToken ? `/invites/${encodeURIComponent(idOrToken)}` : `/challenges/${idOrToken}`),
    retry: false,
  });
  const quote = useQuery({
    queryKey: ['challenge-quote', idOrToken, challenge.data?.stakeCents],
    queryFn: () => api<CompetitionQuote>('/competitions/quote', { method: 'POST', body: {
      context: 'challenge', kind: challenge!.data!.kind,
      opponentUsername: challenge!.data!.opponent?.username,
      timeControl: challenge!.data!.timeControl,
      stakeCents: challenge!.data!.stakeCents,
      ratingRange: Math.max(challenge!.data!.ratingMax - challenge!.data!.creator.rating, challenge!.data!.creator.rating - challenge!.data!.ratingMin),
    } }),
    enabled: !!challenge.data && challenge.data.stakeCents > 0,
  });

  const [berserkConsent, setBerserkConsent] = useState(false);
  const accept = async () => {
    if (!challenge.data) return;
    // Return to exactly the link the friend was sent, so the short URL survives sign-in.
    if (!user) { navigate(`/auth?next=${encodeURIComponent(location.pathname)}`); return; }
    if (challenge.data.stakeCents > 0 && (!accepted || !quote.data?.termsHash)) {
      toast.error('Accept the terms', 'Review and accept the match terms before entering.');
      return;
    }
    setBusy(true);
    try {
      const result = await api<{ gameId: string }>(`/challenges/${challenge.data.id}/accept`, {
        method: 'POST',
        body: {
          acceptedTermsHash: quote.data?.termsHash ?? undefined,
          inviteToken: isToken ? idOrToken : undefined,
          berserkConsent: challenge.data.allowBerserk ? berserkConsent : undefined,
        },
      });
      navigate(`/game/${result.gameId}`);
    } catch (error) { toast.error('Could not accept challenge', errorMessage(error)); }
    finally { setBusy(false); }
  };

  return (
    <div className="container-narrow">
      <PageHeader eyebrow="Challenge" title={isToken ? 'Private invitation' : 'Challenge details'} description="The server verifies this invitation, your session, rating range, competition terms and available funds before a game can start." />
      {challenge.isLoading && <div className="card"><span className="loading" /> Verifying invitation…</div>}
      {challenge.error && <ErrorState message={errorMessage(challenge.error)} retry={() => void challenge.refetch()} />}
      {challenge.data && <div className="stack">
        {/* Match contract: the one card that answers "what am I agreeing to?" */}
        <section className={`card match-contract${challenge.data.stakeCents > 0 ? ' match-contract-staked' : ''}`}>
          <div className="match-contract-head">
            <div>
              <span className="pill pill-accent">{challenge.data.kind} challenge</span>
              <h2 style={{ margin: '.6rem 0 .2rem' }}>{challenge.data.creator.username} is waiting</h2>
              <p className="soft" style={{ margin: 0 }}>
                Rating {challenge.data.creator.rating} · {challenge.data.timeControl.category} ·{' '}
                {Math.round(challenge.data.timeControl.baseMs / 60000)} min + {challenge.data.timeControl.incrementMs / 1000}s
              </p>
            </div>
            <div className="match-contract-stake">
              <span className="stat-label">{challenge.data.stakeCents > 0 ? 'Stake each' : 'Entry'}</span>
              <span className="match-contract-amount">
                {challenge.data.stakeCents === 0 ? 'Free' : formatCents(challenge.data.stakeCents)}
              </span>
              {challenge.data.stakeCents > 0 && quote.data?.terms && (
                <span className="tiny muted">Winner receives {formatCents(quote.data.terms.payoutCents)}</span>
              )}
            </div>
          </div>
          <div className="row-wrap" style={{ marginTop: '.9rem' }}>
            <span className="pill">Rating {challenge.data.ratingMin}–{challenge.data.ratingMax}</span>
            <span className="pill">Expires {new Date(challenge.data.expiresAt).toLocaleString()}</span>
            {challenge.data.opponent && <span className="pill">For {challenge.data.opponent.username}</span>}
            {challenge.data.creatorColor && challenge.data.creatorColor !== 'random'
              ? <span className="pill">Host plays {challenge.data.creatorColor}</span>
              : <span className="pill">Random colours</span>}
          </div>
          {challenge.data.stakeCents > 0 && (
            <div style={{ marginTop: '.9rem' }}>
              <PotBreakdown
                stakeCents={challenge.data.stakeCents}
                feeBps={quote.data?.feeBps ?? 500}
                mode={quote.data?.mode ?? 'free'}
                terms={quote.data?.terms ?? null}
                note={quote.data?.label ?? null}
              />
            </div>
          )}
        </section>

        {challenge.data.stakeCents > 0 && quote.data && <QuoteDisclosure quote={quote.data} showAccept={!!user} accepted={accepted} onAccept={setAccepted} />}
        {challenge.data.stakeCents > 0 && quote.isLoading && <div className="card"><span className="loading" /> Fetching exact server quote…</div>}
        {challenge.data.stakeCents === 0 && <div className="alert alert-success"><strong>Free chess.</strong> No funds are reserved and no commission is charged.</div>}
        {challenge.data.stakeCents > 0 && challenge.data.allowBerserk && (
          <div className="card">
            <div className="card-header"><h2 className="card-title">Money Berserk (optional)</h2><span className="pill">{formatCents(30)} reserve</span></div>
            <p className="small soft">
              The host offered it. If you both agree, either player may activate before their first move.
              The reserve is returned in full after the game; only the agreed transfer moves — 30¢ if the
              berserker wins, 5¢ on a draw, 10¢ if the berserker loses. Decline and nothing changes.
            </p>
            <label className="checkbox">
              <input type="checkbox" checked={berserkConsent} onChange={(e) => setBerserkConsent(e.target.checked)} />
              I agree to Money Berserk in this game
            </label>
          </div>
        )}

        <div className="card">
          {!user && (
            <div className="alert alert-warning">
              <strong>Sign in to accept.</strong> Your session, rating range and funds are verified server-side,
              then you come straight back to this contract.
              <div style={{ marginTop: '.4rem' }}>
                <Link to={`/auth?next=${encodeURIComponent(location.pathname)}`}>Sign in or create an account</Link>
              </div>
            </div>
          )}
          {user && challenge.data.creator.id === user.id && <div className="alert">This is your own challenge. Share the invitation or wait for another real player to accept it.</div>}
          <button className="btn btn-primary btn-block" onClick={() => void accept()} disabled={busy || (!!user && challenge.data.creator.id === user.id)}>
            {busy ? <span className="loading" /> : <Icon name="play" size={17} />}{' '}
            {!user ? 'Sign in to accept'
              : challenge.data.stakeCents > 0 ? `Accept stake & play · ${formatCents(challenge.data.stakeCents)}`
                : 'Accept & play'}
          </button>
          <p className="tiny muted" style={{ marginBottom: 0, marginTop: '.6rem' }}>Confirm the terms to start. The game begins as soon as both sides are settled.</p>
        </div>
      </div>}
    </div>
  );
}
