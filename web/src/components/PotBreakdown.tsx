import { quoteTerms, formatCents, type OperatingMode } from '@shared/contracts';

/**
 * The complete money picture, before anyone commits: what each side puts in,
 * the pot, the platform fee and what the winner actually receives. It is shown
 * even when real money is switched off — a preview is not a dead end, and the
 * numbers come from the same rounding rule the server uses for its quote.
 */
export interface PotBreakdownProps {
  stakeCents: number;
  feeBps?: number;
  mode?: OperatingMode;
  /** Set when the server's quote has already answered (keeps the card exact). */
  terms?: { stakeCents: number; potCents: number; feeCents: number; payoutCents: number; feeBps: number } | null;
  note?: string | null;
}

export function potFigures(stakeCents: number, feeBps = 500) {
  if (stakeCents <= 0) return null;
  const terms = (() => {
    try { return quoteTerms(stakeCents, feeBps); } catch { return null; }
  })();
  if (terms) return { stakeCents, potCents: terms.potCents, feeCents: terms.feeCents, payoutCents: terms.payoutCents, feeBps: terms.feeBps };
  // Outside the allowed ladder (a custom amount while previewing): same formula,
  // so the preview can never disagree with the server by a cent.
  const potCents = stakeCents * 2;
  const feeCents = Number((BigInt(potCents) * BigInt(feeBps) + 5_000n) / 10_000n);
  return { stakeCents, potCents, feeCents, payoutCents: potCents - feeCents, feeBps };
}

export function PotBreakdown({ stakeCents, feeBps = 500, mode = 'free', terms, note }: PotBreakdownProps) {
  const figures = terms
    ? { ...terms }
    : potFigures(stakeCents, feeBps);
  if (!figures) {
    return (
      <div className="pot-card pot-card-free">
        <strong>Free game</strong>
        <span className="tiny muted">No stake, no fee, no funds reserved.</span>
      </div>
    );
  }
  const feePercent = (figures.feeBps / 100).toFixed(figures.feeBps % 100 === 0 ? 0 : 1);
  return (
    <section className="pot-card" aria-label="Pot breakdown">
      <div className="pot-card-head">
        <strong>Pot breakdown</strong>
        <span className={`pill ${mode === 'real' ? 'pill-success' : mode === 'test' ? 'pill-accent' : 'pill-teal'}`}>
          {mode === 'real' ? 'Real money' : mode === 'test' ? 'Demo credits' : 'Preview only'}
        </span>
      </div>
      <div className="pot-rows">
        <div><span>Your stake</span><strong>{formatCents(figures.stakeCents)}</strong></div>
        <div><span>Opponent stake</span><strong>{formatCents(figures.stakeCents)}</strong></div>
        <div><span>Total pot</span><strong>{formatCents(figures.potCents)}</strong></div>
        <div><span>Platform fee ({feePercent}%)</span><strong>−{formatCents(figures.feeCents)}</strong></div>
        <div className="pot-winner"><span>Winner receives</span><strong>{formatCents(figures.payoutCents)}</strong></div>
      </div>
      {note && <p className="tiny muted" style={{ margin: 0 }}>{note}</p>}
    </section>
  );
}
