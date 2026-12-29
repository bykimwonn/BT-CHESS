import type { CompetitionTerms, PlatformStatus, ProviderHealth } from '@shared/contracts';
import { formatMoney } from '@shared/contracts';
import { useQuery } from '@tanstack/react-query';
import { useOptionalAuth } from '../app/AuthProvider';
import { api } from '../lib/api';

export interface CompetitionQuote {
  terms: CompetitionTerms | null;
  termsHash: string | null;
  feeBps: number;
  mode: 'free' | 'test' | 'real';
  label: string;
  disclosures: string[];
  allowed: boolean;
  blockers: string[];
}

export function QuoteDisclosure({ quote, showAccept = false, accepted, onAccept }: {
  quote: CompetitionQuote; showAccept?: boolean; accepted?: boolean; onAccept?: (value: boolean) => void;
}) {
  const terms = quote.terms;
  const user = useOptionalAuth()?.user ?? null;
  const blockers = quote.blockers.filter((line) => !(user && line.toLowerCase().includes('sign in before'))
    && !(user && user.country !== 'ZZ' && line.toLowerCase().includes('country is voluntarily withheld')));
  return (
    <div className="quote-box">
      <div className="spread"><strong>{quote.label}</strong><span className="pill">{quote.feeBps / 100}% fee</span></div>
      {terms ? (
        <>
          <div className="quote-row"><span>Each player stakes</span><strong>{formatMoney(terms.stakeCents)}</strong></div>
          <div className="quote-row"><span>Total pot</span><strong>{formatMoney(terms.potCents)}</strong></div>
          <div className="quote-row"><span>Commission ({(terms.feeBps / 100).toFixed(2)}%)</span><strong>{formatMoney(terms.feeCents)}</strong></div>
          <div className="quote-row"><span>Winner receives</span><strong className="accent">{formatMoney(terms.payoutCents)}</strong></div>
          <div className="quote-row"><span>Draw / void</span><strong>Full refund, no fee</strong></div>
        </>
      ) : <p className="small muted">Free game — no stake, pot, fee or payout.</p>}
      <ul className="small soft" style={{ paddingLeft: '1.2rem', margin: '.75rem 0 0' }}>
        {quote.disclosures.map((line) => <li key={line}>{line}</li>)}
      </ul>
      {!quote.allowed && (
        <div className="alert alert-warning" style={{ marginTop: '.75rem' }}>
          <strong>Not available.</strong> {blockers.join(' ')}
        </div>
      )}
      {showAccept && quote.terms && (
        <label className="checkbox" style={{ marginTop: '.75rem' }}>
          <input type="checkbox" checked={!!accepted} onChange={(e) => onAccept?.(e.target.checked)} />
          <span>I have read and accept these exact competition terms, including commission, draw, void, disconnect and dispute rules.</span>
        </label>
      )}
      {quote.termsHash && <div className="tiny muted mono" style={{ marginTop: '.5rem', overflowWrap: 'anywhere' }}>Terms hash: {quote.termsHash}</div>}
    </div>
  );
}

export function CompetitionRules() {
  return (
    <section className="card" id="competition-rules">
      <div className="card-header"><h2 className="card-title">Competition rules</h2><span className="pill">Simplified</span></div>
      <div className="grid-2">
        <div>
          <h3>Before the game</h3>
          <ul className="small soft">
            <li>Both players see the same stake, fee and payout before accepting.</li>
            <li>Both stakes are held when the game starts. You cannot enter without the funds available.</li>
            <li>If the numbers change between your quote and your acceptance, the old quote is refused rather than silently applied.</li>
          </ul>
          <h3>During the game</h3>
          <ul className="small soft">
            <li>UniChess keeps the board, clocks, move order, ratings and result.</li>
            <li>Every move is checked in turn, so a repeated or out-of-date move cannot sneak through.</li>
            <li>If you disconnect, come back and the game is waiting. After 90 seconds away while your opponent stays, they may claim the win; if neither returns, the game is voided.</li>
          </ul>
        </div>
        <div>
          <h3>Results and money</h3>
          <ul className="small soft">
            <li>A win pays the winner the pot minus the 5% fee, exactly as shown before the game.</li>
            <li>Draws and aborted games return both stakes with no fee.</li>
            <li>Every movement is recorded against your wallet, and a mistake is corrected visibly rather than quietly.</li>
            <li>An open dispute or match review blocks settlement until a human administrator resolves it.</li>
          </ul>
          <h3>Player protections</h3>
          <ul className="small soft">
            <li>18+ age verification, email verification and responsible-play limits are required for real-money play.</li>
            <li>Resembling an engine suggestion never triggers an automatic ban or confiscation.</li>
            <li>Self-exclusion, daily deposit/stake limits and cooling-off controls are available.</li>
          </ul>
        </div>
      </div>
    </section>
  );
}
