import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { EligibilityView } from '@shared/contracts';
import { Icon } from './Icon';

/**
 * Verification panel.
 *
 * Every outstanding check is a real control, not a label: pressing a row does
 * the thing that check needs — send the verification mail, open the provider
 * session, or explain exactly what the operator has to do when automatic
 * verification is not connected on this deployment. Nothing here claims a check
 * is verified until the server says so.
 */

interface VerificationPanelProps {
  steps: EligibilityView['verification'] | undefined;
  money: EligibilityView['moneyMatches'];
  platform: EligibilityView['platform'];
  /** Fallbacks from the session user, used before eligibility finishes loading. */
  emailVerifiedFallback: boolean;
  ageVerifiedFallback: boolean;
  /** A declared date of birth on record. Weaker than a verified check, and labelled as such. */
  ageAttested?: boolean;
  busy: boolean;
  kycStarting: boolean;
  kycReturned: boolean;
  onSendEmail: () => void;
  onStartKyc: () => void;
  onAttestAge: (birthDate: string) => Promise<void>;
  onRefresh: () => void;
}

type CheckKey = 'email' | 'age' | 'identity' | 'jurisdiction' | 'location';

interface CheckRow {
  key: CheckKey;
  label: string;
  done: boolean;
  pending?: boolean;
  detail: string;
  /** What pressing the row does. */
  action: 'email' | 'provider' | 'guide';
  cta: string;
}

