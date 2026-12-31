import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { formatMoney } from '@shared/contracts';

type AdminApi = <T,>(path: string, options?: { method?: string; body?: Record<string, unknown> }) => Promise<T>;

interface Props {
  adminApi: AdminApi;
  /** Runs a decision through the page's confirm + written-reason gate. */
  action: (path: string, body?: Record<string, unknown>) => Promise<unknown>;
  busy: boolean;
}

interface MoneyPanel {
  tournament: {
    id: string; name: string; status: string; format: string; is_sponsored: boolean;
    sponsor_total_cents: number; stake_cents: number; allow_berserk: boolean;
  };
  funds: Array<{
    id: string; sponsor_name: string; funding_source: string; amount_cents: number;
    reference: string; status: string; created_at: string;
  }>;
  pool: { id: string; total_cents: number; locked_at: string | null } | null;
  prizes: Array<{
    id: string; position: number; cents: number; user_id: string | null; username: string | null;
    status: string; attempt: number;
  }>;
  reconcile: Record<string, number | string[]>;
  alerts?: {
    staleHolds: Array<{ prizeId: string; tournamentId: string; position: number; cents: number; heldSince: string }>;
    unconfirmedFunds: Array<{ fundId: string; tournamentId: string; amountCents: number; reference: string; recordedAt: string }>;
    strandedReservations: Array<{ gameId: string; reservedCents: number }>;
  };
}

const PRIZE_LABEL: Record<string, string> = {
  pending: 'Projected',
  eligible: 'Eligible',
  pending_fair_play: 'Held under review',
  paid: 'Paid',
  disqualified: 'Disqualified',
  redistributed: 'Redistributed',
  returned: 'Returned to sponsor',
};

/**
 * Sponsor money and prizes, in one place.
 *
 * The flow is deliberately boring: record the inbound transfer with its
 * reference, confirm it against the statement, lock the pool, then pay out once
 * the tournament is decided. Every button here produces a ledger journal and an
 * audit record; none of them can be undone by clicking again.
 */
