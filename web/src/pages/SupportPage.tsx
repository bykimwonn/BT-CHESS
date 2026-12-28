import { useEffect, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../app/AuthProvider';
import { Icon } from '../components/Icon';
import { DeviceStatusBar } from '../components/DeviceStatusBar';

/**
 * Support. A ticket is worth more than an email address: before the form is
 * submitted we bundle the route, viewport, browser and a measured latency, so a
 * "the board froze" report can be diagnosed without three round trips.
 */

// Keys are the server's stored categories; labels are what players recognise.
const CATEGORIES = [
  { key: 'account', label: 'Account / Login' },
  { key: 'game', label: 'Live Game / Pairing Bug' },
  { key: 'feature', label: 'Feature Request' },
  { key: 'fair-play', label: 'Fair-Play Report' },
  { key: 'other', label: 'General' },
] as const;

const FAQ = [
  {
    q: 'A game will not start, or my opponent never appears',
    a: 'Open the lobby again from Play → your ticket is re-checked on every poll, and a stale entry is re-paired instead of leaving you waiting. If the board still shows a waiting state after 30 seconds, send a support ticket and include the game link.',
  },
  {
    q: 'My clock ran while I was disconnected',
    a: 'Clocks run on the server, so a dropped connection does not pause a rated game. Reconnect within the disconnect window and your moves are replayed from the server’s record. If the board did not recover, report it with the game link — the presence log is preserved.',
  },
  {
    q: 'Why can’t I stake money yet?',
    a: 'Real-money play stays disabled until licensing, age verification and payment approvals are verified server-side. Free chess, puzzles and analysis are unaffected. Demo stakes use valueless test credits.',
  },
  {
    q: 'How do I report a suspicious player?',
    a: 'Choose "Report fair play" below and paste the game link. Reports are reviewed by a person with the move log and timing data; sanctions are only applied after review and are recorded in the audit log.',
  },
  {
    q: 'Can I delete my account and data?',
    a: 'Yes. Send an account request and we confirm by email before any deletion. Financial records that the law requires us to retain are kept in minimised form; everything else is removed.',
  },
];

interface Diagnostics {
  userAgent?: string;
  viewport?: string;
  latencyMs?: number;
  route?: string;
  username?: string;
  appVersion?: string;
}

const APP_VERSION = 'web-2026.12';

export function SupportPage() {
  const { user } = useAuth();
  const location = useLocation();
  const [category, setCategory] = useState<(typeof CATEGORIES)[number]['key']>(
    new URLSearchParams(window.location.search).get('topic') === 'verification' ? 'account' : 'feature',
  );
  // The session user object intentionally does not expose the email address,
  // so the reply address is always typed by the player.
  const [email, setEmail] = useState('');
  const [message, setMessage] = useState(() => (
    new URLSearchParams(window.location.search).get('topic') === 'verification'
      ? 'Verification request: my age and identity checks are still not provider verified. Please record the check out of band or connect the verification provider, and tell me what else I need to do.'
      : ''
  ));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [reference, setReference] = useState<string | null>(null);
  const [latency, setLatency] = useState<number | null>(null);
  const [emailPrefilled, setEmailPrefilled] = useState(false);
  // Consent, not a hidden default: diagnostics help enormously, but they are the
  // player's browser data, so the box is visible and can be switched off.
  const [attachDiagnostics, setAttachDiagnostics] = useState(true);
  const [searchParams] = useSearchParams();
  // A "verification request" link from Settings opens this form pre-aimed, so the
  // player does not have to work out which category their problem belongs to.
  const verificationRequested = searchParams.get('topic') === 'verification';

  useEffect(() => {
    const controller = new AbortController();
    const started = performance.now();
    void fetch('/api/health', { cache: 'no-store', signal: controller.signal })
      .then((response) => { if (response.ok) setLatency(Math.round(performance.now() - started)); })
      .catch(() => undefined);
    return () => controller.abort();
  }, []);

  // Prefill the reply address for a signed-in player. It is a session-scoped
  // read (`/auth/contact-email`) because the public user object has no email.
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    void api<{ email: string | null }>('/auth/contact-email')
      .then((result) => {
        if (cancelled || !result.email) return;
        setEmail((current) => current || result.email!);
        setEmailPrefilled(true);
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [user]);

  const diagnostics: Diagnostics = {
    userAgent: navigator.userAgent.slice(0, 400),
    viewport: `${window.innerWidth}×${window.innerHeight}`,
    latencyMs: latency ?? undefined,
    route: location.pathname,
    username: user?.username,
    appVersion: APP_VERSION,
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    setBusy(true);
    try {
      const result = await api<{ reference: string }>('/support/tickets', {
        method: 'POST',
        body: {
          category,
          email,
          message,
          page: location.pathname,
          diagnostics: attachDiagnostics ? diagnostics : {},
        },
      });
      setReference(result.reference);
      setMessage('');
    } catch (problem) {
      setError(errorMessage(problem));
    } finally { setBusy(false); }
  };

  if (reference) {
    return (
      <div className="container stack support-page">
        <section className="card support-done" aria-live="polite">
          <span className="feature-icon"><Icon name="check" size={20} /></span>
          <h1>Request received</h1>
          <p className="soft">
            Your reference is <strong className="mono">{reference}</strong>.{' '}
            {attachDiagnostics
              ? 'We stored your message together with this browser’s diagnostics, so there is nothing else to attach.'
              : 'We stored your message without browser diagnostics — expect a follow-up question if the cause is device-specific.'}
          </p>
          <p className="small muted">Expect a reply within 24 hours on working days. Keep the reference for follow-ups.</p>
          <div className="row" style={{ flexWrap: 'wrap', gap: '.5rem' }}>
            <button className="btn" onClick={() => void navigator.clipboard.writeText(reference).catch(() => undefined)}>
              <Icon name="copy" size={16} /> Copy reference
            </button>
            <Link className="btn" to="/play"><Icon name="board" size={16} /> Back to the board</Link>
            <button className="btn btn-ghost" onClick={() => setReference(null)}>Send another</button>
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="container stack support-page">
      <header className="support-head">
        <div>
          <span className="eyebrow">Support</span>
          <h1>Tell us what happened</h1>
          <p className="soft">
            We reply within 24 hours on working days. Include the game link when a match is involved —
            it lets us read the server’s record instead of guessing.
          </p>
        </div>
        <span className="support-status"><DeviceStatusBar showReminders={false} /></span>
      </header>

      {verificationRequested && (
        <div className="alert alert-warning">
          <strong>Verification request.</strong> This form is pre-set to Account / Login with a short description of the
          check you are asking about. Add anything the operator should know (what you tried, what the page said) and send
          it — you get a reference immediately.
        </div>
      )}

      <div className="support-grid">
        <section className="card">
          <form className="stack" onSubmit={(event) => void submit(event)}>
            <label className="field">
              <span className="field-label">What is this about?</span>
              <div className="chip-row" role="group" aria-label="Support category">
                {CATEGORIES.map((item) => (
                  <button type="button" key={item.key} className={`chip${category === item.key ? ' chip-on' : ''}`}
                    aria-pressed={category === item.key} onClick={() => setCategory(item.key)}>
                    {item.label}
                  </button>
                ))}
              </div>
            </label>
            <label className="field">
              <span className="field-label">Email for the reply</span>
              <input className="input" type="email" required value={email} autoComplete="email"
                onChange={(event) => setEmail(event.target.value)} placeholder="you@example.com" />
              {emailPrefilled && <span className="tiny muted">Prefilled from your account — change it if you would rather be reached elsewhere.</span>}
            </label>
            <label className="field">
              <span className="field-label">What happened?</span>
              <textarea className="input" required minLength={20} maxLength={4000} rows={7} value={message}
                onChange={(event) => setMessage(event.target.value)}
                placeholder="What you did, what you expected, and what happened instead. Paste the game link if there is one." />
              <span className="tiny muted">{message.trim().length}/4000 · at least 20 characters</span>
            </label>
            {error && <p className="alert alert-danger" role="alert">{error}</p>}
            <div className="row-between" style={{ flexWrap: 'wrap', gap: '.5rem' }}>
              <label className="checkbox">
                <input type="checkbox" checked={attachDiagnostics} onChange={(event) => setAttachDiagnostics(event.target.checked)} />
                <span className="tiny muted">
                  Attach diagnostics: page, browser, screen size{latency !== null ? `, ${latency}ms latency` : ''}
                  {user ? `, account ${user.username}` : ''}.
                </span>
              </label>
              <button className="btn btn-primary" disabled={busy || message.trim().length < 20 || !email}>
                {busy ? <span className="loading" /> : <Icon name="mail" size={16} />} Send request
              </button>
            </div>
          </form>
        </section>

        <aside className="stack">
          <section className="card">
            <div className="card-header"><h2 className="card-title">Common answers</h2></div>
            <div className="faq">
              {FAQ.map((item) => (
                <details key={item.q}>
                  <summary>{item.q}</summary>
                  <p className="small soft">{item.a}</p>
                </details>
              ))}
            </div>
          </section>
          <section className="card">
            <h2 className="card-title">Before you write</h2>
            <ul className="small soft tips">
              <li>Reload once — most “frozen board” reports are a stale tab.</li>
              <li>Signing in first lets us find your games automatically.</li>
              <li>Fair-play reports are reviewed by a person, never auto-sanctioned.</li>
              <li>Urgent money issues in a test match have no cash value; say so and we deprioritise nothing else.</li>
            </ul>
            <Link className="small" to="/help">Browse the help centre</Link>
          </section>
        </aside>
      </div>
    </div>
  );
}
