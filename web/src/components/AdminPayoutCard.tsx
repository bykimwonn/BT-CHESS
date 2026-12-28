import { formatCents } from '@shared/contracts';

/**
 * One pending payout, as the operator needs to read it standing at the till:
 * the exact amount to send, the wallet it goes to, and the arithmetic behind it.
 * The figures are frozen on the request when it was created, so a later tariff
 * edit can never change a payout the operator was already told to send.
 */
export interface PendingPayout {
  id: string;
  username?: string;
  legal_name: string;
  mobile_money_number: string;
  provider: string;
  amount_cents: number;
  net_send_cents?: number | null;
  fee_cents?: number | null;
  payout_reference: string;
  created_at: string;
}

const PROVIDER_LABEL: Record<string, string> = { ecocash: 'EcoCash', innbucks: 'InnBucks' };

/** `+263771234567` → `+263 771234567`, which is how the wallet shows a number. */
export function formatPayoutNumber(number: string): string {
  const trimmed = number.trim();
  return /^\+263\d{9}$/.test(trimmed) ? `${trimmed.slice(0, 4)} ${trimmed.slice(4)}` : trimmed;
}

export function PayoutInstruction({
  payout, onCopy,
}: {
  payout: PendingPayout;
  onCopy: (value: string, label?: string) => void;
}) {
  const net = payout.net_send_cents == null ? payout.amount_cents : Number(payout.net_send_cents);
  const fee = payout.fee_cents == null ? payout.amount_cents - net : Number(payout.fee_cents);
  const provider = PROVIDER_LABEL[String(payout.provider)] ?? String(payout.provider);
  const label = payout.legal_name || payout.username || 'player';
  return (
    <div className="payout-box" data-testid="payout-box">
      <div className="payout-box-line">
        <span className="payout-box-label">SEND EXACTLY</span>
        <strong className="payout-box-amount mono">{formatCents(net)}</strong>
        <button className="btn btn-sm" type="button" onClick={() => onCopy((net / 100).toFixed(2), 'Amount copied')}>
          Copy amount
        </button>
      </div>
      <div className="payout-box-line">
        <span className="payout-box-label">TO</span>
        <strong className="mono">{formatPayoutNumber(String(payout.mobile_money_number))}</strong>
        <span className="tiny muted">({provider} — {label})</span>
        <button className="btn btn-sm" type="button" onClick={() => onCopy(String(payout.mobile_money_number), 'Number copied')}>
          Copy number
        </button>
      </div>
      <p className="tiny muted payout-box-summary" style={{ margin: 0 }}>
        Wallet deducted {formatCents(Number(payout.amount_cents))} · Est. fee {formatCents(fee)} · Total leaving your phone {formatCents(Number(payout.amount_cents))}
      </p>
      <p className="tiny muted" style={{ margin: 0 }}>
        Reference <span className="mono">{String(payout.payout_reference)}</span> · requested {new Date(String(payout.created_at)).toLocaleString()}
      </p>
    </div>
  );
}
