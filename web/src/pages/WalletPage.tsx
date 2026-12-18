import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { formatMoney, type PlatformStatus, type WalletView } from '@shared/contracts';
import { api, apiUrl, errorMessage } from '../lib/api';
import { useToast } from '../app/ToastProvider';
import { PageHeader, EmptyState, ErrorState } from '../components/PageHeader';
import { Modal } from '../components/Modal';
import { Icon } from '../components/Icon';
import { MobileMoneyPanel } from '../components/MobileMoneyPanel';

interface LedgerRow { id: string; reference: string; type: string; description: string; status: string; created_at: string; amount_cents: number; metadata?: Record<string, unknown> }

export function WalletPage() {
  const [params] = useSearchParams();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [filters, setFilters] = useState({ type: '', status: '', from: '', to: '', min: '', max: '' });
  const [testAmount, setTestAmount] = useState('500');
  const [voucher, setVoucher] = useState({ code: '', reference: '' });
  const [cashOut, setCashOut] = useState({ amount: '20', agentCode: '' });
  const [issuedCode, setIssuedCode] = useState<{ code: string; amountCents: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<{ transaction: LedgerRow; entries: Array<{ line_no: number; amount_cents: number; owner_type: string; purpose: string }> } | null>(null);

  const status = useQuery({ queryKey: ['platform-status'], queryFn: () => api<PlatformStatus>('/status'), staleTime: 60_000 });
  const wallet = useQuery({ queryKey: ['wallet'], queryFn: () => api<WalletView>('/wallet'), refetchInterval: 30_000 });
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
  const vouchers = useQuery({ queryKey: ['wallet-vouchers'], queryFn: () => api<{ items: Array<Record<string, any>> }>('/wallet/vouchers') });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['wallet'] });
    void queryClient.invalidateQueries({ queryKey: ['wallet-transactions'] });
    void queryClient.invalidateQueries({ queryKey: ['wallet-vouchers'] });
  };

  const redeemVoucher = async () => {
    setBusy(true);
    try {
      const result = await api<Record<string, any>>('/wallet/vouchers/redeem', { method: 'POST', body: { code: voucher.code, reference: voucher.reference || undefined } });
      toast.success('Cash voucher redeemed', `${formatMoney(Number(result.amountCents ?? 0))} was credited by agent ${String(result.agentCode ?? '')}.`);
      setVoucher({ code: '', reference: '' });
      invalidate();
    } catch (error) { toast.error('Voucher could not be redeemed', errorMessage(error)); }
    finally { setBusy(false); }
  };

  const requestCashOut = async () => {
    setBusy(true);
    try {
      const result = await api<{ code: string; voucher: Record<string, any> }>('/wallet/cash-out', { method: 'POST', body: {
        amountCents: Math.round(Number(cashOut.amount) * 100),
        agentCode: cashOut.agentCode.trim().toUpperCase(),
      } });
      setIssuedCode({ code: result.code, amountCents: Number(result.voucher?.amountCents ?? 0) });
      toast.info('Cash-out code issued', 'Take this code and your ID to the agent. The funds stay reserved until the agent pays you.');
      invalidate();
    } catch (error) { toast.error('Cash-out could not start', errorMessage(error)); }
    finally { setBusy(false); }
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

  return (
    <div className="container">
      <PageHeader eyebrow="Wallet" title="Your balance &amp; transactions" description="All balances, reservations and transaction rows come from the authoritative double-entry ledger. Manual mobile-money deposits are credited only after administrator verification."
        actions={<a className="btn btn-sm" href={apiUrl(`/wallet/statement.csv?${query}`)}><Icon name="download" size={15} /> Download CSV</a>} />

      {!status.data?.realMoneyEnabled && <div className="alert" style={{ marginBottom: '1rem' }}><strong>Real money is disabled.</strong> {status.data?.realMoneyBlockers.join(' ') || 'Waiting for platform status.'} Free chess remains independently usable.</div>}

      <div className="grid-4" style={{ marginBottom: '1.5rem' }}>
        <div className="card"><div className="stat-label">Available</div><div className="stat-value">{formatMoney(wallet.data?.availableCents ?? 0)}</div><div className="stat-foot">USD cents, source: ledger</div></div>
        <div className="card"><div className="stat-label">Reserved</div><div className="stat-value">{formatMoney(wallet.data?.reservedCents ?? 0)}</div><div className="stat-foot">Stakes and pending withdrawals</div></div>
        <div className="card"><div className="stat-label">Total</div><div className="stat-value">{formatMoney(wallet.data?.totalCents ?? 0)}</div><div className="stat-foot">Available + reserved</div></div>
        <div className="card"><div className="stat-label">Pending</div><div className="stat-value" style={{ fontSize: '1.25rem' }}>{formatMoney(wallet.data?.pendingDepositsCents ?? 0)} in<br />{formatMoney(wallet.data?.pendingWithdrawalsCents ?? 0)} out</div><div className="stat-foot">Not included in available</div></div>
      </div>

      <MobileMoneyPanel />

      <div className="wallet-layout">
        <div className="stack">
          <section className="card">
            <div className="card-header"><h2 className="card-title">Transaction history</h2><span className="pill">{transactions.data?.items.length ?? 0} rows</span></div>
            <div className="filter-bar">
              <select className="select" aria-label="Transaction type" value={filters.type} onChange={(e) => setFilters((f) => ({ ...f, type: e.target.value }))}>
                <option value="">All types</option><option value="deposit_credit">Deposits</option><option value="test_deposit_credit">Sandbox credits</option><option value="test_credit_grant">Test grants</option><option value="stake_reservation">Stake reservations</option><option value="competition_settlement">Settlements</option><option value="settlement_correction">Corrections</option><option value="withdrawal_hold">Withdrawal holds</option><option value="withdrawal_complete">Completed withdrawals</option>
              </select>
              <select className="select" aria-label="Transaction status" value={filters.status} onChange={(e) => setFilters((f) => ({ ...f, status: e.target.value }))}>
                <option value="">Any status</option><option value="posted">Posted</option><option value="pending">Pending</option>
              </select>
              <input className="input" type="date" aria-label="From date" value={filters.from} onChange={(e) => setFilters((f) => ({ ...f, from: e.target.value }))} />
              <input className="input" type="date" aria-label="To date" value={filters.to} onChange={(e) => setFilters((f) => ({ ...f, to: e.target.value }))} />
              <input className="input" type="number" min="0" step="0.01" placeholder="Min $" aria-label="Minimum amount" value={filters.min} onChange={(e) => setFilters((f) => ({ ...f, min: e.target.value }))} />
              <input className="input" type="number" min="0" step="0.01" placeholder="Max $" aria-label="Maximum amount" value={filters.max} onChange={(e) => setFilters((f) => ({ ...f, max: e.target.value }))} />
            </div>
            {transactions.isLoading && <div className="empty-state"><span className="loading" /> Loading ledger transactions…</div>}
            {transactions.error && <ErrorState message={errorMessage(transactions.error)} retry={() => void transactions.refetch()} />}
            {transactions.data?.items.length === 0 && <EmptyState title="No transactions match these filters">Deposits, reservations, settlements and withdrawals appear here only after a posted ledger journal.</EmptyState>}
            {!!transactions.data?.items.length && <div className="table-wrap">
              <table className="table"><thead><tr><th>Date</th><th>Reference</th><th>Type</th><th>Status</th><th className="text-right">Amount</th><th>Receipt</th></tr></thead>
                <tbody>{transactions.data.items.map((row) => <tr key={row.id}>
                  <td>{new Date(row.created_at).toLocaleString()}</td><td className="mono tiny">{String(row.reference).slice(0, 22)}</td>
                  <td>{String(row.type).replaceAll('_', ' ')}</td><td><span className={`pill ${row.status === 'posted' ? 'pill-success' : 'pill-accent'}`}>{row.status}</span></td>
                  <td className={`text-right mono ${Number(row.amount_cents) >= 0 ? 'positive' : 'negative'}`}>{Number(row.amount_cents) >= 0 ? '+' : ''}{formatMoney(Number(row.amount_cents))}</td>
                  <td><button className="btn btn-sm btn-ghost" onClick={() => void openReceipt(row.id)} aria-label={`View receipt ${row.reference}`}><Icon name="copy" size={14} /></button></td>
                </tr>)}</tbody></table>
            </div>}
          </section>


        </div>

        <div className="sidebar">
          <section className="card">
            <div className="card-header"><h2 className="card-title">Cash at an agent</h2><span className="pill">Voucher code</span></div>
            <div className="stack">
              <p className="tiny muted" style={{ marginBottom: 0 }}>Pay cash to a registered agent and redeem the code they print, or request cash and present the code at the agent together with your ID. The agent never handles your password or PIN.</p>
              <label className="field"><span className="field-label">Cash-in code</span>
                <input className="input mono" value={voucher.code} onChange={(e) => setVoucher((v) => ({ ...v, code: e.target.value.toUpperCase() }))} placeholder="XXXX-XXXX" autoComplete="off" /></label>
              <label className="field"><span className="field-label">Receipt reference (optional)</span>
                <input className="input" value={voucher.reference} onChange={(e) => setVoucher((v) => ({ ...v, reference: e.target.value }))} placeholder="Teller receipt number" /></label>
              <button className="btn btn-primary btn-block" onClick={() => void redeemVoucher()} disabled={busy || voucher.code.trim().length < 4}>
                {busy ? <span className="loading" /> : <Icon name="wallet" size={16} />} Redeem cash-in code
              </button>
              {status.data?.mode === 'free' && <div className="tiny muted">Cash vouchers are disabled until test or authorised real-money mode is active.</div>}
              <hr />
              <label className="field"><span className="field-label">Cash payout amount (USD)</span>
                <input className="input" type="number" min="5" step="1" value={cashOut.amount} onChange={(e) => setCashOut((c) => ({ ...c, amount: e.target.value }))} /></label>
              <label className="field"><span className="field-label">Agent code</span>
                <input className="input mono" value={cashOut.agentCode} onChange={(e) => setCashOut((c) => ({ ...c, agentCode: e.target.value.toUpperCase() }))} placeholder="BTM01" /></label>
              <button className="btn btn-block" onClick={() => void requestCashOut()} disabled={busy || !status.data?.realMoneyEnabled || cashOut.agentCode.trim().length < 3}>Request cash payout code</button>
              {!status.data?.realMoneyEnabled && <div className="tiny muted">Cash payouts require authorised real-money mode and completed age/identity verification.</div>}
              {issuedCode && <div className="alert"><strong>Your cash-out code</strong>
                <div className="mono" style={{ fontSize: '1.4rem', letterSpacing: '.12em' }}>{issuedCode.code}</div>
                <div className="small">Show this and your ID to the agent to collect {formatMoney(issuedCode.amountCents)}. It expires in 72 hours.</div></div>}
              {(vouchers.data?.items.length ?? 0) > 0 && <div className="stack">
                <span className="field-label">Your recent codes</span>
                {vouchers.data?.items.slice(0, 5).map((row) => (
                  <div className="spread tiny" key={String(row.id)}>
                    <span className="mono">{String(row.kind)} •••{String(row.codeLast4)}</span>
                    <span>{formatMoney(Number(row.amountCents))}</span>
                    <span className={`pill ${row.status === 'redeemed' || row.status === 'paid' ? 'pill-success' : row.status === 'issued' ? 'pill-accent' : 'pill-danger'}`}>{String(row.status)}</span>
                  </div>
                ))}
              </div>}
            </div>
          </section>

          {status.data?.mode === 'test' && status.data.testFundsEnabled && (
            <section className="card">
              <div className="card-header"><h2 className="card-title">Internal test credits</h2><span className="pill pill-accent">No cash value</span></div>
              <div className="row"><input className="input" type="number" min="50" max="10000" step="50" value={testAmount} onChange={(e) => setTestAmount(e.target.value)} aria-label="Test credit cents" />
                <button className="btn btn-sm" onClick={() => void grantTestCredits()} disabled={busy}>Add cents</button></div>
              <p className="tiny muted" style={{ marginBottom: 0 }}>Amount is in USD cents. Credits are ledger entries explicitly labelled as internal test value.</p>
            </section>
          )}
        </div>
      </div>

      <Modal open={!!receipt} onClose={() => setReceipt(null)} title="Ledger receipt" footer={<button className="btn" onClick={() => setReceipt(null)}>Close</button>}>
        {receipt && <div className="stack">
          <div className="alert"><strong>{receipt.transaction.reference}</strong><div className="small">{receipt.transaction.description}</div></div>
          <table className="table"><thead><tr><th>Line</th><th>Account</th><th>Purpose</th><th className="text-right">Delta</th></tr></thead>
            <tbody>{receipt.entries.map((entry) => <tr key={entry.line_no}><td>{entry.line_no}</td><td>{entry.owner_type}</td><td>{entry.purpose}</td><td className={`text-right mono ${entry.amount_cents >= 0 ? 'positive' : 'negative'}`}>{entry.amount_cents >= 0 ? '+' : ''}{formatMoney(entry.amount_cents)}</td></tr>)}</tbody></table>
          <p className="tiny muted" style={{ marginBottom: 0 }}>Posted entries are immutable. Corrections are separate compensating journals.</p>
        </div>}
      </Modal>
    </div>
  );
}
