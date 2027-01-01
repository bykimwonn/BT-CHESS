import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { api, ApiError, errorMessage } from '../lib/api';
import { firstFieldError, validateRegistration, type FieldErrors } from '../lib/registerValidation';
import { useAuth } from '../app/AuthProvider';
import { useToast } from '../app/ToastProvider';
import { Icon } from '../components/Icon';
import { BrandLogo } from '../components/BrandLogo';
import { GoogleSignInButton } from '../components/GoogleSignInButton';
import { browserTimeZone, countryOptions } from '@shared/countries';
import { landingPath } from '../lib/safeNext';

/**
 * The one sentence that turns a missing email into an action. It is a permanent
 * inline note, not a toast, because a toast is gone before the player checks
 * their inbox.
 */
const SPAM_NOTE = "Didn't receive it? Check your Spam or Junk folder.";

/** A phone returning from Google's redirect flow lands on `/auth?google=…`. */
const GOOGLE_RESULT = {
  ok: '1',
  failed: 'failed',
} as const;

/** Modes whose submit sends an email somebody might have to go looking for. */
const SENDS_MAIL = new Set<Mode>(['register', 'forgot', 'verify', 'mfa-reset']);

type Mode = 'login' | 'register' | 'forgot' | 'reset' | 'verify' | 'mfa-reset';

/** The server marks a display-name clash with `{ field: 'displayName' }`. */
function displayNameClash(error: ApiError): boolean {
  return error.status === 409
    && (error.detail as { field?: string } | undefined)?.field === 'displayName';
}

const PASSWORD_RULES = [
  { label: 'At least 10 characters', test: (value: string) => value.length >= 10 },
  { label: 'One uppercase letter', test: (value: string) => /[A-Z]/.test(value) },
  { label: 'One lowercase letter', test: (value: string) => /[a-z]/.test(value) },
  { label: 'One number', test: (value: string) => /\d/.test(value) },
];

function passwordScore(password: string): number {
  return [password.length >= 10, /[a-z]/.test(password), /[A-Z]/.test(password), /\d/.test(password), /[^A-Za-z0-9]/.test(password)]
    .filter(Boolean).length;
}

