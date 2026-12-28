import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { formatMoney, type PlatformStatus, type WalletView } from '@shared/contracts';
import { api, apiUrl, errorMessage } from '../lib/api';
import { SkeletonCards } from '../components/Skeleton';
import { useToast } from '../app/ToastProvider';
import { PageHeader, EmptyState, ErrorState } from '../components/PageHeader';
import { Modal } from '../components/Modal';
import { Icon } from '../components/Icon';
import { MobileMoneyPanel } from '../components/MobileMoneyPanel';

interface LedgerRow { id: string; reference: string; type: string; description: string; status: string; created_at: string; amount_cents: number; metadata?: Record<string, unknown> }
interface RailConfig { enabled: boolean; mode: 'free' | 'test' | 'real' }

type WalletTab = 'deposit' | 'withdraw' | 'history';

/**
 * Plain-English ledger labels. The ledger keeps its machine type on the receipt
 * (audit), but a player should never have to read `settlement_correction`.
 */
const LEDGER_LABELS: Record<string, string> = {
  deposit_credit: 'Deposit',
  stake_reservation: 'Match stake',
  competition_settlement: 'Match payout',
  settlement_correction: 'Adjustment',
  withdrawal_hold: 'Withdrawal pending',
  withdrawal_complete: 'Withdrawal paid',
  test_deposit_credit: 'Test credit',
  test_credit_grant: 'Test credit',
};

export function ledgerLabel(type: string): string {
  return LEDGER_LABELS[type] ?? type.replaceAll('_', ' ').replace(/^./, (c) => c.toUpperCase());
}

