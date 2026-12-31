import { formatMoney } from '@shared/contracts';
import { Icon } from './Icon';

/** Shapes returned by /admin/reconciliation and /admin/system-health. */
export interface Reconciliation {
  checkedAccounts?: number;
  currencies?: string[];
  discrepancies?: Array<Record<string, unknown>>;
  unbalancedTransactions?: Array<Record<string, unknown>>;
}
export interface SystemHealth {
  status?: string;
  database?: { driver?: string; time?: string; version?: string };
  engine?: { available?: boolean; name?: string; version?: string; license?: string; source?: string; error?: string };
  email?: {
    configured?: boolean; provider?: string; host?: string; port?: number; secure?: boolean;
    user?: string | null; from?: string; replyTo?: string | null; problems?: string[];
    lastError?: string | null; lastSuccessAt?: string | null;
  };
  reconciliation?: Reconciliation;
  uptimeSeconds?: number;
  memoryMb?: number;
  operatingMode?: string;
}
export interface CommissionReport {
  fee_account_cents?: number;
  posted_fee_cents?: number;
  total_pot_cents?: number;
  settled_competitions?: number;
  ledger_fee_cents?: number;
}

const num = (value: unknown): number => Number(value ?? 0);
const text = (value: unknown, fallback = '—'): string => (value === null || value === undefined || value === '' ? fallback : String(value));
const when = (value: unknown): string => {
  if (!value) return '—';
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
};
const shortVersion = (value: unknown): string => {
  const raw = text(value);
  const match = /^PostgreSQL\s+([\d.]+)/i.exec(raw);
  return match ? `PostgreSQL ${match[1]}` : raw;
};

