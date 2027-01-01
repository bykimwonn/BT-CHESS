import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import type { EligibilityView, PlatformStatus } from '@shared/contracts';
import { countryName } from '@shared/countries';
import { api } from '../lib/api';
import { useAuth } from '../app/AuthProvider';
import { summarizeMode } from '../lib/platformMode';
import { Icon } from './Icon';

/**
 * Two doors, side by side, staked first: one tap to a stake ladder, one tap to a
 * free board. The staked door never dead-ends — when real money is closed the
 * same door opens the demo-stakes lobby and the real-money gate is explained
 * instead of the button being disabled.
 */
export function ModeChoiceCards({ compact = false }: { compact?: boolean }) {
  const navigate = useNavigate();
  const { user } = useAuth();
  const status = useQuery({ queryKey: ['platform-status'], queryFn: () => api<PlatformStatus>('/status'), staleTime: 60_000 });
  const eligibility = useQuery({ queryKey: ['eligibility'], queryFn: () => api<EligibilityView>('/eligibility'), staleTime: 60_000 });

  const moneyAllowed = !!status.data?.realMoneyEnabled && !!eligibility.data?.moneyMatches.allowed;
  // The platform flag and the viewer's own eligibility are different questions.
  // The hero and this card must never answer the *same* question differently, so
  // both read the platform flag through `summarizeMode` and this card says which
  // of the two is the reason cash is unavailable.
  const platformMoney = summarizeMode(status.data).realMoney;
  const demoStakes = status.data?.mode === 'test';
  const jurisdiction = eligibility.data?.verifiedEligibilityJurisdiction
    ? countryName(eligibility.data.verifiedEligibilityJurisdiction)
    : eligibility.data?.countryOfResidence && eligibility.data.countryOfResidence !== 'ZZ'
      ? `${countryName(eligibility.data.countryOfResidence)} (unverified for money play)`
      : 'No verified jurisdiction';
  const blockers = eligibility.data?.moneyMatches.blockers ?? [];
  const platformBlockers = status.data?.realMoneyBlockers ?? [];

  return (
    <section className={`mode-choice-grid ${compact ? 'mode-choice-compact' : ''}`} aria-label="Choose how to play" data-testid="mode-choice-cards">
      <article className="card mode-card mode-money mode-card-primary">
        <div className="mode-card-head">
          <span className="feature-icon feature-icon-gold"><Icon name="trophy" size={22} /></span>
          <span className={`pill ${moneyAllowed ? 'pill-success' : demoStakes ? 'pill' : 'pill-warning'}`}>
            {moneyAllowed ? 'Real money live' : demoStakes ? 'Demo stakes' : 'Preview only'}
          </span>
        </div>
        <h2>Play for Stakes</h2>
        <p className="soft">
          Head-to-head matches with both stakes held in escrow by the server. You see the pot, the 5% fee
          and the exact winner payout before anyone accepts.
        </p>
        <div className="mode-pot-preview" aria-label="Example pot for a $5 match">
          <span><em>Your stake</em><strong>$5.00</strong></span>
          <span><em>Opponent</em><strong>$5.00</strong></span>
          <span><em>Pot</em><strong>$10.00</strong></span>
          <span><em>Fee 5%</em><strong>$0.50</strong></span>
          <span className="mode-pot-winner"><em>Winner gets</em><strong>$9.50</strong></span>
        </div>
        <ul className="small soft">
          <li><Icon name="check" size={14} /> Stakes from USD $0.50 per player, whole-dollar buttons.</li>
          <li><Icon name="check" size={14} /> Terms you see first: time control, stake, colour and fee.</li>
          <li><Icon name="check" size={14} /> Exactly-once audited settlement; a cancelled match refunds both sides.</li>
        </ul>
        {!moneyAllowed && (
          <div className="alert alert-warning" style={{ padding: '.65rem .8rem' }}>
            <strong>{platformMoney ? 'Verify your account to play for cash.' : 'Cash matches are closed here.'}</strong>
            <div className="tiny muted">
              {platformMoney
                ? `${user ? jurisdiction : 'Sign in to check your verified jurisdiction.'} Cash matches are open on this platform, but joining one needs a verified jurisdiction, age and payment approval.`
                : `${user ? jurisdiction : 'Sign in to check your verified jurisdiction.'} The platform has not enabled cash play yet.`} You can still run the full
              pot arithmetic and play demo stakes now — the API refuses cash play until licensing, age and
              payment approvals are verified.
            </div>
            {blockers.length > 0 || platformBlockers.length > 0 ? (
              <details style={{ marginTop: '.4rem' }}>
                <summary className="tiny">Why real money is unavailable</summary>
                <ul className="tiny" style={{ margin: '.35rem 0 0', paddingLeft: '1.1rem' }}>
                  {[...new Set([...platformBlockers, ...blockers])].slice(0, 5).map((blocker) => <li key={blocker}>{blocker}</li>)}
                </ul>
              </details>
            ) : null}
          </div>
        )}
        <button className="btn btn-primary btn-block btn-stakes" onClick={() => navigate('/play?mode=stakes')}
          data-testid="play-stakes-button">
          <Icon name="trophy" size={17} /> Play for stakes
        </button>
        <button className="btn btn-ghost btn-block" style={{ marginTop: '.4rem' }}
          onClick={() => navigate('/competitions#fee-calculator')}>
          <Icon name="wallet" size={16} /> Open the pot calculator
        </button>
      </article>

      <article className="card mode-card mode-free">
        <div className="mode-card-head">
          <span className="feature-icon"><Icon name="board" size={22} /></span>
          <span className="pill pill-teal">Always available</span>
        </div>
        <h2>Play Free</h2>
        <p className="soft">International chess with no deposit, entry fee, stake or payment method.</p>
        <ul className="small soft">
          <li><Icon name="check" size={14} /> Challenge friends and random opponents worldwide.</li>
          <li><Icon name="check" size={14} /> Casual, rated, tournaments and all time controls.</li>
          <li><Icon name="check" size={14} /> Play immediately — payment services are never required.</li>
        </ul>
        <button className="btn btn-outline btn-block" onClick={() => navigate('/play?mode=free')} data-testid="play-free-button">
          <Icon name="play" size={17} /> Play free
        </button>
        <p className="tiny muted" style={{ marginBottom: 0 }}>
          Free chess is not a trial: it never asks for a wallet, and a free result is rated the same way.
        </p>
      </article>
    </section>
  );
}