export function AdminTournamentMoney({ adminApi, action, busy }: Props) {
  const [tournamentId, setTournamentId] = useState('');
  const [fund, setFund] = useState({
    sponsorName: '', fundingSource: 'bank_transfer', amount: '', reference: '', notes: '',
  });
  const [loaded, setLoaded] = useState<string | null>(null);
  const [alertResult, setAlertResult] = useState<string | null>(null);
  const [alertBusy, setAlertBusy] = useState(false);
  const [deleteMessage, setDeleteMessage] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteReason, setDeleteReason] = useState('');

  const panel = useQuery({
    queryKey: ['admin-tournament-money', loaded],
    queryFn: () => adminApi<MoneyPanel>(`/admin/tournaments/${loaded}/money`),
    enabled: !!loaded,
  });
  const fraud = useQuery({
    queryKey: ['admin-fraud', 'open'],
    queryFn: () => adminApi<{ items: Array<Record<string, unknown>> }>('/admin/fraud?status=open'),
    refetchInterval: 30_000,
  });

  /**
   * Deleting an event is permanent, so it asks first and states what will be
   * lost. When the ledger already holds money for the event the server refuses
   * and offers Archive instead — the button below becomes the archive action in
   * the same breath, so there is no dead end.
   */
  const removeOrArchive = async () => {
    if (!loaded) return;
    const target = loaded;
    setDeleteOpen(false);
    try {
      await adminApi(`/admin/tournaments/${target}`, { method: 'DELETE' });
      setDeleteMessage('Deleted. Nothing was owed to anybody, so no record is left behind.');
      setLoaded(null);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setDeleteMessage(`${message} Archiving instead…`);
      try {
        await adminApi(`/admin/tournaments/${target}/archive`, {
          method: 'POST',
          body: { reason: deleteReason.trim() || 'Archived instead of deleted: settled money exists' },
        });
        setDeleteMessage('Archived. It is hidden from the list and the record is kept.');
        setLoaded(null);
      } catch (archiveError) {
        setDeleteMessage(archiveError instanceof Error ? archiveError.message : String(archiveError));
      }
    }
    setDeleteReason('');
    void panel.refetch();
  };

  const sendTestAlert = async () => {
    setAlertBusy(true);
    try {
      const result = await adminApi<{ message: string }>('/admin/alerts/test', { method: 'POST', body: {} });
      setAlertResult(result.message);
    } catch (error) {
      setAlertResult(error instanceof Error ? error.message : String(error));
    } finally { setAlertBusy(false); }
  };

  const record = async () => {
    const amountCents = Math.round(Number(fund.amount) * 100);
    if (!loaded || !fund.sponsorName || !fund.reference || !(amountCents > 0)) return;
    await action(`/admin/tournaments/${loaded}/sponsor-funds`, {
      sponsorName: fund.sponsorName,
      fundingSource: fund.fundingSource,
      amountCents,
      currency: 'USD',
      reference: fund.reference,
      notes: fund.notes || undefined,
    });
    setFund({ sponsorName: '', fundingSource: 'bank_transfer', amount: '', reference: '', notes: '' });
    void panel.refetch();
  };

  return (
    <div className="stack">
      <section className="card">
        <div className="card-header"><h2 className="card-title">Sponsor money and prizes</h2><span className="pill">Ledger-backed</span></div>
        <p className="card-subtitle">
          Sponsor money enters only when finance has the transfer in hand. Advertised prizes cannot be paid from
          player stakes, and an unclaimed prize returns to the sponsor rather than to the platform.
        </p>
        <div className="row-wrap">
          <input className="input" placeholder="Tournament ID" value={tournamentId} onChange={(e) => setTournamentId(e.target.value.trim())} style={{ minWidth: 320 }} />
          <button className="btn btn-sm" disabled={!tournamentId} onClick={() => setLoaded(tournamentId)}>Load</button>
        </div>
      </section>

      {panel.data && (
        <>
          <section className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">{panel.data.tournament.name}</h2>
                <p className="card-subtitle">
                  {panel.data.tournament.format} · {panel.data.tournament.status} ·{' '}
                  {panel.data.tournament.sponsor_total_cents > 0
                    ? `advertised pool ${formatMoney(panel.data.tournament.sponsor_total_cents)}`
                    : 'no sponsor pool'}
                  {panel.data.tournament.stake_cents > 0 && ` · stake ${formatMoney(panel.data.tournament.stake_cents)} per board`}
                </p>
              </div>
              <span className="pill">{panel.data.funds.length} funds</span>
            </div>
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>Received</th><th>Sponsor</th><th>Source</th><th>Amount</th><th>Status</th><th /></tr></thead>
                <tbody>
                  {panel.data.funds.map((row) => (
                    <tr key={row.id}>
                      <td>{new Date(row.created_at).toLocaleString()}</td>
                      <td>{row.sponsor_name}<span className="tiny muted" style={{ display: 'block' }}>ref {row.reference}</span></td>
                      <td>{row.funding_source.replace('_', ' ')}</td>
                      <td>{formatMoney(Number(row.amount_cents))}</td>
                      <td>{row.status}</td>
                      <td>{row.status === 'pending' && (
                        <button className="btn btn-sm" disabled={busy} onClick={() => void action(`/admin/sponsor-funds/${row.id}/confirm`)}>Confirm</button>
                      )}</td>
                    </tr>
                  ))}
                  {!panel.data.funds.length && <tr><td colSpan={6} className="small muted">No sponsor money recorded yet.</td></tr>}
                </tbody>
              </table>
            </div>
            <div className="row-wrap" style={{ marginTop: '.75rem' }}>
              <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => void action(`/admin/tournaments/${loaded}/lock-funds`)}>
                Lock confirmed funds into the pool
              </button>
              <span className="tiny muted">Locking fails if confirmed money is below what the listing advertises.</span>
            </div>
          </section>

          <section className="card">
            <h2 className="card-title">Record an inbound sponsor transfer</h2>
            <div className="grid-2">
              <label className="field"><span className="field-label">Sponsor</span>
                <input className="input" value={fund.sponsorName} onChange={(e) => setFund({ ...fund, sponsorName: e.target.value })} /></label>
              <label className="field"><span className="field-label">Amount (USD)</span>
                <input className="input" type="number" min="1" step="0.01" value={fund.amount} onChange={(e) => setFund({ ...fund, amount: e.target.value })} /></label>
              <label className="field"><span className="field-label">Source</span>
                <select className="select" value={fund.fundingSource} onChange={(e) => setFund({ ...fund, fundingSource: e.target.value })}>
                  <option value="bank_transfer">Bank transfer</option>
                  <option value="mobile_money">Mobile money</option>
                  <option value="cash">Cash</option>
                  <option value="other">Other</option>
                </select></label>
              <label className="field"><span className="field-label">Bank / wallet reference</span>
                <input className="input" value={fund.reference} onChange={(e) => setFund({ ...fund, reference: e.target.value })} /></label>
            </div>
            <button className="btn btn-sm" disabled={busy || !loaded} onClick={() => void record()}>Record as pending</button>
            <p className="tiny muted">Recording is not money: it creates a pending claim. Confirming posts the ledger journal.</p>
          </section>

          {panel.data.pool && (
            <section className="card">
              <div className="card-header"><h2 className="card-title">Prize pool</h2>
                <span className="pill">{formatMoney(Number(panel.data.pool.total_cents))} {panel.data.pool.locked_at ? '· locked' : '· not locked'}</span></div>
              <div className="table-wrap">
                <table className="table">
                  <thead><tr><th>Place</th><th>Prize</th><th>Player</th><th>Status</th><th>Decision</th></tr></thead>
                  <tbody>
                    {panel.data.prizes.map((prize) => (
                      <tr key={prize.id}>
                        <td>{prize.position}</td>
                        <td>{formatMoney(Number(prize.cents))}</td>
                        <td>{prize.username ?? '—'}</td>
                        <td>{PRIZE_LABEL[prize.status] ?? prize.status}</td>
                        <td>
                          <div className="row-wrap">
                            {['eligible', 'pending_fair_play'].includes(prize.status) && (
                              <button className="btn btn-sm" disabled={busy} onClick={() => void action(`/admin/tournament-prizes/${prize.id}/decision`, { action: 'pay' })}>Pay</button>
                            )}
                            {prize.status === 'eligible' && (
                              <button className="btn btn-sm" disabled={busy} onClick={() => void action(`/admin/tournament-prizes/${prize.id}/decision`, { action: 'hold' })}>Hold</button>
                            )}
                            {prize.status === 'pending_fair_play' && (
                              <button className="btn btn-sm" disabled={busy} onClick={() => void action(`/admin/tournament-prizes/${prize.id}/decision`, { action: 'release' })}>Release</button>
                            )}
                            {['pending', 'eligible', 'pending_fair_play'].includes(prize.status) && (
                              <button className="btn btn-sm" disabled={busy} onClick={() => void action(`/admin/tournament-prizes/${prize.id}/decision`, { action: 'disqualify' })}>Disqualify</button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                    {!panel.data.prizes.length && <tr><td colSpan={5} className="small muted">Prizes are created when the tournament finishes.</td></tr>}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          <section className="card">
            <div className="card-header"><h2 className="card-title">Reconciliation</h2>
              <button className="btn btn-sm" disabled={busy} onClick={() => void action(`/admin/tournaments/${loaded}/fraud-scan`)}>Scan entrants for fraud</button></div>
            <pre className="mono small" style={{ overflowX: 'auto' }}>{JSON.stringify(panel.data.reconcile, null, 2)}</pre>
            {panel.data.alerts && (
              <div className="stack" style={{ marginTop: '.75rem' }}>
                {panel.data.alerts.staleHolds.length > 0 && (
                  <div className="alert alert-warn small">
                    <strong>{panel.data.alerts.staleHolds.length} prize hold(s) older than seven days.</strong>
                    {panel.data.alerts.staleHolds.map((hold) => (
                      <div key={hold.prizeId} className="tiny">
                        Position {hold.position} · {formatMoney(hold.cents)} · held since{' '}
                        {new Date(hold.heldSince).toLocaleDateString()}
                      </div>
                    ))}
                  </div>
                )}
                {panel.data.alerts.unconfirmedFunds.length > 0 && (
                  <div className="alert alert-warn small">
                    <strong>{panel.data.alerts.unconfirmedFunds.length} sponsor transfer(s) recorded but not confirmed.</strong>
                    {panel.data.alerts.unconfirmedFunds.map((fund) => (
                      <div key={fund.fundId} className="tiny">
                        {formatMoney(fund.amountCents)} · ref {fund.reference} · recorded{' '}
                        {new Date(fund.recordedAt).toLocaleDateString()}
                      </div>
                    ))}
                  </div>
                )}
                {panel.data.alerts.strandedReservations.length > 0 && (
                  <div className="alert alert-warn small">
                    <strong>{panel.data.alerts.strandedReservations.length} finished board(s) still hold player money.</strong>
                    <div className="tiny">Settle or void these before the round sum is trusted.</div>
                  </div>
                )}
                {!panel.data.alerts.staleHolds.length && !panel.data.alerts.unconfirmedFunds.length
                  && !panel.data.alerts.strandedReservations.length && (
                  <p className="tiny muted">Nothing is waiting for a human right now.</p>
                )}
              </div>
            )}
          </section>
        </>
      )}

      <section className="card" data-testid="admin-alerts">
        <div className="card-header"><h2 className="card-title">Operator alerts</h2><span className="pill">Best effort</span></div>
        <p className="card-subtitle">
          Alerts for new deposits, withdrawals, ID checks, player reports and fair-play holds are sent in the
          background. They never carry an ID number, a document image, a password or a session token, and a failed
          email never blocks the player&apos;s action.
        </p>
        <div className="row-wrap">
          <button className="btn btn-sm" disabled={alertBusy} onClick={() => void sendTestAlert()} data-testid="admin-test-alert">
            {alertBusy ? <span className="loading" /> : null} Send test admin alert
          </button>
        </div>
        {alertResult && <p className="small" style={{ marginTop: '.5rem' }} data-testid="admin-alert-result">{alertResult}</p>}
      </section>

      {loaded && (
        <section className="card" data-testid="admin-tournament-lifecycle">
          <div className="card-header"><h2 className="card-title">Stop, archive or delete</h2><span className="pill">{loaded.slice(0, 8)}…</span></div>
          <p className="card-subtitle">
            Deleting removes an event that never handled money. If any board settled money or any prize was paid, the
            event is archived instead: the ledger keeps its history and the event leaves the list.
          </p>
          <div className="row-wrap">
            <button className="btn btn-sm" disabled={busy} onClick={() => {
              const reason = deleteReason.trim();
              if (reason.length < 8) { setDeleteMessage('Write at least 8 characters saying why.'); return; }
              void action(`/admin/tournaments/${loaded}/cancel`, { reason });
            }}>Stop and refund open boards</button>
            <button className="btn btn-sm" disabled={busy} onClick={() => setDeleteOpen(true)} data-testid="admin-tournament-delete">Delete tournament</button>
          </div>
          <label className="field" style={{ marginTop: '.6rem' }}>
            <span className="field-label">Reason (shown to players when an event is stopped)</span>
            <input className="input" value={deleteReason} maxLength={300}
              onChange={(e) => setDeleteReason(e.target.value)}
              placeholder="Host did not appear" />
          </label>
          {deleteMessage && <p className="small" data-testid="admin-tournament-delete-result">{deleteMessage}</p>}
        </section>
      )}

      {deleteOpen && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="delete-tournament-title">
          <div className="modal">
            <div className="modal-header">
              <h2 className="card-title" id="delete-tournament-title">Delete this tournament?</h2>
              <button className="btn btn-ghost btn-icon" aria-label="Close" onClick={() => setDeleteOpen(false)}>×</button>
            </div>
            <p className="small">
              This removes the event and its pairings. It is refused if any board settled money or any prize was paid —
              in that case the event is archived instead, so the ledger stays honest.
            </p>
            <div className="row-wrap" style={{ marginTop: '1rem' }}>
              <button className="btn btn-danger btn-sm" onClick={() => void removeOrArchive()} data-testid="admin-tournament-delete-confirm">Delete</button>
              <button className="btn btn-sm" onClick={() => setDeleteOpen(false)}>Keep it</button>
            </div>
          </div>
        </div>
      )}

      <section className="card">
        <div className="card-header"><h2 className="card-title">Fraud and smurf queue</h2><span className="pill">{fraud.data?.items.length ?? 0} open</span></div>
        <p className="card-subtitle">Patterns, not verdicts. A shared address or a new account is a prompt to look, never a finding.</p>
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Player</th><th>Tournament</th><th>Confidence</th><th>Categories</th><th>Decision</th></tr></thead>
            <tbody>
              {fraud.data?.items.map((row) => (
                <tr key={String(row.id)}>
                  <td>{String(row.username)}</td>
                  <td>{String(row.tournament_name)}</td>
                  <td><span className={`pill${row.confidence === 'high' ? ' pill-warn' : ''}`}>{String(row.confidence)}</span></td>
                  <td className="tiny">{Array.isArray(row.categories) ? (row.categories as string[]).join(', ') : String(row.categories)}</td>
                  <td>
                    <div className="row-wrap">
                      <button className="btn btn-sm" disabled={busy} onClick={() => void action(`/admin/fraud/${String(row.id)}/decision`, { decision: 'approve-release' })}>Release</button>
                      <button className="btn btn-sm" disabled={busy} onClick={() => void action(`/admin/fraud/${String(row.id)}/decision`, { decision: 'dismiss' })}>Dismiss</button>
                      <button className="btn btn-sm" disabled={busy} onClick={() => void action(`/admin/fraud/${String(row.id)}/decision`, { decision: 'disqualify' })}>Disqualify</button>
                    </div>
                  </td>
                </tr>
              ))}
              {!fraud.data?.items.length && <tr><td colSpan={5} className="small muted">Nothing open.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