export function VerificationPanel({
  steps, money, platform, emailVerifiedFallback, ageVerifiedFallback, ageAttested,
  busy, kycStarting, kycReturned, onSendEmail, onStartKyc, onAttestAge, onRefresh,
}: VerificationPanelProps) {
  const [guideOpen, setGuideOpen] = useState(false);
  const [openRow, setOpenRow] = useState<CheckKey | null>(null);
  const [attestDate, setAttestDate] = useState('');
  const [attesting, setAttesting] = useState(false);
  const [attestError, setAttestError] = useState<string | null>(null);

  const providerConfigured = Boolean(steps?.providerConfigured);
  const pending = Boolean(steps?.pending);
  const emailVerified = Boolean(steps?.emailVerified ?? emailVerifiedFallback);
  const ageVerified = Boolean(steps?.ageVerified ?? ageVerifiedFallback);

  const rows: CheckRow[] = [
    {
      key: 'email', label: 'Email address', done: emailVerified,
      detail: 'Confirms you can receive account, verification and settlement mail.',
      action: 'email',
      cta: emailVerified ? 'Verified' : busy ? 'Sending…' : 'Send verification email',
    },
    {
      key: 'age', label: 'Age check (18+)', done: ageVerified, pending,
      detail: providerConfigured
        ? 'Checked automatically by the identity provider from your verified document. A self-declared date is never accepted as proof of identity.'
        : ageAttested
          ? `You declared ${steps?.ageAttestedAt ? new Date(steps.ageAttestedAt).toLocaleDateString(undefined, { dateStyle: 'medium' }) : 'a date of birth'} and the server found you over the threshold. That is an attestation, not an identity check — it does not unlock money features.`
          : 'No identity provider is funded on this deployment. Declare your date of birth instead — free, instant, and clearly marked as unverified. Free chess does not depend on it either way.',
      action: 'provider',
      cta: ageVerified ? 'Verified'
        : pending ? 'Check in progress…'
          : ageAttested ? 'Declared'
            : providerConfigured ? 'Start age check' : 'Declare date of birth (free)',
    },
    {
      key: 'identity', label: 'Government ID / identity', done: Boolean(steps?.identityVerified), pending,
      detail: providerConfigured
        ? 'Passport, national ID or driving licence, checked by the provider. You never email documents to us.'
        : 'Needs an operator-approved identity check. Do not send ID documents by chat or email.',
      action: 'provider',
      cta: steps?.identityVerified ? 'Verified' : pending ? 'Check in progress…' : providerConfigured ? 'Start ID check' : 'What to do',
    },
    {
      key: 'jurisdiction', label: 'Eligibility jurisdiction', done: Boolean(steps?.jurisdictionVerified),
      detail: 'A verified country of eligibility. The country saved in Preferences is not verification.',
      action: 'guide',
      cta: steps?.jurisdictionVerified ? 'Verified' : 'How this is set',
    },
    {
      key: 'location', label: 'Location', done: Boolean(steps?.locationVerified),
      detail: 'A location check tied to the verified jurisdiction, required before real-money matches.',
      action: 'guide',
      cta: steps?.locationVerified ? 'Verified' : 'How this is set',
    },
  ];

  const remaining = rows.filter((row) => !row.done);
  const nextRow = remaining[0] ?? null;

  const press = (row: CheckRow) => {
    if (row.done) { setOpenRow(null); return; }
    if (row.action === 'email') { onSendEmail(); return; }
    if (row.action === 'provider' && providerConfigured && !pending) { onStartKyc(); return; }
    // No vendor connected: the age row becomes the free declaration form rather
    // than a dead end that tells the player to wait for an operator.
    if (row.key === 'age' && !providerConfigured && !pending) {
      setAttestError(null);
      setOpenRow((current) => (current === 'age' ? null : 'age'));
      setGuideOpen(false);
      return;
    }
    // Provider not connected, or a step the player cannot trigger directly:
    // open the written instructions instead of leaving the row inert.
    setOpenRow((current) => (current === row.key ? null : row.key));
    setGuideOpen(true);
  };

  const showGuide = guideOpen || (!providerConfigured && remaining.length > 0);

  return (
    <div className="stack">
      {kycReturned && (
        <div className="alert alert-warning">
          <span className="loading" /> Waiting for the provider to confirm your check. This page updates on its own;
          you can close it and come back — your status is stored on the server, not in this tab.
        </div>
      )}

      <div className={`alert ${remaining.length === 0 ? 'alert-success' : 'alert-warning'}`}>
        <strong>{remaining.length === 0 ? 'All account checks recorded' : 'Next step'}:</strong>{' '}
        {remaining.length === 0
          ? 'Your account-level checks are complete. Money matches still depend on the platform operating mode.'
          : nextRow!.label}
        {remaining.length > 0 && (
          <div className="row" style={{ marginTop: '.5rem', flexWrap: 'wrap' }}>
            <button className="btn btn-primary btn-sm" onClick={() => press(nextRow!)} disabled={busy || kycStarting}>
              <Icon name={nextRow!.action === 'email' ? 'mail' : nextRow!.action === 'provider' && providerConfigured ? 'shield' : 'info'} size={15} />
              {' '}{nextRow!.cta}
            </button>
            <button className="btn btn-sm" onClick={onRefresh}>Check status again</button>
          </div>
        )}
      </div>

      {providerConfigured && remaining.length > 0 && (
        <div className="alert alert-success">
          <strong>Verify in a couple of minutes:</strong>{' '}
          Age and identity are checked automatically by our verification provider — no operator visit, no documents
          sent by email.
          <div className="row" style={{ marginTop: '.5rem' }}>
            <button className="btn btn-primary" disabled={kycStarting || pending} onClick={onStartKyc}>
              {pending ? 'Verification in progress…' : 'Verify age and identity now'}
            </button>
          </div>
        </div>
      )}

      {!providerConfigured && remaining.length > 0 && (
        <div className="alert alert-warning">
          <strong>Automatic verification is not connected on this deployment.</strong>{' '}
          Nothing here blocks you from playing: free chess needs no identity check at all. You can declare your age
          below in a few seconds, and identity checks stay available for whenever a funded provider (or an operator)
          is connected.
        </div>
      )}

      <ul className="verify-list">
        {rows.map((row) => (
          <li key={row.key}>
            <button
              type="button"
              className={`verify-row${row.done ? ' is-done' : ' is-todo'}${openRow === row.key ? ' is-open' : ''}`}
              onClick={() => press(row)}
              aria-expanded={openRow === row.key || undefined}
              data-check={row.key}
            >
              <span className="verify-row-head">
                <strong>{row.label}</strong>
                <span className={`pill ${row.done ? 'pill-success' : row.pending || (row.key === 'age' && ageAttested) ? 'pill-accent' : 'pill-warning'}`}>
                  {row.done ? 'Verified' : row.pending ? 'Pending' : row.key === 'age' && ageAttested ? 'Declared' : 'Not yet recorded'}
                </span>
              </span>
              <span className="verify-row-detail">{row.detail}</span>
              <span className="verify-row-cta">
                {row.done ? <><Icon name="check" size={14} /> Recorded</> : <>{row.cta} <span aria-hidden="true">→</span></>}
              </span>
            </button>
            {openRow === row.key && row.key === 'age' && !providerConfigured && !pending && !row.done && (
              <div className="verify-answer" role="region" aria-label="Age check (18+) instructions — declare your date of birth">
                <p className="small soft" style={{ marginTop: 0 }}>
                  There is no identity provider connected yet, so no document can be inspected here. Enter the date of
                  birth you would declare as your own: the server checks it against the platform threshold and records it
                  as an <strong>attestation</strong> — no vendor is paid, and it never counts as identity verification for
                  money features.
                </p>
                <p className="small soft">
                  Need a document check on record? <Link to="/support?topic=verification">Send a verification request</Link>{' '}
                  and an operator will either run the check out of band or connect the provider.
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
            {openRow === row.key && !(row.key === 'age' && !providerConfigured && !pending && !row.done) && (
              <div className="verify-answer" role="region" aria-label={`${row.label} instructions`}>
                {row.action === 'guide' ? (
                  <p className="small soft" style={{ margin: 0 }}>
                    Jurisdiction and location are recorded from the approved verification result — they are not
                    something you set yourself. Once the age and identity check passes, the server derives them and
                    this row updates. If it stays open after the provider approves you, send a verification request so
                    an operator can review the provider record.
                  </p>
                ) : (
                  <p className="small soft" style={{ margin: 0 }}>
                    {providerConfigured
                      ? 'Continue with the verification provider to complete this check.'
                      : 'This deployment has no identity provider connected yet, so there is nothing you can complete yourself. Send the operator a verification request using the support form and they will either run your check out of band or connect the provider.'}
                  </p>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>

      <div className={`verify-money ${money.allowed ? 'is-allowed' : ''}`}>
        <span className="verify-money-label">Money eligibility</span>
        <span className={`pill ${money.allowed ? 'pill-success' : 'pill-warning'}`}>
          {money.allowed ? 'Allowed' : 'Restricted until required checks are completed'}
        </span>
      </div>

      {showGuide && (
        <section className="card verify-guide" aria-label="What to do to get verified">
          <div className="card-header">
            <h3 className="card-title">What to do</h3>
            <button className="btn btn-sm btn-ghost" onClick={() => { setGuideOpen(false); setOpenRow(null); }}>Hide</button>
          </div>
          {providerConfigured ? (
            <ol className="verify-steps">
              <li>Press <strong>Verify age and identity now</strong> (or the Age / ID row).</li>
              <li>Our provider opens a secure page; photograph your passport, national ID or driving licence and take the selfie it asks for.</li>
              <li>Come back here. The signed result usually arrives within a minute — press <strong>Check status again</strong> if this page looks unchanged.</li>
              <li>If the provider cannot decide, send a verification request and an operator will review the provider record.</li>
            </ol>
          ) : (
            <ol className="verify-steps">
              <li>Automatic verification is not enabled on this deployment, so you cannot self-verify right now.</li>
              <li>Send a verification request from the support form — it opens with the verification category already chosen.</li>
              <li>An operator runs the check out of band (photo ID plus a live confirmation) and records the result with an audit entry.</li>
              <li>Then press <strong>Check status again</strong>. A request on its own never marks you verified.</li>
            </ol>
          )}
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <Link className="btn btn-primary" to="/support?topic=verification">
              <Icon name="support" size={16} /> Send a verification request
            </Link>
            {providerConfigured && remaining.length > 0 && (
              <button className="btn" disabled={kycStarting || pending} onClick={onStartKyc}>
                {pending ? 'Verification in progress…' : 'Start verification now'}
              </button>
            )}
          </div>
          <p className="tiny muted" style={{ marginBottom: 0 }}>
            We never ask for identity documents by chat or ordinary email. Real money stays disabled until the
            provider (or an audited operator check) actually confirms the result.
          </p>
        </section>
      )}

      <div className="alert">
        <strong>{platform.realMoneyEnabled ? 'Money matches available' : 'Money matches are off platform-wide'}:</strong>{' '}
        {platform.realMoneyEnabled
          ? (money.allowed ? 'Every account check has passed.' : 'Some account checks are still outstanding.')
          : `The platform is running in ${platform.mode} mode, so no payment method can be charged yet even when every account check passes.`}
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