function KeyRow({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return (
    <div className="kv-row">
      <dt>{label}</dt>
      <dd>{value}{hint ? <span className="tiny muted"> {hint}</span> : null}</dd>
    </div>
  );
}

/** Ledger reconciliation, read as a verdict instead of a JSON blob. */
export function ReconciliationCard({ data, loading }: { data?: Reconciliation; loading?: boolean }) {
  const discrepancies = data?.discrepancies ?? [];
  const unbalanced = data?.unbalancedTransactions ?? [];
  const healthy = discrepancies.length === 0 && unbalanced.length === 0;
  return (
    <section className="card" data-testid="reconciliation-card">
      <div className="card-header">
        <div>
          <h2 className="card-title">Ledger reconciliation</h2>
          <p className="card-subtitle">Every wallet balance is re-derived from its posted journal entries.</p>
        </div>
        <span className={`pill ${healthy ? 'pill-success' : 'pill-danger'}`} data-testid="reconciliation-verdict">
          {loading && !data ? 'Checking…' : healthy ? 'Balanced' : 'Needs attention'}
        </span>
      </div>
      <div className="stat-grid stat-grid-2">
        <div className="stat">
          <div className="stat-label">Accounts checked</div>
          <div className="stat-value">{num(data?.checkedAccounts)}</div>
        </div>
        <div className="stat">
          <div className="stat-label">Currencies</div>
          <div className="stat-value small" style={{ fontSize: '1.1rem' }}>{(data?.currencies ?? []).join(' · ') || '—'}</div>
        </div>
      </div>
      {healthy ? (
        <p className="small soft row" style={{ marginTop: '.75rem', gap: '.4rem', alignItems: 'center' }}>
          <Icon name="check" size={15} /> No discrepancies and no unbalanced transactions.
        </p>
      ) : (
        <div className="stack" style={{ marginTop: '.75rem' }}>
          {discrepancies.length > 0 && (
            <div>
              <strong className="small">Accounts that disagree with the journal ({discrepancies.length})</strong>
              <ul className="kv-list">
                {discrepancies.map((row, index) => (
                  <li key={String(row.id ?? index)} className="kv-row">
                    <dt>{text(row.owner_type)} · {text(row.purpose)} · {text(row.currency)}</dt>
                    <dd className="mono small">
                      balance {formatMoney(num(row.purpose === 'reserved' ? row.reserved_cents : row.available_cents))}
                      {' · '}journal {formatMoney(num(row.ledger_cents))}
                    </dd>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {unbalanced.length > 0 && (
            <div>
              <strong className="small">Transactions that do not net to zero ({unbalanced.length})</strong>
              <ul className="kv-list">
                {unbalanced.map((row, index) => (
                  <li key={String(row.id ?? index)} className="kv-row">
                    <dt className="mono tiny">{text(row.reference)}</dt>
                    <dd className="mono small">{formatMoney(num(row.total))} · {text(row.currency)}</dd>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** Runtime health as labelled rows: what is up, what is configured, what is broken. */
export function SystemHealthCard({ data, loading }: { data?: SystemHealth; loading?: boolean }) {
  const emailProblems = data?.email?.problems ?? [];
  const healthy = (data?.status ?? 'healthy') === 'healthy';
  const engine = data?.engine ?? {};
  const email = data?.email ?? {};
  return (
    <section className="card" data-testid="system-health-card">
      <div className="card-header">
        <div>
          <h2 className="card-title">System health</h2>
          <p className="card-subtitle">Database, chess engine and outgoing mail, as this server sees them.</p>
        </div>
        <span className={`pill ${healthy ? 'pill-success' : 'pill-danger'}`} data-testid="system-health-verdict">
          {loading && !data ? 'Checking…' : healthy ? 'Healthy' : 'Degraded'}
        </span>
      </div>
      <div className="stat-grid stat-grid-2">
        <div className="stat">
          <div className="stat-label">Operating mode</div>
          <div className="stat-value" style={{ fontSize: '1.25rem', textTransform: 'capitalize' }}>{text(data?.operatingMode)}</div>
        </div>
        <div className="stat">
          <div className="stat-label">Uptime</div>
          <div className="stat-value" style={{ fontSize: '1.25rem' }}>{num(data?.uptimeSeconds) ? `${Math.round(num(data?.uptimeSeconds) / 60)} min` : '—'}</div>
        </div>
      </div>
      <dl className="kv-list" style={{ marginTop: '.75rem' }}>
        <KeyRow label="Database" value={`${text(data?.database?.driver)} · ${shortVersion(data?.database?.version)}`} hint={data?.database?.time ? `as of ${when(data.database.time)}` : ''} />
        <KeyRow
          label="Engine"
          value={<span className="row" style={{ gap: '.4rem', flexWrap: 'wrap', alignItems: 'center' }}>
            <span className={`pill ${engine.available ? 'pill-success' : 'pill-danger'}`}>{engine.available ? 'Available' : 'Unavailable'}</span>
            <span>{text(engine.name)}</span>
          </span>}
          hint={engine.version ? `v${engine.version}` : ''}
        />
        <KeyRow
          label="Email"
          value={<span className="row" style={{ gap: '.4rem', flexWrap: 'wrap', alignItems: 'center' }}>
            <span className={`pill ${email.configured && emailProblems.length === 0 ? 'pill-success' : 'pill-warning'}`}>
              {email.configured ? (emailProblems.length ? 'Configured with problems' : 'Configured') : 'Not configured'}
            </span>
            <span>{text(email.provider)}{email.host ? ` · ${email.host}${email.port ? `:${email.port}` : ''}` : ''}</span>
          </span>}
          hint={email.from ? `from ${email.from}` : ''}
        />
        <KeyRow label="Last mail" value={email.lastError ? 'Failed' : when(email.lastSuccessAt)} hint={email.lastError ? email.lastError : ''} />
        <KeyRow label="Memory" value={`${num(data?.memoryMb)} MB resident`} />
      </dl>
      {emailProblems.length > 0 && (
        <ul className="small" style={{ margin: '.5rem 0 0', paddingLeft: '1.1rem' }}>
          {emailProblems.map((problem) => <li key={problem} className="muted">{problem}</li>)}
        </ul>
      )}
    </section>
  );
}

/**
 * Where National ID images actually go.
 *
 * The verification provider and the document store are separate wiring: a
 * deployment can have a healthy provider and still refuse every upload because
 * the bucket variables or the fingerprint key are missing. The card answers
 * that question directly, and never prints a secret.
 */
export function IdentityStorageCard({ data }: { data?: Record<string, unknown> }) {
  if (!data) return null;
  const configured = data.configured === true;
  const host = text(data.host);
  const bucket = text(data.bucket);
  const missing = Array.isArray(data.missing) ? (data.missing as string[]) : [];
  const actions = Array.isArray(data.actions) ? (data.actions as string[]) : [];
  return (
    <div className="stack" style={{ gap: '.3rem' }} data-testid="identity-storage">
      <div className="row" style={{ flexWrap: 'wrap', gap: '.4rem' }}>
        <span className={`pill ${configured ? 'pill-success' : 'pill-danger'}`} data-testid="identity-storage-verdict">
          {configured ? 'ID document storage connected' : 'ID document storage not configured'}
        </span>
        {bucket && <span className="pill mono tiny">bucket {bucket}</span>}
        {host && host !== 'invalid-url' && <span className="pill mono tiny">{host}</span>}
        <span className={`pill ${data.hashSecret === true ? '' : 'pill-warning'}`}>
          {data.hashSecret === true ? 'fingerprint key set' : 'fingerprint key missing'}
        </span>
      </div>
      {missing.length > 0 && (
        <p className="small soft" style={{ margin: 0 }}>
          Missing: <span className="mono">{missing.join(', ')}</span>
        </p>
      )}
      {actions.length > 0 && (
        <ul className="small soft" style={{ margin: 0, paddingLeft: '1.1rem' }}>
          {actions.map((action) => <li key={action}>{action}</li>)}
        </ul>
      )}
    </div>
  );
}

/** Commission is a money figure, so it is stated in dollars, not raw cents. */
export function CommissionCard({ data, loading }: { data?: CommissionReport; loading?: boolean }) {
  return (
    <section className="card" data-testid="commission-card">
      <div className="card-header">
        <div>
          <h2 className="card-title">Commission</h2>
          <p className="card-subtitle">Fees already collected from settled match pots.</p>
        </div>
        <span className="pill pill-muted">{num(data?.settled_competitions)} settled</span>
      </div>
      <dl className="kv-list">
        <KeyRow label="Fee account" value={<span className="mono">{loading && !data ? '…' : formatMoney(num(data?.fee_account_cents))}</span>} />
        <KeyRow label="Posted fees" value={<span className="mono">{formatMoney(num(data?.posted_fee_cents))}</span>} />
        <KeyRow label="Total pots" value={<span className="mono">{formatMoney(num(data?.total_pot_cents))}</span>} />
        <KeyRow label="Journal movement" value={<span className="mono">{formatMoney(num(data?.ledger_fee_cents))}</span>} />
      </dl>
    </section>
  );
}