export function AuthPage() {
  const [params] = useSearchParams();
  const location = useLocation();
  const routeMode: Mode | null = location.pathname === '/verify-email' ? 'verify'
    : location.pathname === '/reset-password' ? 'reset' : null;
  const initial = routeMode ?? (params.get('mode') as Mode | null) ?? (params.get('token') ? 'reset' : 'login');
  const token = params.get('token') ?? '';
  // `next` is user input, so it is validated (and role-checked) per account at
  // the moment of landing — see web/src/lib/safeNext.ts.
  const next = params.get('next');
  const [mode, setMode] = useState<Mode>(['login', 'register', 'forgot', 'reset', 'verify', 'mfa-reset'].includes(initial) ? initial : 'login');
  const [email, setEmail] = useState('');
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [confirmPassword, setConfirmPassword] = useState('');
  const [mfaCode, setMfaCode] = useState('');
  const [mfaRequired, setMfaRequired] = useState(false);
  const [acceptTerms, setAcceptTerms] = useState(false);
  const [country, setCountry] = useState('ZZ');
  const [countryShared, setCountryShared] = useState(false);
  const [timezoneShared, setTimezoneShared] = useState(false);
  const [busy, setBusy] = useState(false);
  // `disabled={busy}` needs a render to land; a ref blocks a second Enter first.
  const submittingRef = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  /** Some notices are good news (a link was sent) and some are not (Google did
      not complete). The tone follows the message, never the other way round. */
  const [noticeTone, setNoticeTone] = useState<'success' | 'warning'>('success');
  const { user } = useAuth();
  const [devToken, setDevToken] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const { login, register, googleSignIn } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const score = useMemo(() => passwordScore(password), [password]);

  const switchMode = (value: Mode) => {
    setMode(value); setNotice(null); setDevToken(null); setMfaRequired(false); setFieldErrors({}); setShowPassword(false);
    toast.clear();
  };

  const clearFieldError = (field: string) => setFieldErrors((current) => {
    if (!current[field]) return current;
    const next = { ...current };
    delete next[field];
    return next;
  });

  // Opening the link from an email should finish the job by itself: the player
  // already clicked something, and asking them to click "Verify" again is the step
  // where verification silently never happens. Guarded so a re-render cannot fire
  // a second POST, and short tokens are reported without spending a rate-limit slot.
  const verifiedOnceRef = useRef(false);
  useEffect(() => {
    if (mode !== 'verify' || !token || verifiedOnceRef.current) return;
    verifiedOnceRef.current = true;
    if (token.length < 20) {
      setNotice('This link is invalid or has expired. Ask for a new verification email from Settings.');
      return;
    }
    setBusy(true);
    void api('/auth/verify-email', { method: 'POST', body: { token } })
      .then(() => setNotice('Email verified. You can close this page or continue to Play.'))
      .catch((error) => setNotice(errorMessage(error)))
      .finally(() => setBusy(false));
  }, [mode, token]);

  /**
   * Google's redirect mode comes back to `/auth?google=1` with the session
   * already set by the server (or `?google=failed` with nothing set). Both
   * outcomes are answered here: continue into the app, or say plainly that it did
   * not work and leave the password form right there.
   */
  const googleResult = params.get('google');
  useEffect(() => {
    if (!googleResult) return;
    if (googleResult === GOOGLE_RESULT.failed) {
      toast.error('Google sign-in did not complete', 'Please try again, or sign in with your email and password.');
      setNoticeTone('warning');
      setNotice('Google sign-in did not complete. You can try again or use your email and password below.');
      return;
    }
    if (!user) return;
    if (user.needsUsername) { navigate('/choose-username', { replace: true }); return; }
    toast.success('Signed in with Google', 'Your secure session is active.');
    navigate(landingPath(next, user), { replace: true });
  }, [googleResult, user, next]); // eslint-disable-line react-hooks/exhaustive-deps

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (submittingRef.current) return;
    submittingRef.current = true;
    setBusy(true); setNotice(null); setDevToken(null);
    try {
      if (mode === 'login') {
        // The form is noValidate, so an empty submit is caught here instead of
        // by a native browser tooltip.
        if (!email.trim() || !password) {
          toast.error('Could not continue', 'Enter your email address and password.');
          return;
        }
        const signedIn = await login(email, password, mfaCode || undefined);
        // A previous failed attempt must not stay on screen after success.
        toast.clear();
        toast.success('Welcome back', 'Your secure session is active.');
        navigate(landingPath(next, signedIn), { replace: true });
      } else if (mode === 'register') {
        const problems = validateRegistration({ username, email, password, confirmPassword, acceptTerms });
        if (Object.keys(problems).length) {
          setFieldErrors(problems);
          toast.error('Could not continue', firstFieldError(problems) ?? 'Check the highlighted fields');
          return;
        }
        setFieldErrors({});
        const result = await register({
          username, email, password, displayName: displayName || username,
          country, countryShared: countryShared && country !== 'ZZ',
          timezone: browserTimeZone(), timezoneShared,
          accountCurrency: 'USD',
        });
        toast.clear();
        if (result.user.emailVerified) {
          toast.success('Account created', 'Your email is verified.');
        } else if (result.emailDelivery.delivered) {
          toast.success('Account created', 'The verification email was accepted by the SMTP server. Check your inbox and spam folder.');
        } else {
          toast.info('Account created — verification email not delivered', `${result.emailDelivery.reason ?? 'The SMTP server did not accept the message.'} You can retry from Settings.`);
        }
        navigate(landingPath(next, result.user), { replace: true });
      } else if (mode === 'forgot') {
        const result = await api<{ delivered: boolean; devResetToken?: string; reason?: string }>('/auth/forgot', { method: 'POST', body: { email } });
        setNotice(result.delivered
          ? 'If an account exists for that address, a password reset link has been sent.'
          : `Password reset email cannot be delivered: ${result.reason ?? 'email delivery is not configured'}.`);
        if (result.devResetToken) setDevToken(result.devResetToken);
      } else if (mode === 'reset') {
        await api('/auth/reset', { method: 'POST', body: { token, password } });
        setNotice('Password updated. Sign in with your new password; other sessions were revoked.');
        setPassword(''); setConfirmPassword('');
        switchMode('login');
      } else if (mode === 'verify') {
        await api('/auth/verify-email', { method: 'POST', body: { token } });
        setNotice('Email verified. You can close this page or continue to Play.');
      } else if (mode === 'mfa-reset') {
        await api('/auth/mfa/recovery/consume', { method: 'POST', body: { token } });
        switchMode('login');
        setMfaRequired(false); setPassword('');
        navigate('/auth', { replace: true });
        setNotice('Authenticator reset. Sign in with your password, then immediately set up a new authenticator in Settings. Admin controls stay locked until MFA is enabled.');
      }
    } catch (error) {
      if (error instanceof ApiError && error.code === 'mfa_required') {
        setMfaRequired(true);
        setNotice('Enter the current six-digit code from the UniChess entry in your authenticator. If it is rejected, enable automatic date and time on your phone and wait for a fresh code.');
      } else if (error instanceof ApiError && error.code === 'mfa_invalid') {
        setMfaRequired(true);
        setNotice('That code was not accepted. Check that your phone uses automatic date and time, select the UniChess authenticator entry, and enter a fresh code before it changes.');
      } else {
        // Server-side field errors (for example a rule this client copy does not
        // yet know about) are shown next to the input that needs changing.
        if (error instanceof ApiError && error.code === 'validation_error' && error.fields) {
          setFieldErrors(error.fields);
        }
        // A taken display name is a fact about one input, so it belongs under
        // that input rather than only in a toast that disappears.
        if (error instanceof ApiError && displayNameClash(error)) {
          setFieldErrors((current) => ({ ...current, displayName: error.message }));
        }
        toast.error('Could not continue', errorMessage(error));
      }
    } finally { submittingRef.current = false; setBusy(false); }
  };

  /**
   * A Google credential is verified on the server; this only carries it there and
   * then sends the player where they were going — or to the name picker when
   * their account is still nameless.
   */
  const continueWithGoogle = async (credential: string) => {
    setBusy(true); setNotice(null);
    try {
      const result = await googleSignIn(credential);
      toast.clear();
      if (result.needsUsername) {
        toast.info('Just one more step', 'Choose the name other players will see.');
        navigate('/choose-username', { replace: true });
        return;
      }
      toast.success('Signed in with Google', 'Your secure session is active.');
      navigate(landingPath(next, result.user), { replace: true });
    } catch (error) {
      toast.error('Google sign-in did not complete', errorMessage(error));
    } finally { setBusy(false); }
  };

  const requestMfaRecovery = async () => {
    if (!email.trim() || !password) { setNotice('Enter your account email and password first.'); return; }
    setBusy(true); setNotice(null);
    try {
      await api('/auth/mfa/recovery/request', { method: 'POST', body: { email: email.trim(), password } });
      setNotice('If the account, password and verified email qualify, a one-time authenticator reset link will be sent. Check your inbox and spam folder; if email delivery is unavailable, contact the deployment operator.');
    } catch (error) { toast.error('Could not request recovery', errorMessage(error)); }
    finally { setBusy(false); }
  };

  return (
    <div className="container auth-layout">
      <div className="stack" style={{ gap: '1.25rem' }}>
        <span className="eyebrow">Secure account access</span>
        <h1 style={{ fontSize: 'clamp(2.4rem, 5vw, 4rem)' }}>Play with <span className="accent">confidence.</span></h1>
        <p className="hero-lead">Argon2id password hashing, rotating sessions, CSRF protection, optional TOTP MFA and audited security events protect every account.</p>
        <div className="grid-2">
          <div className="alert"><strong><Icon name="lock" size={16} /> Password reset</strong><p className="small" style={{ margin: '.35rem 0 0' }}>One-time, expiring, single-use tokens. All other sessions are revoked after a reset.</p></div>
          <div className="alert"><strong><Icon name="shield" size={16} /> Privileged actions</strong><p className="small" style={{ margin: '.35rem 0 0' }}>Production administrators confirm sensitive actions with a registered device passkey.</p></div>
        </div>
        <p className="small muted">By continuing you agree to the <Link to="/legal#terms">Terms</Link> and <Link to="/legal#privacy">Privacy notice</Link>. Real-money competitions are disabled unless the platform displays independently verified authorisation.</p>
      </div>

      <div className="card auth-card">
        <BrandLogo size="md" className="auth-brand" />
        <div className="tabs" role="tablist" aria-label="Account access options">
          {(['login', 'register'] as const).map((item) => (
            <button key={item} className={`tab ${mode === item ? 'active' : ''}`} role="tab" aria-selected={mode === item} onClick={() => switchMode(item)}>
              {item === 'login' ? 'Sign in' : 'Create account'}
            </button>
          ))}
        </div>
        <h2 style={{ fontSize: '1.6rem' }}>{mode === 'login' ? 'Welcome back' : mode === 'register' ? 'Join UniChess' : mode === 'forgot' ? 'Reset your password' : mode === 'reset' ? 'Choose a new password' : mode === 'mfa-reset' ? 'Reset authenticator' : 'Verify your email'}</h2>

        {(mode === 'login' || mode === 'register') && (
          <div style={{ marginBottom: '1rem' }}>
            <GoogleSignInButton
              disabled={busy}
              label={mode === 'register' ? 'signup_with' : 'continue_with'}
              onCredential={(credential) => void continueWithGoogle(credential)}
            />
          </div>
        )}

        <form className="stack" noValidate onSubmit={(e) => void submit(e)}>
          {(mode === 'login' || mode === 'register' || mode === 'forgot') && (
            <label className="field">
              <span className="field-label">Email address</span>
              <input className="input" type="email" autoComplete="email" inputMode="email"
                autoCapitalize="none" autoCorrect="off" spellCheck={false}
                required value={email}
                aria-invalid={fieldErrors.email ? true : undefined}
                aria-describedby={fieldErrors.email ? 'email-error' : undefined}
                onChange={(e) => { setEmail(e.target.value); clearFieldError('email'); }}
                placeholder="you@example.com" />
              {fieldErrors.email && <span className="field-error" id="email-error" role="alert">{fieldErrors.email}</span>}
            </label>
          )}
          {mode === 'register' && (
            <>
              <label className="field"><span className="field-label">Username</span>
                <input className="input" required minLength={3} maxLength={24} pattern="[a-zA-Z][a-zA-Z0-9_]+"
                  autoCapitalize="none" autoCorrect="off" spellCheck={false}
                  value={username}
                  aria-invalid={fieldErrors.username ? true : undefined}
                  aria-describedby={fieldErrors.username ? 'username-error' : 'username-hint'}
                  onChange={(e) => { setUsername(e.target.value); clearFieldError('username'); }} placeholder="QueensGambit" />
                <span className="field-hint" id="username-hint">3–24 letters, numbers or underscores; must start with a letter.</span>
                {fieldErrors.username && <span className="field-error" id="username-error" role="alert">{fieldErrors.username}</span>}
              </label>
              <label className="field"><span className="field-label">Display name (optional)</span>
                <input className="input" maxLength={48} value={displayName}
                  aria-invalid={fieldErrors.displayName ? true : undefined}
                  aria-describedby={fieldErrors.displayName ? 'display-name-error' : undefined}
                  onChange={(e) => { setDisplayName(e.target.value); clearFieldError('displayName'); }} placeholder="How others see you" />
                {fieldErrors.displayName && <span className="field-error" id="display-name-error" role="alert">{fieldErrors.displayName}</span>}
              </label>
              <label className="field"><span className="field-label">Country of residence (optional)</span>
                <select className="select" value={country} onChange={(e) => { setCountry(e.target.value); if (e.target.value === 'ZZ') setCountryShared(false); }}>
                  {countryOptions().map((option) => <option key={option.code} value={option.code}>{option.flag} {option.label}</option>)}
                </select>
                <span className="field-hint">Used only for voluntary display and free-play policy. Never used alone to approve real money.</span>
              </label>
              <label className="checkbox"><input type="checkbox" checked={countryShared} disabled={country === 'ZZ'} onChange={(e) => setCountryShared(e.target.checked)} />
                <span>Show my country flag on my profile and tournament standings.</span></label>
              <label className="checkbox"><input type="checkbox" checked={timezoneShared} onChange={(e) => setTimezoneShared(e.target.checked)} />
                <span>Share my local timezone with opponents so they can see game times in my timezone.</span></label>
            </>
          )}
          {(mode === 'login' || mode === 'register' || mode === 'reset') && (
            <label className="field">
              <span className="field-label">{mode === 'reset' ? 'New password' : 'Password'}</span>
              <div className="input-with-action">
                <input className="input" type={showPassword ? 'text' : 'password'} required minLength={mode === 'login' ? 1 : 10} autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                  autoCapitalize="none" autoCorrect="off" spellCheck={false}
                  value={password}
                  aria-invalid={fieldErrors.password ? true : undefined}
                  aria-describedby={fieldErrors.password ? 'password-error' : undefined}
                  onChange={(e) => { setPassword(e.target.value); clearFieldError('password'); }}
                  placeholder={mode === 'login' ? 'Enter your password' : 'At least 10 characters'} />
                <button type="button" className="btn btn-ghost btn-icon input-action" aria-pressed={showPassword}
                  title={showPassword ? 'Hide password' : 'Show password'}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  onClick={() => setShowPassword((value) => !value)}>
                  <Icon name={showPassword ? 'eyeOff' : 'eye'} size={18} />
                </button>
              </div>
              {fieldErrors.password && <span className="field-error" id="password-error" role="alert">{fieldErrors.password}</span>}
              {mode !== 'login' && <>
                <div className="password-meter" aria-label={`Password strength ${score} of 5`}>{[1, 2, 3, 4, 5].map((n) => <span key={n} className={score >= n ? 'filled' : ''} />)}</div>
                <ul className="password-rules" aria-label="Password requirements">
                  {PASSWORD_RULES.map((rule) => (
                    <li key={rule.label} className={rule.test(password) ? 'met' : ''}>
                      <Icon name={rule.test(password) ? 'check' : 'close'} size={13} aria-hidden="true" />
                      <span>{rule.label}</span>
                    </li>
                  ))}
                </ul>
              </>}
            </label>
          )}
          {mode === 'register' && (
            <label className="field"><span className="field-label">Confirm password</span>
              <input className="input" type="password" required
                autoCapitalize="none" autoCorrect="off" spellCheck={false}
                value={confirmPassword}
                aria-invalid={fieldErrors.confirmPassword ? true : undefined}
                aria-describedby={fieldErrors.confirmPassword ? 'confirm-password-error' : undefined}
                onChange={(e) => { setConfirmPassword(e.target.value); clearFieldError('confirmPassword'); }} />
              {fieldErrors.confirmPassword && <span className="field-error" id="confirm-password-error" role="alert">{fieldErrors.confirmPassword}</span>}
            </label>
          )}
          {mfaRequired && mode === 'login' && (
            <>
              <label className="field"><span className="field-label">Authenticator code</span>
                <input className="input mono" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code" required value={mfaCode} onChange={(e) => setMfaCode(e.target.value)} placeholder="123456" />
                <span className="field-hint">Enter a fresh six-digit TOTP code; phone date and time should be set automatically.</span>
              </label>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => void requestMfaRecovery()} disabled={busy}>Lost access to authenticator? Email me a reset link</button>
            </>
          )}
          {mode === 'mfa-reset' && <div className="alert alert-warning"><strong>Authenticator recovery</strong><p className="small">This one-time email link removes the old authenticator and signs out active sessions. Admin controls use a separately registered device passkey for sensitive changes.</p></div>}
          {mode === 'register' && (
            <>
              <label className="checkbox"><input type="checkbox" aria-label="Accept terms" checked={acceptTerms}
                aria-invalid={fieldErrors.acceptTerms ? true : undefined}
                onChange={(e) => { setAcceptTerms(e.target.checked); clearFieldError('acceptTerms'); }} required />
                <span>I accept the terms, privacy notice and responsible-play policy. I confirm I am old enough to use this service in my jurisdiction.</span></label>
              {fieldErrors.acceptTerms && <span className="field-error" role="alert">{fieldErrors.acceptTerms}</span>}
            </>
          )}
          {/* The permanent note: it sits under every form that sends mail, not
              only in a toast that has already disappeared by the time the player
              opens their inbox. */}
          {SENDS_MAIL.has(mode) && (
            <p className="field-hint spam-note" data-testid="spam-note">
              <Icon name="mail" size={14} aria-hidden="true" /> {SPAM_NOTE}
            </p>
          )}
          {notice && <div className={`alert alert-${noticeTone}`} data-testid="auth-notice" role="status">{notice}</div>}
          {devToken && (
            <div className="alert alert-warning">
              <strong>Local development token.</strong> Email delivery is not configured, so no message was sent. This token is shown only in development:
              <div className="mono small" style={{ overflowWrap: 'anywhere' }}>{devToken}</div>
              <Link to={`/auth?mode=reset&token=${encodeURIComponent(devToken)}`}>Use this reset token</Link>
            </div>
          )}
          <button className="btn btn-primary btn-block" type="submit" disabled={busy}>
            {busy ? <span className="loading" /> : null}
            {mode === 'login' ? 'Sign in' : mode === 'register' ? 'Create account' : mode === 'forgot' ? 'Send reset link' : mode === 'reset' ? 'Update password' : mode === 'mfa-reset' ? 'Reset authenticator' : 'Verify email'}
          </button>
        </form>

        <div className="stack" style={{ marginTop: '1rem', gap: '.5rem' }}>
          {mode === 'login' && <>
            <button className="btn btn-ghost btn-sm" onClick={() => switchMode('forgot')}>Forgot your password?</button>
            <span className="small muted">No account? <button className="btn btn-ghost btn-sm" onClick={() => switchMode('register')}>Create one</button></span>
          </>}
          {mode === 'register' && <span className="small muted">Already registered? <button className="btn btn-ghost btn-sm" onClick={() => switchMode('login')}>Sign in</button></span>}
          {mode !== 'login' && mode !== 'register' && <button className="btn btn-sm" onClick={() => switchMode('login')}>Back to sign in</button>}
        </div>
      </div>
    </div>
  );
}
