import { useState } from 'react';
import type { EligibilityView } from '@shared/contracts';
import { Icon } from './Icon';

/**
 * Account checks, deliberately small.
 *
 * Email is the only check this deployment can actually *perform*, so it is the
 * only row that ever claims verification. Age is **asked, not verified**: a
 * declared date of birth is stored as an attestation and labelled "Declared" —
 * never "Verified", and never a substitute for an identity check.
 *
 * Identity documents, verified jurisdiction and location are not collected here
 * at all. They were three rows the player could not complete (no funded vendor,
 * server refused every session), so they only produced dead ends and red toasts.
 * They come back the day paid competitions open — and the server refuses money
 * matches until then regardless of what this panel shows, so removing them takes
 * nothing away from compliance.
 */

interface VerificationPanelProps {
  steps: EligibilityView['verification'] | undefined;
  money: EligibilityView['moneyMatches'];
  platform: EligibilityView['platform'];
  /** Fallbacks from the session user, used before eligibility finishes loading. */
  emailVerifiedFallback: boolean;
  ageVerifiedFallback: boolean;
  busy: boolean;
  onSendEmail: () => void;
  onAttestAge: (birthDate: string) => Promise<void>;
  onRefresh: () => void;
}

type CheckKey = 'email' | 'age';

interface CheckRow {
  key: CheckKey;
  label: string;
  state: 'verified' | 'declared' | 'pending' | 'missing';
  detail: string;
  cta: string;
}