export function WalletPage() {
  const [params, setParams] = useSearchParams();
  const initialTab: WalletTab = params.get('tab') === 'deposit' || params.get('tab') === 'withdraw' ? params.get('tab') as WalletTab : 'history';
  const [tab, setTab] = useState<WalletTab>(initialTab);
  const toast = useToast();
  const queryClient = useQueryClient();
  const [filters, setFilters] = useState({ type: '', status: '', from: '', to: '', min: '', max: '' });
  const [filterOpen, setFilterOpen] = useState<boolean | null>(null);
  const [testAmount, setTestAmount] = useState('500');
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<{ transaction: LedgerRow; entries: Array<{ line_no: number; amount_cents: number; owner_type: string; purpose: string }> } | null>(null);

  const status = useQuery({ queryKey: ['platform-status'], queryFn: () => api<PlatformStatus>('/status'), staleTime: 60_000 });
  const wallet = useQuery({ queryKey: ['wallet'], queryFn: () => api<WalletView>('/wallet'), refetchInterval: 30_000 });
  const rail = useQuery({ queryKey: ['manual-mobile-money-config'], queryFn: () => api<RailConfig>('/payments/manual-mobile-money/config') });
  const query = useMemo(() => {
    const p = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) if (value) {
      if (key === 'min') p.set('minCents', String(Math.round(Number(value) * 100)));
      else if (key === 'max') p.set('maxCents', String(Math.round(Number(value) * 100)));
      else p.set(key, value);
    }
    return p.toString();
  }, [filters]);
  const transactions = useQuery({ queryKey: ['wallet-transactions', query], queryFn: () => api<{ items: LedgerRow[] }>(`/wallet/transactions?${query}`) });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['wallet'] });
    void queryClient.invalidateQueries({ queryKey: ['wallet-transactions'] });
    void queryClient.invalidateQueries({ queryKey: ['manual-mobile-money-history'] });
  };

  const grantTestCredits = async () => {
    setBusy(true);
    try {
      await api('/wallet/test-credits', { method: 'POST', body: { amountCents: Number(testAmount) } });
      toast.success('Test credits added', 'These credits have no cash value and cannot be withdrawn.');
      invalidate();
    } catch (error) { toast.error('Could not add test credits', errorMessage(error)); }
    finally { setBusy(false); }
  };

  const openReceipt = async (id: string) => {
    try { setReceipt(await api<typeof receipt>(`/wallet/receipt/${id}`)); }
    catch (error) { toast.error('Receipt unavailable', errorMessage(error)); }
  };

  const selectTab = (next: WalletTab) => {
    setTab(next);
    setParams((current) => {
      const copy = new URLSearchParams(current);
      if (next === 'history') copy.delete('tab'); else copy.set('tab', next);
      return copy;
    }, { replace: true });
  };

  const mode = status.data?.mode ?? 'free';
  const railEnabled = rail.data?.enabled === true;
  const railMode = rail.data?.mode ?? mode;
  const rows = transactions.data?.items ?? [];
  const filtersVisible = filterOpen ?? rows.length >= 5;
  const reserved = wallet.data?.reservedCents ?? 0;
  const pendingIn = wallet.data?.pendingDepositsCents ?? 0;
  const pendingOut = wallet.data?.pendingWithdrawalsCents ?? 0;
  const testFunds = mode === 'test' && status.data?.testFundsEnabled === true;

  const withdrawalBlocker = !railEnabled
    ? 'No withdrawal rail is enabled. The operator has not published a payout number.'
    : railMode === 'free'
      ? 'Withdrawals are closed while the platform runs in free mode.'
      : railMode === 'real' && status.data?.realMoneyEnabled !== true
        ? 'Withdrawals need authorised real-money mode, which is not active.'
        : null;
  const depositBlocker = !railEnabled
    ? 'No deposit rail is enabled. Free chess never needs a wallet.'
    : railMode === 'free'
      ? 'Deposits are closed while the platform runs in free mode.'
      : null;

  return (
    <div className="container">
      <PageHeader eyebrow="Wallet" title="Balance &amp; transactions" description="Every balance and row comes from the authoritative double-entry ledger. Manual mobile-money deposits are credited only after administrator verification."
        actions={<a className="btn btn-sm" href={apiUrl(`/wallet/statement.csv?${query}`)}><Icon name="download" size={15} /> CSV</a>} />

      {mode !== 'real' && <div className="alert wallet-mode-note" style={{ marginBottom: '1rem' }}>
        <strong>{mode === 'test' ? 'Internal test mode.' : 'Real money is disabled.'}</strong>{' '}
        {mode === 'test'
          ? 'Test credits have no cash value and cannot be withdrawn.'
          : (status.data?.realMoneyBlockers.slice(0, 1).join(' ') || 'Paid competitions stay closed until approvals are verified.')} Free chess remains independently usable.
      </div>}

      <section className="card wallet-balance" aria-label="Available balance">
        <div>
          <div className="stat-label">Available balance</div>
          <div className="stat-value wallet-balance-value">{formatMoney(wallet.data?.availableCents ?? 0)}</div>
          <div className="stat-foot">USD · posted ledger entries only</div>
        </div>
        {(reserved !== 0 || pendingIn !== 0 || pendingOut !== 0) && <div className="wallet-balance-pills">
          {reserved !== 0 && <span className="pill pill-muted">{formatMoney(reserved)} reserved</span>}
          {pendingIn !== 0 && <span className="pill pill-muted">{formatMoney(pendingIn)} pending in</span>}
          {pendingOut !== 0 && <span className="pill pill-muted">{formatMoney(pendingOut)} pending out</span>}
        </div>}
      </section>

      <div className="segmented wallet-tabs" role="group" aria-label="Wallet sections">
        {(['deposit', 'withdraw', 'history'] as const).map((key) => (
          <button key={key} aria-pressed={tab === key} onClick={() => selectTab(key)}>
            {key === 'deposit' ? 'Deposit' : key === 'withdraw' ? 'Withdraw' : 'History'}
          </button>
        ))}
      </div>

      {tab === 'deposit' && <div className="stack">
        {depositBlocker
          ? <section className="card" aria-label="Deposit">
              <div className="card-header"><h2 className="card-title">Deposit</h2><span className="pill">Unavailable</span></div>
              <p className="small soft" style={{ marginTop: 0 }}>{depositBlocker}</p>
              <p className="tiny muted" style={{ marginBottom: 0 }}>When a rail is enabled, the operator publishes a number here and credits your wallet only after manual verification.</p>
            </section>
          : <MobileMoneyPanel mode="deposit" />}
        {testFunds && <section className="card">
          <div className="card-header"><h2 className="card-title">Internal test credits</h2><span className="pill pill-accent">No cash value</span></div>
          <div className="row"><input className="input" type="number" min="50" max="10000" step="50" value={testAmount} onChange={(e) => setTestAmount(e.target.value)} aria-label="Test credit cents" />
            <button className="btn btn-sm" onClick={() => void grantTestCredits()} disabled={busy}>Add cents</button></div>
          <p className="tiny muted" style={{ marginBottom: 0 }}>Amount is in USD cents. Credits are ledger entries explicitly labelled as internal test value.</p>
        </section>}
      </div>}

      {tab === 'withdraw' && <div className="stack">
        {withdrawalBlocker
          ? <section className="card" aria-label="Withdraw">
              <div className="card-header"><h2 className="card-title">Withdraw</h2><span className="pill">Unavailable</span></div>
              <p className="small soft" style={{ marginTop: 0 }}>{withdrawalBlocker}</p>
              <p className="tiny muted" style={{ marginBottom: 0 }}>Test credits can never be paid out. In a live rail, funds stay reserved until an administrator confirms the payout.</p>
            </section>
          : <MobileMoneyPanel mode="withdraw" />}
      </div>}

      {tab === 'history' && <div className="wallet-layout">
        <section className="card" aria-label="History">
          <div className="card-header">
            <h2 className="card-title">Transactions</h2>
            <div className="row" style={{ gap: '.4rem' }}>
              <span className="pill">{rows.length} rows</span>
              <button className="btn btn-sm btn-ghost" aria-expanded={filtersVisible} onClick={() => setFilterOpen(!filtersVisible)}>
                <Icon name="filter" size={14} /> Filter
              </button>
            </div>
          </div>
          {filtersVisible && <div className="filter-bar">
            <select className="select" aria-label="Transaction type" value={filters.type} onChange={(e) => setFilters((f) => ({ ...f, type: e.target.value }))}>
              <option value="">All types</option>{Object.entries(LEDGER_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
            <select className="select" aria-label="Transaction status" value={filters.status} onChange={(e) => setFilters((f) => ({ ...f, status: e.target.value }))}>
              <option value="">Any status</option><option value="posted">Posted</option><option value="pending">Pending</option>
            </select>
            <input className="input" type="date" aria-label="From date" value={filters.from} onChange={(e) => setFilters((f) => ({ ...f, from: e.target.value }))} />
            <input className="input" type="date" aria-label="To date" value={filters.to} onChange={(e) => setFilters((f) => ({ ...f, to: e.target.value }))} />
            <input className="input" type="number" min="0" step="0.01" placeholder="Min $" aria-label="Minimum amount" value={filters.min} onChange={(e) => setFilters((f) => ({ ...f, min: e.target.value }))} />
            <input className="input" type="number" min="0" step="0.01" placeholder="Max $" aria-label="Maximum amount" value={filters.max} onChange={(e) => setFilters((f) => ({ ...f, max: e.target.value }))} />
          </div>}
          {transactions.isLoading && <SkeletonCards count={4} height={56} />}
          {transactions.error && <ErrorState message={errorMessage(transactions.error)} retry={() => void transactions.refetch()} />}
          {transactions.isSuccess && rows.length === 0 && <EmptyState title="No transactions match these filters">Deposits, stakes, settlements and withdrawals appear here only after a posted ledger journal.</EmptyState>}
          {!!rows.length && <div className="table-wrap">
            <table className="table"><thead><tr><th>Date</th><th>Type</th><th>Status</th><th className="text-right">Amount</th><th>Receipt</th></tr></thead>
              <tbody>{rows.map((row) => <tr key={row.id}>
                <td><div>{new Date(row.created_at).toLocaleDateString()}</div><div className="tiny muted mono">{String(row.reference).slice(0, 18)}</div></td>
                <td>{ledgerLabel(String(row.type))}<div className="tiny muted">{row.description}</div></td>
                <td><span className={`pill ${row.status === 'posted' ? 'pill-success' : 'pill-accent'}`}>{row.status}</span></td>
                <td className={`text-right mono ${Number(row.amount_cents) >= 0 ? 'positive' : 'negative'}`}>{Number(row.amount_cents) >= 0 ? '+' : ''}{formatMoney(Number(row.amount_cents))}</td>
                <td><button className="btn btn-sm btn-ghost" onClick={() => void openReceipt(row.id)} aria-label={`View receipt ${row.reference}`}><Icon name="receipt" size={15} /> Receipt</button></td>
              </tr>)}</tbody></table>
          </div>}
        </section>
      </div>}

      <Modal open={!!receipt} onClose={() => setReceipt(null)} title="Ledger receipt" footer={<button className="btn" onClick={() => setReceipt(null)}>Close</button>}>
        {receipt && <div className="stack">
          <div className="alert"><strong>{receipt.transaction.reference}</strong><div className="small">{receipt.transaction.description}</div>
            <div className="tiny muted">Ledger type: <span className="mono">{receipt.transaction.type}</span> · status {receipt.transaction.status}</div></div>
          <table className="table"><thead><tr><th>Line</th><th>Account</th><th>Purpose</th><th className="text-right">Delta</th></tr></thead>
            <tbody>{receipt.entries.map((entry) => <tr key={entry.line_no}><td>{entry.line_no}</td><td>{entry.owner_type}</td><td>{entry.purpose}</td><td className={`text-right mono ${entry.amount_cents >= 0 ? 'positive' : 'negative'}`}>{entry.amount_cents >= 0 ? '+' : ''}{formatMoney(entry.amount_cents)}</td></tr>)}</tbody></table>
          <p className="tiny muted" style={{ marginBottom: 0 }}>Posted entries are immutable. Corrections are separate compensating journals.</p>
        </div>}
      </Modal>
    </div>
  );
}
