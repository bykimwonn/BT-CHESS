import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { EligibilityView, PlatformStatus } from '@shared/contracts';
import { browserTimeZone, countryOptions, formatLocalDateTime, isValidTimeZone } from '@shared/countries';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../app/AuthProvider';
import { useToast } from '../app/ToastProvider';
import { BOARD_THEMES, PIECE_THEMES, usePreferences } from '../app/ThemeProvider';
import { PageHeader } from '../components/PageHeader';
import { ConfirmDialog } from '../components/Modal';
import { Icon } from '../components/Icon';

type Tab = 'account' | 'verification' | 'security' | 'preferences' | 'international' | 'responsible' | 'compliance';

export function SettingsPage() {
  const { user, logout, refresh, setMfaEnabled, mfaEnabled } = useAuth();
  const prefs = usePreferences();
  const toast = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<Tab>(() => location.hash === '#verification' ? 'verification' : 'account');
  const [profile, setProfile] = useState({ displayName: user?.displayName ?? '', bio: '', avatarUrl: '', birthYear: '' });
  const [password, setPassword] = useState({ current: '', next: '', confirm: '' });
  const [mfa, setMfa] = useState<{ secret: string; otpauthUrl: string } | null>(null);
  const [mfaCode, setMfaCode] = useState('');
  const [mfaDisableCode, setMfaDisableCode] = useState('');
  const [mfaDisablePassword, setMfaDisablePassword] = useState('');
  const [limits, setLimits] = useState({ deposit: '', stake: '' });
  const [confirmExclude, setConfirmExclude] = useState(false);
  const [excludeReason, setExcludeReason] = useState('');
  const [international, setInternational] = useState({
    country: 'ZZ', countryShared: false, timezone: browserTimeZone(), timezoneShared: false, accountCurrency: 'USD',
  });
  const [mobileMoney, setMobileMoney] = useState({ legalName: '', mobileMoneyNumber: '', provider: 'ecocash' as 'ecocash' | 'innbucks' });
  const [busy, setBusy] = useState(false);
  const [kycStarting, setKycStarting] = useState(false);
  const [kycReturned, setKycReturned] = useState(() => new URLSearchParams(location.search).get('kyc') === 'return');

  const status = useQuery({ queryKey: ['platform-status'], queryFn: () => api<PlatformStatus>('/status'), staleTime: 60_000 });
  const sessions = useQuery({ queryKey: ['sessions'], queryFn: () => api<{ items: Array<Record<string, unknown>> }>('/auth/sessions'), enabled: tab === 'security' });
  const restrictions = useQuery({ queryKey: ['restrictions'], queryFn: () => api<{ items: Array<Record<string, unknown>> }>('/responsible-play/restrictions'), enabled: tab === 'responsible' });
  const eligibility = useQuery({ queryKey: ['me-international'], queryFn: () => api<EligibilityView>('/me/international'), enabled: tab === 'international' || tab === 'verification' });
  const mobileMoneyQuery = useQuery({ queryKey: ['mobile-money-profile'], enabled: Boolean(user), queryFn: () => api<{legal_name:string;mobile_money_number:string;mobile_money_provider:'ecocash'|'innbucks'}>('/me/mobile-money') });
  const me = useQuery({
    queryKey: ['me'],
    enabled: Boolean(user),
    queryFn: () => api<{ display_name?: string; bio?: string; avatar_url?: string | null; birth_year?: number | null }>('/me'),
  });

  useEffect(() => {
    if (location.hash === '#verification') setTab('verification');
  }, [location.hash]);

  // Returning from the hosted provider: poll until the signed webhook lands.
  useEffect(() => {
    if (!kycReturned || tab !== 'verification') return;
    let attempts = 0;
    const timer = window.setInterval(() => {
      attempts += 1;
      void eligibility.refetch();
      const check = eligibility.data?.verification;
      if ((check?.ageVerified || check?.identityVerified) || attempts >= 20) {
        window.clearInterval(timer);
        setKycReturned(false);
        if (check?.ageVerified || check?.identityVerified) toast.success('Verification complete', 'Your provider check was confirmed.');
      }
    }, 3000);
    return () => window.clearInterval(timer);
  }, [kycReturned, tab, eligibility, toast]);

  const startKycVerification = async () => {
    setKycStarting(true);
    try {
      const result = await api<{ url: string }>('/auth/kyc/session', { method: 'POST', body: {} });
      if (!result.url) throw new Error('The verification provider did not return a session link.');
      window.location.assign(result.url);
    } catch (error) {
      setKycStarting(false);
      toast.error('Could not start verification', errorMessage(error));
    }
  };

  useEffect(() => {
    if (!mobileMoneyQuery.data) return;
    setMobileMoney({legalName:mobileMoneyQuery.data.legal_name||'',mobileMoneyNumber:mobileMoneyQuery.data.mobile_money_number||'',provider:mobileMoneyQuery.data.mobile_money_provider||'ecocash'});
  }, [mobileMoneyQuery.data]);

  useEffect(() => {
    if (!me.data) return;
    setProfile({
      displayName: me.data.display_name ?? '',
      bio: me.data.bio ?? '',
      avatarUrl: me.data.avatar_url ?? '',
      birthYear: me.data.birth_year ? String(me.data.birth_year) : '',
    });
  }, [me.data]);

  useEffect(() => {
    if (!eligibility.data) return;
    setInternational({
      country: eligibility.data.countryOfResidence,
      countryShared: eligibility.data.countryShared,
      timezone: eligibility.data.timezone || browserTimeZone(),
      timezoneShared: eligibility.data.timezoneShared,
      accountCurrency: eligibility.data.accountCurrency,
    });
  }, [eligibility.data]);

  const saveInternational = async () => {
    if (!isValidTimeZone(international.timezone)) { toast.error('Invalid timezone'); return; }
    if (international.country === 'ZZ' && international.countryShared) { toast.error('Choose a country before sharing it'); return; }
    setBusy(true);
    try {
      await api('/me/international', { method: 'PATCH', body: international });
      await refresh();
      void queryClient.invalidateQueries({ queryKey: ['me-international'] });
      void queryClient.invalidateQueries({ queryKey: ['eligibility'] });
      toast.success('International preferences saved');
    } catch (error) { toast.error('Could not save preferences', errorMessage(error)); }
    finally { setBusy(false); }
  };

  const saveMobileMoney = async () => {
    const legalName = mobileMoney.legalName.trim();
    const number = mobileMoney.mobileMoneyNumber.trim();
    if (legalName.length < 2) { toast.error('Enter your legal name', 'Use at least 2 characters.'); return; }
    if (!/^\+2637\d{8}$/.test(number)) { toast.error('Check the mobile-money number', 'Use Zimbabwe format +2637XXXXXXXX (13 characters including +).'); return; }
    setBusy(true);
    try {
      await api('/me/mobile-money', {method:'PATCH',body:{...mobileMoney,legalName,mobileMoneyNumber:number}});
      void queryClient.invalidateQueries({queryKey:['mobile-money-profile']});
      toast.success('Mobile-money details saved');
    } catch(error) { toast.error('Could not save mobile-money details',errorMessage(error)); }
    finally { setBusy(false); }
  };

  const saveProfile = async () => {
    setBusy(true);
    try {
      await api('/me', {
        method: 'PATCH',
        body: {
          displayName: profile.displayName,
          bio: profile.bio,
          avatarUrl: profile.avatarUrl.trim() ? profile.avatarUrl.trim() : null,
          birthYear: profile.birthYear.trim() ? Number(profile.birthYear) : null,
        },
      });
      await refresh();
      toast.success('Profile updated');
    } catch (error) { toast.error('Could not update profile', errorMessage(error)); }
    finally { setBusy(false); }
  };

  const signOut = async () => {
    const pending = logout();
    navigate('/', { replace: true });
    try { await pending; } catch { toast.error('Sign out may not have completed', 'Reload the page and try again.'); }
  };

  const sendVerificationEmail = async () => {
    setBusy(true);
    try {
      const result = await api<{ delivered: boolean; reason?: string }>('/auth/email-verification/send', {
        method: 'POST', body: {},
      });
      if (result.delivered) {
        toast.success('Verification email accepted', 'The SMTP server accepted the message. Check the inbox and spam folder.');
      } else {
        toast.error('Verification email not delivered', result.reason ?? 'The SMTP server did not accept the message.');
      }
    } catch (error) { toast.error('Email unavailable', errorMessage(error)); }
    finally { setBusy(false); }
  };

  const changePassword = async () => {
    if (password.next !== password.confirm) { toast.error('Passwords do not match'); return; }
    setBusy(true);
    try {
      await api('/auth/change-password', { method: 'POST', body: { currentPassword: password.current, newPassword: password.next } });
      toast.success('Password changed', 'All sessions were revoked. Sign in again.');
      await logout();
      navigate('/auth');
    } catch (error) { toast.error('Could not change password', errorMessage(error)); }
    finally { setBusy(false); }
  };

  const setupMfa = async () => {
    try { setMfa(await api<{ secret: string; otpauthUrl: string }>('/auth/mfa/setup', { method: 'POST', body: {} })); }
    catch (error) { toast.error('MFA setup failed', errorMessage(error)); }
  };
  const enableMfa = async () => {
    try {
      await api('/auth/mfa/verify', { method: 'POST', body: { code: mfaCode } });
      setMfaEnabled(true); setMfa(null); setMfaCode('');
      toast.success('MFA enabled', user?.role === 'admin' ? 'Your authenticator code is required for administrator actions.' : 'Your authenticator code is required when you sign in.');
    } catch (error) { toast.error('Could not enable MFA', errorMessage(error)); }
  };
  const disableMfa = async () => {
    try {
      await api('/auth/mfa/disable', { method: 'POST', body: { code: mfaDisableCode, password: mfaDisablePassword } });
      setMfaEnabled(false); setMfaDisableCode(''); setMfaDisablePassword('');
      toast.info('MFA disabled');
    } catch (error) { toast.error('Could not disable MFA', errorMessage(error)); }
  };

  const saveLimits = async () => {
    setBusy(true);
    try {
      await api('/responsible-play/limits', { method: 'POST', body: {
        confirm: true,
        dailyDepositCents: limits.deposit === '' ? null : Math.round(Number(limits.deposit) * 100),
        dailyStakeCents: limits.stake === '' ? null : Math.round(Number(limits.stake) * 100),
      } });
      void queryClient.invalidateQueries({ queryKey: ['restrictions'] });
      toast.success('Limits updated', 'Server-enforced limits are effective immediately.');
    } catch (error) { toast.error('Could not update limits', errorMessage(error)); }
    finally { setBusy(false); }
  };

  const selfExclude = async () => {
    setBusy(true);
    try {
      await api('/responsible-play/self-exclude', { method: 'POST', body: { confirm: true, reason: excludeReason } });
      toast.info('Self-exclusion active', 'Your sessions have been revoked.');
      await logout();
      navigate('/');
    } catch (error) { toast.error('Could not activate self-exclusion', errorMessage(error)); }
    finally { setBusy(false); setConfirmExclude(false); }
  };

  return (
    <div className="container">
      <PageHeader eyebrow="Account" title="Settings" description="Manage your profile, security, board preferences, responsible-play controls and compliance information." />
      <div className="tabs" role="tablist" aria-label="Settings sections">
        {(['account', 'verification', 'security', 'preferences', 'international', 'responsible', 'compliance'] as Tab[]).map((value) => (
          <button key={value} className={`tab ${tab === value ? 'active' : ''}`} role="tab" aria-selected={tab === value} onClick={() => setTab(value)}>{value}</button>
        ))}
      </div>

      {tab === 'account' && <div className="split">
        <section className="card"><div className="card-header"><h2 className="card-title">Profile</h2></div>
          <div className="stack">
            <label className="field"><span className="field-label">Display name</span><input className="input" value={profile.displayName} onChange={(e) => setProfile((p) => ({ ...p, displayName: e.target.value }))} maxLength={48} /></label>
            <label className="field"><span className="field-label">Bio</span><textarea className="textarea" value={profile.bio} onChange={(e) => setProfile((p) => ({ ...p, bio: e.target.value }))} maxLength={500} /></label>
            <label className="field"><span className="field-label">Avatar URL (optional)</span><input className="input" type="url" value={profile.avatarUrl} onChange={(e) => setProfile((p) => ({ ...p, avatarUrl: e.target.value }))} placeholder="https://…" /></label>
            <label className="field"><span className="field-label">Year of birth (optional)</span>
              <input className="input" inputMode="numeric" maxLength={4} value={profile.birthYear} placeholder="1998"
                onChange={(e) => setProfile((p) => ({ ...p, birthYear: e.target.value.replace(/\D/g, '').slice(0, 4) }))} />
              <span className="field-hint">Enter a four-digit year from 1900 through {new Date().getUTCFullYear()}, or leave blank. Used only for FIDE's junior coefficient; never shown publicly.</span></label>
            <button className="btn btn-primary" onClick={() => void saveProfile()} disabled={busy}>Save profile</button>
            <hr />
            <h3>Mobile-money details</h3>
            <label className="field"><span className="field-label">Legal name</span><input className="input" value={mobileMoney.legalName} onChange={e=>setMobileMoney(v=>({...v,legalName:e.target.value}))} maxLength={120} /></label>
            <label className="field"><span className="field-label">Mobile-money number</span><input className="input" type="tel" inputMode="tel" autoComplete="tel" aria-describedby="mobile-money-number-hint" value={mobileMoney.mobileMoneyNumber} onChange={e=>setMobileMoney(v=>({...v,mobileMoneyNumber:e.target.value}))} placeholder="+263771234567" maxLength={13} /><span className="field-hint" id="mobile-money-number-hint">Zimbabwe mobile numbers only: +2637 followed by 8 digits (for example, +263771234567).</span></label>
            <label className="field"><span className="field-label">Preferred provider</span><select className="select" value={mobileMoney.provider} onChange={e=>setMobileMoney(v=>({...v,provider:e.target.value as 'ecocash'|'innbucks'}))}><option value="ecocash">EcoCash</option><option value="innbucks">InnBucks</option></select></label>
            <button className="btn" onClick={()=>void saveMobileMoney()} disabled={busy}>Save mobile-money details</button>
          </div>
        </section>
        <aside className="card"><h2 className="card-title">Verification</h2>
          <div className="stack" style={{ gap: '.5rem' }}>
            <div className="alert"><strong>Email:</strong> {user?.emailVerified ? 'verified' : 'not verified'}</div>
            <div className="alert"><strong>18+ age check:</strong> {user?.ageVerified ? 'verified by provider' : 'not verified'}</div>
            <button className="btn btn-sm" disabled={busy} onClick={() => void sendVerificationEmail()}>Send verification email</button>
            <p className="tiny muted" style={{ marginBottom: 0 }}>Real-money competitions require provider-verified 18+ status. A self-declared birth date is not sufficient.</p>
            <hr />
            {/* Sign-out must be reachable from Settings, not only from the header menu. */}
            <div className="spread">
              <div className="min-w-0"><strong className="small">Session</strong>
                <div className="tiny muted">Signed in as {user?.username}</div></div>
              <button className="btn btn-danger btn-sm" onClick={() => void signOut()}>Log out</button>
            </div>
          </div>
        </aside>
      </div>}

      {tab === 'verification' && <div className="split" id="verification">
        <section className="card">
          <div className="card-header"><div>
            <h2 className="card-title">Verification</h2>
            <p className="card-subtitle">Payment methods unlock once the account checks below are recorded. Checks are recorded by the operator after an out-of-band check — you are never asked to upload identity documents here, and a self-declared date is never accepted as proof of age.</p>
          </div></div>
          {eligibility.isLoading&&<div className="small muted"><span className="loading"/> Checking verification status…</div>}
          {eligibility.error&&<div className="alert alert-warning">Could not load your current eligibility status. <button className="btn btn-sm" onClick={()=>void eligibility.refetch()}>Retry</button></div>}
          {eligibility.data&&(()=>{
            const steps = eligibility.data.verification;
            const rows = [
              { key:'email', label:'Email address', done:Boolean(steps?.emailVerified ?? user?.emailVerified), detail:'Confirms you can receive account and settlement mail.', action: !(steps?.emailVerified ?? user?.emailVerified) ? <button className="btn btn-sm" disabled={busy} onClick={()=>void sendVerificationEmail()}>Send verification email</button> : null },
              { key:'age', label:'Age 18+', done:Boolean(steps?.ageVerified ?? user?.ageVerified), detail:'Recorded by the operator after an age check. Self-declared dates are not accepted.', action:null },
              { key:'identity', label:'Identity', done:Boolean(steps?.identityVerified), detail:'Operator-approved identity check.', action:null },
              { key:'jurisdiction', label:'Eligibility jurisdiction', done:Boolean(steps?.jurisdictionVerified), detail:'A verified country of eligibility — the country you select in Preferences is not enough.', action:null },
              { key:'location', label:'Location', done:Boolean(steps?.locationVerified), detail:'Location check tied to the verified jurisdiction.', action:null },
            ];
            const remaining = rows.filter((row)=>!row.done).length;
            const providerConfigured = Boolean(steps?.providerConfigured);
            const pending = Boolean(steps?.pending);
            return <div className="stack">
              {kycReturned&&<div className="alert alert-warning"><span className="loading"/> Waiting for the provider to confirm your check. This page updates on its own; you can close it and come back.</div>}
              {providerConfigured&&remaining>0&&<div className="alert alert-success">
                <strong>Verify in a couple of minutes:</strong>{' '}
                Age and identity are checked automatically by our verification provider — no operator, no documents sent by email.
                <div className="row" style={{ marginTop: '.5rem' }}>
                  <button className="btn btn-primary" disabled={kycStarting||pending} onClick={()=>void startKycVerification()}>{pending?'Verification in progress…':'Verify age and identity now'}</button>
                </div>
              </div>}
              {!providerConfigured&&remaining>0&&<div className="alert alert-warning">
                <strong>Automatic verification is not connected on this deployment.</strong>{' '}
                Ask the operator to record your check, or to connect a verification provider.
              </div>}
              <div className={`alert ${remaining===0?'alert-success':'alert-warning'}`}>
                <strong>{remaining===0?'All account checks recorded':'Next step'}:</strong>{' '}
                {remaining===0
                  ? 'Your account-level checks are complete. Money matches still depend on the platform operating mode shown below.'
                  : rows.find((row)=>!row.done)!.label}
              </div>
              <ul className="checklist">
                {rows.map((row)=><li key={row.key} className={row.done?'is-done':undefined}>
                  <span className={`checklist-mark ${row.done?'is-done':''}`} aria-hidden="true">{row.done?'✓':'•'}</span>
                  <div className="checklist-body">
                    <div className="checklist-line"><strong>{row.label}</strong><span className={`pill ${row.done?'pill-success':'pill-danger'}`}>{row.done?'Verified':'Not yet recorded'}</span></div>
                    <p className="tiny muted">{row.detail}</p>
                    {row.action}
                  </div>
                </li>)}
              </ul>
              <div className="alert">
                <strong>{eligibility.data.platform.realMoneyEnabled?'Money matches available':'Money matches are off platform-wide'}:</strong>{' '}
                {eligibility.data.platform.realMoneyEnabled
                  ? (eligibility.data.moneyMatches.allowed?'Every account check has passed.':'Some account checks are still outstanding.')
                  : `The platform is running in ${eligibility.data.platform.mode} mode, so no payment method can be charged yet even when every account check passes.`}
              </div>
              {!eligibility.data.moneyMatches.allowed&&<details><summary className="small soft">Outstanding checks ({eligibility.data.moneyMatches.blockers.length})</summary><ul className="small soft">{eligibility.data.moneyMatches.blockers.map((reason,index)=><li key={`${index}-${reason}`}>{reason}</li>)}</ul></details>}
            </div>;
          })()}
        </section>
        <aside className="card"><h2 className="card-title">How this works</h2>
          <p className="small soft">With a verification provider connected, you complete the age and identity check yourself — the result arrives as a signed webhook and the flags below update without an operator. Age is calculated by the server from the provider-verified date of birth.</p>
          <p className="small soft">If the provider is unavailable or cannot decide, ask the operator to review it.</p>
          <a className="btn" href="mailto:bykimtann@gmail.com?subject=Verification%20request">Request a manual review</a>
          <p className="tiny muted">A review request does not itself verify anything; only a provider decision or a recorded check does.</p>
        </aside>
      </div>}

      {tab === 'security' && <div className="split">
        <div className="stack">
          <section className="card"><div className="card-header"><h2 className="card-title">Change password</h2></div>
            <div className="stack">
              <label className="field"><span className="field-label">Current password</span><input className="input" type="password" value={password.current} onChange={(e) => setPassword((p) => ({ ...p, current: e.target.value }))} /></label>
              <label className="field"><span className="field-label">New password</span><input className="input" type="password" value={password.next} onChange={(e) => setPassword((p) => ({ ...p, next: e.target.value }))} /></label>
              <label className="field"><span className="field-label">Confirm new password</span><input className="input" type="password" value={password.confirm} onChange={(e) => setPassword((p) => ({ ...p, confirm: e.target.value }))} /></label>
              <button className="btn btn-primary" onClick={() => void changePassword()} disabled={busy}>Update password</button>
              <p className="tiny muted" style={{ margin: 0 }}>Changing a password revokes all active sessions.</p>
            </div>
          </section>
          <section className="card"><div className="card-header"><h2 className="card-title">Active sessions</h2>
            <button className="btn btn-sm" onClick={() => void api('/auth/revoke-sessions', { method: 'POST', body: {} }).then(() => sessions.refetch())}>Revoke others</button></div>
            {sessions.data?.items.length === 0 && <p className="small muted">No sessions found.</p>}
            <div className="stack" style={{ gap: '.5rem' }}>{sessions.data?.items.map((session) => <div className="alert" key={String(session.id)}>
              <div className="spread"><strong>{String(session.user_agent || 'Unknown browser').slice(0, 60)}</strong><span className="tiny muted">{new Date(String(session.created_at)).toLocaleString()}</span></div>
              <button className="btn btn-sm" onClick={() => void api(`/auth/sessions/${String(session.id)}`, { method: 'DELETE' }).then(() => sessions.refetch())}>Revoke</button>
            </div>)}</div>
          </section>
        </div>
        <aside className="card"><div className="card-header"><h2 className="card-title">Multi-factor authentication</h2><span className={`pill ${mfaEnabled ? 'pill-success' : 'pill-danger'}`}>{mfaEnabled ? 'Enabled' : 'Disabled'}</span></div>
          {!mfaEnabled && !mfa && <div className="stack"><p className="small soft">{user?.role === 'admin' ? 'Required in production: set up an authenticator to unlock privileged administrator controls.' : 'Optional: add an authenticator to protect your sign-ins. This does not grant administrator access.'}</p><button className="btn btn-primary" onClick={() => void setupMfa()}>Set up MFA</button></div>}
          {mfa && <div className="stack"><div className="alert alert-warning"><strong>Save this secret securely.</strong> It is shown once and stored encrypted on the server.</div>
            <label className="field"><span className="field-label">Base32 secret</span><input className="input mono small" readOnly value={mfa.secret} /></label>
            <label className="field"><span className="field-label">otpauth URI</span><textarea className="textarea pgn-box mono" readOnly value={mfa.otpauthUrl} /></label>
            <label className="field"><span className="field-label">Six-digit code</span><input className="input mono" inputMode="numeric" maxLength={6} value={mfaCode} onChange={(e) => setMfaCode(e.target.value)} /></label>
            <button className="btn btn-primary" onClick={() => void enableMfa()} disabled={mfaCode.length !== 6}>Verify and enable</button></div>}
          {mfaEnabled && <div className="stack"><p className="small soft">{user?.role === 'admin' ? 'MFA is checked at sign-in and again for privileged administrator actions.' : 'MFA is checked when you sign in. Your account remains a standard player account.'}</p>
            <label className="field"><span className="field-label">Current MFA code</span><input className="input mono" inputMode="numeric" maxLength={6} value={mfaDisableCode} onChange={(e) => setMfaDisableCode(e.target.value)} /></label>
            <label className="field"><span className="field-label">Password</span><input className="input" type="password" value={mfaDisablePassword} onChange={(e) => setMfaDisablePassword(e.target.value)} /></label>
            <button className="btn btn-danger" onClick={() => void disableMfa()} disabled={mfaDisableCode.length !== 6 || !mfaDisablePassword}>Disable MFA</button></div>}
        </aside>
      </div>}

      {tab === 'preferences' && <div className="split">
        <section className="card"><h2 className="card-title">Appearance</h2><div className="stack">
          <div className="row-wrap"><button className="btn" aria-pressed={prefs.theme === 'dark'} onClick={() => prefs.setTheme('dark')}><Icon name="moon" size={16} /> Dark</button>
            <button className="btn" aria-pressed={prefs.theme === 'light'} onClick={() => prefs.setTheme('light')}><Icon name="sun" size={16} /> Light</button></div>
          <label className="field"><span className="field-label">Board theme</span><select className="select" value={prefs.boardTheme} onChange={(e) => prefs.set('boardTheme', e.target.value as typeof prefs.boardTheme)}>{BOARD_THEMES.map((theme) => <option key={theme.id} value={theme.id}>{theme.label}</option>)}</select></label>
          <label className="field"><span className="field-label">Piece theme</span><select className="select" value={prefs.pieceTheme} onChange={(e) => prefs.set('pieceTheme', e.target.value as typeof prefs.pieceTheme)}>{PIECE_THEMES.map((theme) => <option key={theme.id} value={theme.id}>{theme.label}</option>)}</select></label>
          <Link className="btn btn-sm" to="/boards"><Icon name="board" size={16} /> Open the board studio — see every board and piece set</Link>

        </div></section>
        <aside className="card"><h2 className="card-title">Board behaviour</h2><div className="stack" style={{ gap: '.7rem' }}>
          <label className="checkbox"><input type="checkbox" checked={prefs.showCoordinates} onChange={(e) => prefs.set('showCoordinates', e.target.checked)} /> Show coordinates</label>
          <label className="checkbox"><input type="checkbox" checked={prefs.showLegalMoves} onChange={(e) => prefs.set('showLegalMoves', e.target.checked)} /> Highlight legal moves</label>
          <label className="checkbox"><input type="checkbox" checked={prefs.animations && !prefs.reducedMotion} disabled={prefs.reducedMotion} onChange={(e) => prefs.set('animations', e.target.checked)} /> Piece animations {prefs.reducedMotion && <span className="tiny muted">(disabled by reduced motion)</span>}</label>
          <label className="checkbox"><input type="checkbox" checked={prefs.sound} onChange={(e) => prefs.set('sound', e.target.checked)} /> Move sound preference (stored only)</label>
          <p className="tiny muted" style={{ marginBottom: 0 }}>Preferences are stored locally in this browser. The server remains authoritative for game state.</p>
        </div></aside>
      </div>}

      {tab === 'international' && <div className="split" id="international">
        <section className="card">
          <div className="card-header"><h2 className="card-title">Country, timezone &amp; currency</h2><span className="pill">Voluntary</span></div>
          <div className="stack">
            <label className="field"><span className="field-label">Country of residence</span>
              <select className="select" value={international.country} onChange={(e) => setInternational((v) => ({ ...v, country: e.target.value, countryShared: e.target.value === 'ZZ' ? false : v.countryShared }))}>
                {countryOptions().map((option) => <option key={option.code} value={option.code}>{option.flag} {option.label}</option>)}
              </select>
              <span className="field-hint">This is never used alone to approve real-money play.</span></label>
            <label className="checkbox"><input type="checkbox" checked={international.countryShared} disabled={international.country === 'ZZ'} onChange={(e) => setInternational((v) => ({ ...v, countryShared: e.target.checked }))} /> Show my country flag publicly</label>
            <label className="field"><span className="field-label">IANA timezone</span>
              <input className="input" value={international.timezone} onChange={(e) => setInternational((v) => ({ ...v, timezone: e.target.value }))} placeholder={browserTimeZone()} />
              <span className="field-hint">Current local time: {formatLocalDateTime(new Date(), international.timezone)}</span></label>
            <label className="checkbox"><input type="checkbox" checked={international.timezoneShared} onChange={(e) => setInternational((v) => ({ ...v, timezoneShared: e.target.checked }))} /> Share my timezone with opponents</label>
            <label className="field"><span className="field-label">Account currency</span>
              <select className="select" value={international.accountCurrency} onChange={(e) => setInternational((v) => ({ ...v, accountCurrency: e.target.value }))}>
                <option value="USD">USD — US dollar</option>
              </select>
              <span className="field-hint">Display preference only. The financial ledger is denominated in USD cents; no silent conversion occurs.</span></label>
            <button className="btn btn-primary" onClick={() => void saveInternational()} disabled={busy}>Save international preferences</button>
          </div>
        </section>
        <aside className="card">
          <h2 className="card-title">Eligibility status</h2>
          {eligibility.isLoading && <span className="loading" />}
          {eligibility.data && <div className="stack">
            <div className={`alert ${eligibility.data.freePlay.allowed ? 'alert-success' : 'alert-danger'}`}><strong>Free play:</strong> {eligibility.data.freePlay.allowed ? 'available internationally' : eligibility.data.freePlay.reason}</div>
            <div className={`alert ${eligibility.data.moneyMatches.allowed ? 'alert-success' : 'alert-warning'}`}><strong>Money matches:</strong> {eligibility.data.moneyMatches.allowed ? 'eligible when platform mode is authorised' : 'restricted'}</div>
            <div className="small soft">Policy: {eligibility.data.policy.label} ({eligibility.data.policyCode})</div>
            <div className="small soft">Verified jurisdiction: {eligibility.data.verifiedEligibilityJurisdiction ?? 'not verified'}</div>
            <div className="small soft">Permitted types: {eligibility.data.moneyMatches.permittedTypes.join(', ') || 'none'}</div>
            <div className="small soft">Approved providers: {eligibility.data.moneyMatches.allowedProviders.join(', ') || 'none'}</div>
            {!eligibility.data.moneyMatches.allowed && <ul className="tiny muted">{eligibility.data.moneyMatches.blockers.slice(0, 6).map((b) => <li key={b}>{b}</li>)}</ul>}
          </div>}
        </aside>
      </div>}

      {tab === 'responsible' && <div className="split" id="responsible">
        <div className="stack">
          <section className="card"><div className="card-header"><h2 className="card-title">Server-enforced limits</h2></div>
            <div className="grid-2">
              <label className="field"><span className="field-label">Daily deposit limit (USD)</span><input className="input" type="number" min="0" step="1" value={limits.deposit} onChange={(e) => setLimits((l) => ({ ...l, deposit: e.target.value }))} placeholder="No limit" /></label>
              <label className="field"><span className="field-label">Daily stake limit (USD)</span><input className="input" type="number" min="0" step="1" value={limits.stake} onChange={(e) => setLimits((l) => ({ ...l, stake: e.target.value }))} placeholder="No limit" /></label>
            </div>
            <button className="btn btn-primary" style={{ marginTop: '.75rem' }} onClick={() => void saveLimits()} disabled={busy}>Save limits</button>
            <p className="tiny muted" style={{ marginBottom: 0, marginTop: '.6rem' }}>Leave a field empty to remove that limit. Lowering a limit is immediate; increasing one should be reviewed after a cooling-off period in a licensed deployment.</p>
          </section>
          <section className="card"><div className="card-header"><h2 className="card-title">Active restrictions</h2></div>
            {restrictions.data?.items.length === 0 && <p className="small muted">No active restrictions.</p>}
            {restrictions.data?.items.map((item) => <div className="alert" key={String(item.id)}>
              <strong>{String(item.type).replaceAll('_', ' ')}</strong><div className="tiny muted">Value: {item.value_cents === null ? 'n/a' : `$${(Number(item.value_cents) / 100).toFixed(2)}`} · Expires: {item.expires_at ? new Date(String(item.expires_at)).toLocaleDateString() : 'no expiry'}</div>
            </div>)}
          </section>
        </div>
        <aside className="card"><h2 className="card-title">Self-exclusion</h2>
          <p className="small soft">Activating self-exclusion suspends your account, revokes all sessions and blocks competitions for a 180-day cooling-off period. This action is not reversible from the browser.</p>
          <label className="field"><span className="field-label">Reason (private, audited)</span><textarea className="textarea" value={excludeReason} onChange={(e) => setExcludeReason(e.target.value)} minLength={8} /></label>
          <button className="btn btn-danger btn-block" style={{ marginTop: '.75rem' }} onClick={() => setConfirmExclude(true)} disabled={excludeReason.trim().length < 8}>Activate self-exclusion</button>
        </aside>
      </div>}

      {tab === 'compliance' && <div className="split">
        <section className="card"><h2 className="card-title">Platform compliance status</h2>
          <div className="stack" style={{ gap: '.6rem' }}>
            <div className={`alert ${status.data?.realMoneyEnabled ? 'alert-danger' : 'alert-success'}`}><strong>{status.data?.realMoneyEnabled ? 'Authorised real-money mode' : 'Real money disabled'}</strong><div className="small">{status.data?.legalNotice}</div></div>
            <div className="stat-grid"><div className="stat"><div className="stat-label">Mode</div><div className="stat-value" style={{ fontSize: '1.2rem' }}>{status.data?.mode ?? '—'}</div></div>
              <div className="stat"><div className="stat-label">Fee</div><div className="stat-value" style={{ fontSize: '1.2rem' }}>{status.data ? `${status.data.feeBps / 100}%` : '—'}</div></div>
              <div className="stat"><div className="stat-label">Engine</div><div className="stat-value" style={{ fontSize: '1.2rem' }}>{status.data?.engine.available ? 'Available' : 'Unavailable'}</div></div></div>
            {!!status.data?.realMoneyBlockers.length && <div className="alert alert-warning"><strong>Activation prerequisites:</strong><ul className="small" style={{ margin: '.4rem 0 0' }}>{status.data.realMoneyBlockers.map((blocker) => <li key={blocker}>{blocker}</li>)}</ul></div>}
          </div>
        </section>
      </div>}

      <ConfirmDialog open={confirmExclude} onClose={() => setConfirmExclude(false)} onConfirm={selfExclude}
        title="Activate self-exclusion?" message="Your account will be suspended and all sessions revoked for 180 days. Contact an administrator after the cooling-off period." confirmLabel="Self-exclude" danger />
    </div>
  );
}