export function VerificationPanel({
  steps, money, platform, emailVerifiedFallback, ageVerifiedFallback,
  busy, onSendEmail, onAttestAge, onRefresh,
}: VerificationPanelProps) {
  const [openRow, setOpenRow] = useState<CheckKey | null>(null);
  const [attestDate, setAttestDate] = useState('');
  const [attesting, setAttesting] = useState(false);
  const [attestError, setAttestError] = useState<string | null>(null);

  const pending = Boolean(steps?.pending);
  const emailVerified = Boolean(steps?.emailVerified ?? emailVerifiedFallback);
  const ageVerified = Boolean(steps?.ageVerified ?? ageVerifiedFallback);
  const ageAttested = Boolean(steps?.ageAttested);

  const declaredOn = steps?.ageAttestedAt
    ? new Date(steps.ageAttestedAt).toLocaleDateString(undefined, { dateStyle: 'medium' })
    : null;

  const rows: CheckRow[] = [
    {
      key: 'email',
      label: 'Email address',
      state: emailVerified ? 'verified' : 'missing',
      detail: 'Confirms you can receive account, verification and settlement mail.',
      cta: emailVerified ? 'Recorded' : busy ? 'Sending…' : 'Send verification email',
    },
    {
      key: 'age',
      label: 'Age (18+)',
      state: ageVerified ? 'verified' : pending ? 'pending' : ageAttested ? 'declared' : 'missing',
      detail: ageVerified
        ? 'Recorded from an operator-reviewed check. This is a verified age, not a declaration.'
        : ageAttested
          ? `You declared ${declaredOn ?? 'a date of birth'} and the server confirmed you are over 18. It is a declaration, not an identity check — it does not unlock money features.`
          : 'Tell us your date of birth — it takes a few seconds. This records a declaration; no document is inspected and nothing is sent anywhere.',
      cta: ageVerified ? 'Recorded' : ageAttested ? 'Update declaration' : 'Declare date of birth',
    },
  ];

  const remaining = rows.filter((row) => row.state === 'missing');
  const nextRow = remaining[0] ?? null;

  const press = (row: CheckRow) => {
    if (row.key === 'email') {
      if (!emailVerified) { onSendEmail(); return; }
      setOpenRow(null);
      return;
    }
    // The age row opens the declaration form; it never starts a provider session.
    if (ageVerified) { setOpenRow(null); return; }
    setAttestError(null);
    setOpenRow((current) => (current === 'age' ? null : 'age'));
  };

  const pill = (row: CheckRow) => {
    if (row.state === 'verified') return { className: 'pill-success', label: 'Verified' };
    if (row.state === 'declared') return { className: 'pill-accent', label: 'Declared' };
    if (row.state === 'pending') return { className: 'pill-accent', label: 'Pending' };
    return { className: 'pill-warning', label: row.key === 'age' ? 'Not declared' : 'Not verified' };
  };

  return (
    <div className="stack">
      <div className={`alert ${remaining.length === 0 ? 'alert-success' : 'alert-warning'}`}>
        <strong>{remaining.length === 0 ? 'Account checks recorded' : 'Next step'}:</strong>{' '}
        {remaining.length === 0 ? nextRowCopy(ageVerified, ageAttested) : nextRow!.label}
        <div className="row" style={{ marginTop: '.5rem', flexWrap: 'wrap' }}>
          {nextRow && (
            <button className="btn btn-primary btn-sm" onClick={() => press(nextRow)} disabled={busy}>
              <Icon name={nextRow.key === 'email' ? 'mail' : 'info'} size={15} /> {nextRow.cta}
            </button>
          )}
          <button className="btn btn-sm" onClick={onRefresh}>Check status again</button>
        </div>
      </div>

      <ul className="verify-list">
        {rows.map((row) => {
          const badge = pill(row);
          return (
            <li key={row.key}>
              <button
                type="button"
                className={`verify-row${row.state === 'verified' ? ' is-done' : ' is-todo'}${openRow === row.key ? ' is-open' : ''}`}
                onClick={() => press(row)}
                aria-expanded={openRow === row.key || undefined}
                data-check={row.key}
              >
                <span className="verify-row-head">
                  <strong>{row.label}</strong>
                  <span className={`pill ${badge.className}`}>{badge.label}</span>
                </span>
                <span className="verify-row-detail">{row.detail}</span>
                <span className="verify-row-cta">
                  {row.state === 'verified'
                    ? <><Icon name="check" size={14} /> Recorded</>
                    : <>{row.cta} <span aria-hidden="true">→</span></>}
                </span>
              </button>

              {openRow === 'age' && row.key === 'age' && !ageVerified && (
                <div className="verify-answer" role="region" aria-label="Age (18+) — declare your date of birth">
                  <p className="small soft" style={{ marginTop: 0 }}>
                    Enter the date of birth you would declare as your own. The server checks it against the platform
                    threshold and records it as an <strong>attestation</strong>: no document is inspected, no vendor is
                    paid, and it never counts as identity verification for money features.
                  </p>
                  <label className="field">
                    <span className="field-label">Date of birth</span>
                    <input
                      className="input"
                      type="date"
                      value={attestDate}
                      max={new Date().toISOString().slice(0, 10)}
                      onChange={(event) => setAttestDate(event.target.value)}
                    />
                  </label>
                  {!emailVerified && (
                    <p className="tiny muted" style={{ marginTop: 0 }}>
                      Your email address is not confirmed yet. That does not block this declaration — confirm it later
                      from this page so password recovery keeps working.
                    </p>
                  )}
                  {attestError && <div className="alert alert-warning">{attestError}</div>}
                  <button
                    className="btn btn-primary btn-sm"
                    disabled={attesting || !attestDate}
                    onClick={() => {
                      setAttesting(true);
                      setAttestError(null);
                      void onAttestAge(attestDate)
                        .then(() => { setOpenRow(null); setAttestDate(''); })
                        .catch((error: unknown) => {
                          const message = error instanceof Error ? error.message : 'Could not save the declaration.';
                          setAttestError(message);
                        })
                        .finally(() => setAttesting(false));
                    }}
                  >
                    {attesting ? 'Saving…' : 'Save declaration'}
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>

      <div className={`verify-money ${money.allowed ? 'is-allowed' : ''}`}>
        <span className="verify-money-label">Money eligibility</span>
        <span className={`pill ${money.allowed ? 'pill-success' : 'pill-warning'}`}>
          {money.allowed ? 'Allowed' : remaining.length === 0 ? 'Waiting on the platform money switch' : 'Complete the two checks below'}
        </span>
      </div>

      <section className="card verify-guide" aria-label="What is not collected here">
        <h3 className="card-title">Not collected on this deployment</h3>
        <p className="small soft">
          Identity documents, a proved jurisdiction and a location check. Nobody is asked for them: a confirmed email
          address and an 18+ age are the only account checks money matches require, and both are settled above.
        </p>
        <p className="tiny muted" style={{ marginBottom: 0 }}>
          We never ask for identity documents by chat or email, and no operator has to approve your account. The one
          thing a player cannot switch on from inside the app is the platform&rsquo;s own real-money mode.
        </p>
      </section>

      <div className="alert">
        <strong>{platform.realMoneyEnabled ? 'Money matches available' : 'Money matches are off platform-wide'}:</strong>{' '}
        {platform.realMoneyEnabled
          ? (money.allowed ? 'Your account is eligible; nothing is waiting on approval.' : 'Some account checks are still outstanding.')
          : `The platform is running in ${platform.mode} mode. That switch belongs to the operator, not to your account — the moment it changes, a confirmed email and an 18+ age are all you need.`}
      </div>

      {!money.allowed && money.blockers.length > 0 && (
        <details>
          <summary className="small soft">Outstanding checks ({money.blockers.length})</summary>
          <ul className="small soft">{money.blockers.map((reason, index) => <li key={`${index}-${reason}`}>{reason}</li>)}</ul>
        </details>
      )}
    </div>
  );
}

function nextRowCopy(ageVerified: boolean, ageAttested?: boolean): string {
  if (ageVerified) return 'Your email is confirmed and your age is verified. Nothing else is collected here.';
  if (ageAttested) return 'Your email is confirmed and your age is on record as a declaration.';
  return 'Nothing outstanding.';
}
