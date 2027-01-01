import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { EligibilityView, PlatformStatus } from '@shared/contracts';
import { browserTimeZone, countryOptions, formatLocalDateTime, isValidTimeZone } from '@shared/countries';
import { ApiError, api, errorMessage } from '../lib/api';
import { describeUserAgent } from '../lib/deviceLabel';
import { useAuth } from '../app/AuthProvider';
import { useToast } from '../app/ToastProvider';
import { APP_THEMES, BOARD_THEMES, PIECE_THEMES, usePreferences } from '../app/ThemeProvider';
import { PageHeader } from '../components/PageHeader';
import { ConfirmDialog } from '../components/Modal';
import { Icon } from '../components/Icon';
import { WallpaperSettings } from '../components/WallpaperSettings';
import { setSoundsEnabled, soundsEnabled } from '../lib/sounds';

/**
 * The one sound switch. It reads and writes the sound engine's own key, so the
 * mute button on the board and this checkbox can never disagree.
 */
function SoundPreference() {
  const [enabled, setEnabled] = useState(() => soundsEnabled());
  return (
    <label className="checkbox">
      <input type="checkbox" checked={enabled}
        onChange={(event) => { setSoundsEnabled(event.target.checked); setEnabled(event.target.checked); }} />
      Move sound <span className="tiny muted">{enabled ? 'on' : 'off'}</span>
    </label>
  );
}

/**
 * The anonymised game archive, as a switch the player owns.
 *
 * Finished games can teach the bots' opening book — counts only, no names, no
 * ids, no timestamps. This is the one place to refuse, and refusing is
 * honoured by the maintenance pass before a game is ever copied.
 */
type PrivacyView = { archiveGames: boolean; hideOnlineStatus: boolean; allowDirectChallenges: boolean };

/**
 * What other players may learn about you, and who may ask you for a game.
 *
 * Three separate choices, deliberately not one "private mode": a player may want
 * their finished games kept out of the bots' opening book while still being
 * happy to be found and challenged, and the reverse.
 */
function PrivacyPreferences() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const preference = useQuery({ queryKey: ['privacy'], queryFn: () => api<PrivacyView>('/me/privacy') });
  const [busy, setBusy] = useState(false);
  const settings = preference.data ?? { archiveGames: true, hideOnlineStatus: false, allowDirectChallenges: true };

  const toggle = async (patch: Partial<PrivacyView>, messages: { on: string; off: string; body: string }, enabled: boolean) => {
    setBusy(true);
    try {
      const saved = await api<PrivacyView>('/me/privacy', { method: 'PATCH', body: patch });
      queryClient.setQueryData(['privacy'], saved);
      toast.success(enabled ? messages.on : messages.off, messages.body);
    } catch (error) {
      toast.error('Could not save that preference', errorMessage(error));
    } finally { setBusy(false); }
  };

  return (
    <section className="card" id="privacy">
      <h2 className="card-title">Privacy &amp; invitations</h2>
      <p className="small soft" style={{ marginTop: '.2rem' }}>
        These choices are enforced on the server: a player who hides their status shows as hidden to
        everybody, and a player who turns invitations off cannot be challenged at all.
      </p>
      <label className="checkbox">
        <input type="checkbox" checked={settings.archiveGames} disabled={busy || preference.isLoading}
          onChange={(event) => void toggle(
            { archiveGames: event.target.checked },
            { on: 'Archive sharing on', off: 'Archive sharing off', body: event.target.checked ? 'Finished games may be used anonymously to improve the bots.' : 'Your finished games will not be used.' },
            event.target.checked,
          )} />
        Allow my finished games to be used anonymously
        <span className="tiny muted">{settings.archiveGames ? 'on' : 'off'}</span>
      </label>
      <label className="checkbox">
        <input type="checkbox" checked={!settings.hideOnlineStatus} disabled={busy || preference.isLoading}
          onChange={(event) => void toggle(
            { hideOnlineStatus: !event.target.checked },
            { on: 'Online status shown', off: 'Online status hidden', body: event.target.checked ? 'Other players can see that you are online.' : 'Other players see "Hidden" instead of your activity.' },
            event.target.checked,
          )} />
        Let other players see when I am online
        <span className="tiny muted">{settings.hideOnlineStatus ? 'hidden' : 'shown'}</span>
      </label>
      <label className="checkbox">
        <input type="checkbox" checked={settings.allowDirectChallenges} disabled={busy || preference.isLoading}
          onChange={(event) => void toggle(
            { allowDirectChallenges: event.target.checked },
            { on: 'Invitations open', off: 'Invitations off', body: event.target.checked ? 'Any player who finds you may invite you to a game.' : 'You will not be challenged directly. Open challenges still work.' },
            event.target.checked,
          )} />
        Allow other players to challenge me directly
        <span className="tiny muted">{settings.allowDirectChallenges ? 'on' : 'off'}</span>
      </label>
      {preference.isError && <p className="tiny muted">We could not read this setting. Try reloading.</p>}
    </section>
  );
}

/**
 * Four tabs, sized for a 390px phone. Every hash that older builds and shared
 * links used still lands on the tab that now owns that content.
 */
type Tab = 'account' | 'security' | 'board' | 'limits';

export const SETTING_TABS: Array<{ id: Tab; label: string }> = [
  { id: 'account', label: 'Account' },
  { id: 'security', label: 'Security' },
  { id: 'board', label: 'Board & Play' },
  { id: 'limits', label: 'Limits & Safety' },
];

const HASH_TABS: Record<string, Tab> = {
  account: 'account', profile: 'account', email: 'account', verification: 'account', international: 'account', mobile: 'account', 'mobile-money': 'account',
  security: 'security', password: 'security', mfa: 'security', sessions: 'security',
  board: 'board', preferences: 'board', appearance: 'board', play: 'board',
  limits: 'limits', responsible: 'limits', compliance: 'limits', safety: 'limits',
};

/** Map any historical hash or `?tab=` value onto one of the four tabs. */
export function settingsTabFrom(hash: string, search: string): Tab {
  const raw = (hash.replace(/^#/, '') || new URLSearchParams(search).get('tab') || '').toLowerCase();
  return HASH_TABS[raw] ?? 'account';
}

interface RailConfig { enabled: boolean; mode: 'free' | 'test' | 'real' }

export function SettingsPage() {
  const { user, logout, refresh, setMfaEnabled, mfaEnabled } = useAuth();
  const prefs = usePreferences();
  const toast = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<Tab>(() => settingsTabFrom(location.hash, location.search));
  const [profile, setProfile] = useState({ displayName: user?.displayName ?? '', bio: '', avatarUrl: '', birthYear: '' });
  /** A taken display name belongs under the field, not in a vanishing toast. */
  const [displayNameError, setDisplayNameError] = useState<string | null>(null);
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

  const status = useQuery({ queryKey: ['platform-status'], queryFn: () => api<PlatformStatus>('/status'), staleTime: 60_000 });
  const sessions = useQuery({ queryKey: ['sessions'], queryFn: () => api<{ items: Array<Record<string, unknown>> }>('/auth/sessions'), enabled: tab === 'security' });
  const restrictions = useQuery({ queryKey: ['restrictions'], queryFn: () => api<{ items: Array<Record<string, unknown>> }>('/responsible-play/restrictions'), enabled: tab === 'limits' });
  const eligibility = useQuery({ queryKey: ['me-international'], queryFn: () => api<EligibilityView>('/me/international'), enabled: tab === 'account' });
  const rail = useQuery({ queryKey: ['manual-mobile-money-config'], queryFn: () => api<RailConfig>('/payments/manual-mobile-money/config'), enabled: tab === 'account' });
  const mobileMoneyQuery = useQuery({ queryKey: ['mobile-money-profile'], enabled: Boolean(user) && tab === 'account', queryFn: () => api<{legal_name:string;mobile_money_number:string;mobile_money_provider:'ecocash'|'innbucks'}>('/me/mobile-money') });
  const me = useQuery({
    queryKey: ['me'],
    enabled: Boolean(user),
    queryFn: () => api<{ display_name?: string; bio?: string; avatar_url?: string | null; birth_year?: number | null }>('/me'),
  });

  // Deep links: /settings#verification and its siblings now redirect to the tab
  // that owns that content, and the address bar is rewritten to the new hash so
  // a bookmark or a back button cannot reopen a dead anchor.
  useEffect(() => {
    const next = settingsTabFrom(location.hash, location.search);
    setTab(next);
    const currentHash = location.hash.replace(/^#/, '').toLowerCase();
    const staleSearch = new URLSearchParams(location.search).has('tab') || new URLSearchParams(location.search).has('kyc');
    if ((currentHash && currentHash !== next) || staleSearch) {
      navigate({ pathname: location.pathname, search: '', hash: `#${next}` }, { replace: true });
    }
    // Only react to the URL, never to our own tab state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.hash, location.search]);

  const selectTab = (next: Tab) => {
    setTab(next);
    navigate({ pathname: location.pathname, hash: `#${next}` }, { replace: true });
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
      setDisplayNameError(null);
      toast.success('Profile updated');
    } catch (error) {
      const clash = error instanceof ApiError && error.status === 409
        && (error.detail as { field?: string } | undefined)?.field === 'displayName';
      setDisplayNameError(clash ? error.message : null);
      toast.error('Could not update profile', errorMessage(error));
    }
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

  const emailVerified = Boolean(user?.emailVerified);
  const railEnabled = rail.data?.enabled === true;

  return (
    <div className="container">
      <PageHeader eyebrow="Account" title="Settings" description="Profile, security, board preferences and responsible-play controls. Every status line is read from the server." />

      <div className="tabs settings-tabs" role="tablist" aria-label="Settings sections">
        {SETTING_TABS.map((entry) => (
          <button key={entry.id} id={`settings-tab-${entry.id}`} className={`tab ${tab === entry.id ? 'active' : ''}`} role="tab"
            aria-selected={tab === entry.id} aria-controls={`settings-panel-${entry.id}`} onClick={() => selectTab(entry.id)}>{entry.label}</button>
        ))}
      </div>

      {tab === 'account' && <div className="split" id="account" role="tabpanel" aria-labelledby="settings-tab-account">
        <div className="stack">
          <section className="card"><div className="card-header"><h2 className="card-title">Profile</h2>
            <span className={`pill ${emailVerified ? 'pill-success' : 'pill-accent'}`} data-testid="email-status">Email: {emailVerified ? 'verified' : 'unverified'}</span></div>
            <div className="stack">
              <label className="field"><span className="field-label">Display name</span>
                <input className="input" value={profile.displayName} maxLength={48}
                  aria-invalid={displayNameError ? true : undefined}
                  aria-describedby={displayNameError ? 'profile-display-name-error' : undefined}
                  onChange={(e) => { setProfile((p) => ({ ...p, displayName: e.target.value })); setDisplayNameError(null); }} />
                {displayNameError && <span className="field-error" id="profile-display-name-error" role="alert">{displayNameError}</span>}
              </label>
              <label className="field"><span className="field-label">Bio</span><textarea className="textarea" value={profile.bio} onChange={(e) => setProfile((p) => ({ ...p, bio: e.target.value }))} maxLength={500} /></label>
              <label className="field"><span className="field-label">Avatar URL (optional)</span><input className="input" type="url" value={profile.avatarUrl} onChange={(e) => setProfile((p) => ({ ...p, avatarUrl: e.target.value }))} placeholder="https://…" /></label>
              <label className="field"><span className="field-label">Year of birth (optional)</span>
                <input className="input" inputMode="numeric" maxLength={4} value={profile.birthYear} placeholder="1998"
                  onChange={(e) => setProfile((p) => ({ ...p, birthYear: e.target.value.replace(/\D/g, '').slice(0, 4) }))} />
                <span className="field-hint">Four digits from 1900 through {new Date().getUTCFullYear()}, or blank. Used only for FIDE's junior coefficient and never shown publicly.</span></label>
              <div className="row-wrap">
                <button className="btn btn-primary" onClick={() => void saveProfile()} disabled={busy}>Save profile</button>
                {!emailVerified && <button className="btn" onClick={() => void sendVerificationEmail()} disabled={busy}>Resend verification email</button>}
              </div>
              {/* Permanent, not a toast: the player may only check their inbox an
                  hour later, long after a toast has gone. */}
              {!emailVerified && (
                <p className="field-hint spam-note" data-testid="spam-note-verify">
                  <Icon name="mail" size={14} aria-hidden="true" /> Didn&rsquo;t receive it? Check your Spam or Junk folder.
                </p>
              )}
            </div>
          </section>

          {railEnabled && <section className="card">
            <details>
              <summary className="small" style={{ cursor: 'pointer' }}>Mobile-money details (EcoCash / InnBucks)</summary>
              <div className="stack" style={{ marginTop: '.75rem' }}>
                <label className="field"><span className="field-label">Legal name</span><input className="input" value={mobileMoney.legalName} onChange={e=>setMobileMoney(v=>({...v,legalName:e.target.value}))} maxLength={120} /></label>
                <label className="field"><span className="field-label">Mobile-money number</span><input className="input" type="tel" inputMode="tel" autoComplete="tel" aria-describedby="mobile-money-number-hint" value={mobileMoney.mobileMoneyNumber} onChange={e=>setMobileMoney(v=>({...v,mobileMoneyNumber:e.target.value}))} placeholder="+263771234567" maxLength={13} /><span className="field-hint" id="mobile-money-number-hint">Zimbabwe mobile numbers only: +2637 followed by 8 digits.</span></label>
                <label className="field"><span className="field-label">Preferred provider</span><select className="select" value={mobileMoney.provider} onChange={e=>setMobileMoney(v=>({...v,provider:e.target.value as 'ecocash'|'innbucks'}))}><option value="ecocash">EcoCash</option><option value="innbucks">InnBucks</option></select></label>
                <button className="btn" onClick={()=>void saveMobileMoney()} disabled={busy}>Save mobile-money details</button>
              </div>
            </details>
          </section>}
        </div>

        <div className="stack">
          <section className="card"><div className="card-header"><h2 className="card-title">Country, timezone &amp; currency</h2><span className="pill">Voluntary</span></div>
            <div className="stack">
              <label className="field"><span className="field-label">Country of residence</span>
                <select className="select" value={international.country} onChange={(e) => setInternational((v) => ({ ...v, country: e.target.value, countryShared: e.target.value === 'ZZ' ? false : v.countryShared }))}>
                  {countryOptions().map((option) => <option key={option.code} value={option.code}>{option.flag} {option.label}</option>)}
                </select></label>
              <label className="checkbox"><input type="checkbox" checked={international.countryShared} disabled={international.country === 'ZZ'} onChange={(e) => setInternational((v) => ({ ...v, countryShared: e.target.checked }))} /> Show my country flag publicly</label>
              <label className="field"><span className="field-label">IANA timezone</span>
                <input className="input" value={international.timezone} onChange={(e) => setInternational((v) => ({ ...v, timezone: e.target.value }))} placeholder={browserTimeZone()} />
                <span className="field-hint">Current local time: {formatLocalDateTime(new Date(), international.timezone)}</span></label>
              <label className="checkbox"><input type="checkbox" checked={international.timezoneShared} onChange={(e) => setInternational((v) => ({ ...v, timezoneShared: e.target.checked }))} /> Share my timezone with opponents</label>
              <label className="field"><span className="field-label">Account currency</span>
                <select className="select" value={international.accountCurrency} onChange={(e) => setInternational((v) => ({ ...v, accountCurrency: e.target.value }))}>
                  <option value="USD">USD — US dollar</option>
                </select>
                <span className="field-hint">Display preference only. Your balance stays in USD; nothing is converted behind your back.</span></label>
              <button className="btn btn-primary" onClick={() => void saveInternational()} disabled={busy}>Save regional preferences</button>
            </div>
          </section>

          <section className="card"><div className="card-header"><h2 className="card-title">Session</h2></div>
            <div className="spread">
              <div className="min-w-0"><strong className="small">Signed in as {user?.username}</strong>
                <div className="tiny muted">Free chess stays available with or without a wallet.</div></div>
              <button className="btn btn-danger btn-sm" onClick={() => void signOut()}>Log out</button>
            </div>
          </section>
        </div>
      </div>}

      {tab === 'security' && <div className="split" id="security" role="tabpanel" aria-labelledby="settings-tab-security">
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
            <div className="stack" style={{ gap: '.5rem' }}>{sessions.data?.items.map((session) => {
              const device = describeUserAgent(typeof session.user_agent === 'string' ? session.user_agent : null);
              const current = session.current === true;
              return (
                <div className="alert session-row" key={String(session.id)}>
                  <div className="spread" style={{ gap: '.5rem', flexWrap: 'wrap' }}>
                    <span className="session-device">
                      <Icon name={device.mobile ? 'user' : 'settings'} size={15} />
                      <strong>{device.label}</strong>
                      {current && <span className="pill pill-success" data-testid="current-session">This device</span>}
                    </span>
                    <span className="tiny muted">Started {new Date(String(session.created_at)).toLocaleString()}</span>
                  </div>
                  <div className="spread" style={{ gap: '.5rem', flexWrap: 'wrap', marginTop: '.35rem' }}>
                    <span className="tiny muted">Last seen {session.last_seen_at ? new Date(String(session.last_seen_at)).toLocaleString() : '—'}</span>
                    <button className="btn btn-sm" disabled={current}
                      title={current ? 'Sign out to end this session' : undefined}
                      onClick={() => void api(`/auth/sessions/${String(session.id)}`, { method: 'DELETE' }).then(() => sessions.refetch())}>
                      {current ? 'Current' : 'Revoke'}
                    </button>
                  </div>
                </div>
              );
            })}</div>
          </section>
        </div>
        <aside className="card"><div className="card-header"><h2 className="card-title">Multi-factor authentication</h2><span className={`pill ${mfaEnabled ? 'pill-success' : 'pill-danger'}`}>{mfaEnabled ? 'Enabled' : 'Disabled'}</span></div>
          {!mfaEnabled && !mfa && <div className="stack"><p className="small soft">{user?.role === 'admin' ? 'Required in production: set up an authenticator to unlock privileged administrator controls.' : 'Optional: add an authenticator to protect your sign-ins.'}</p><button className="btn btn-primary" onClick={() => void setupMfa()}>Set up MFA</button></div>}
          {mfa && <div className="stack"><div className="alert alert-warning"><strong>Save this secret securely.</strong> It is shown once and stored encrypted on the server.</div>
            <label className="field"><span className="field-label">Base32 secret</span><input className="input mono small" readOnly value={mfa.secret} /></label>
            <label className="field"><span className="field-label">otpauth URI</span><textarea className="textarea pgn-box mono" readOnly value={mfa.otpauthUrl} /></label>
            <label className="field"><span className="field-label">Six-digit code</span><input className="input mono" inputMode="numeric" maxLength={6} value={mfaCode} onChange={(e) => setMfaCode(e.target.value)} /></label>
            <button className="btn btn-primary" onClick={() => void enableMfa()} disabled={mfaCode.length !== 6}>Verify and enable</button></div>}
          {mfaEnabled && <div className="stack"><p className="small soft">{user?.role === 'admin' ? 'MFA is checked at sign-in and again for privileged administrator actions.' : 'MFA is checked when you sign in.'}</p>
            <label className="field"><span className="field-label">Current MFA code</span><input className="input mono" inputMode="numeric" maxLength={6} value={mfaDisableCode} onChange={(e) => setMfaDisableCode(e.target.value)} /></label>
            <label className="field"><span className="field-label">Password</span><input className="input" type="password" value={mfaDisablePassword} onChange={(e) => setMfaDisablePassword(e.target.value)} /></label>
            <button className="btn btn-danger" onClick={() => void disableMfa()} disabled={mfaDisableCode.length !== 6 || !mfaDisablePassword}>Disable MFA</button></div>}
          <hr />
          <button className="btn btn-danger btn-block" onClick={() => void signOut()}>Log out</button>
        </aside>
      </div>}

      {tab === 'board' && <div className="split" id="board" role="tabpanel" aria-labelledby="settings-tab-board">
        <section className="card"><h2 className="card-title">Appearance</h2><div className="stack">
          <div className="theme-picker" role="radiogroup" aria-label="App theme">
            {APP_THEMES.map((option) => (
              <button key={option.id} type="button" className="theme-card" role="radio" aria-checked={prefs.theme === option.id}
                aria-pressed={prefs.theme === option.id} data-testid={`theme-${option.id}`}
                onClick={() => prefs.setTheme(option.id)}>
                <span className={`theme-swatch theme-swatch-${option.id}`} aria-hidden="true">
                  <span /><span /><span />
                </span>
                <span className="theme-card-copy">
                  <strong>{option.label}</strong>
                  <span className="tiny muted">{option.note}</span>
                </span>
                {prefs.theme === option.id && <Icon name="check" size={16} />}
              </button>
            ))}
          </div>
          <p className="tiny muted" style={{ margin: 0 }}>
            Also available from the sun/moon button in the header, which cycles all three.
          </p>
          <label className="field"><span className="field-label">Board theme</span><select className="select" value={prefs.boardTheme} onChange={(e) => prefs.set('boardTheme', e.target.value as typeof prefs.boardTheme)}>{BOARD_THEMES.map((theme) => <option key={theme.id} value={theme.id}>{theme.label}</option>)}</select></label>
          <label className="field"><span className="field-label">Piece theme</span><select className="select" value={prefs.pieceTheme} onChange={(e) => prefs.set('pieceTheme', e.target.value as typeof prefs.pieceTheme)}>{PIECE_THEMES.map((theme) => <option key={theme.id} value={theme.id}>{theme.label}</option>)}</select></label>
          <Link className="btn btn-sm" to="/boards"><Icon name="board" size={16} /> Open the board studio</Link>
        </div></section>
        <aside className="card"><h2 className="card-title">Board behaviour</h2><div className="stack" style={{ gap: '.7rem' }}>
          <label className="checkbox"><input type="checkbox" checked={prefs.showCoordinates} onChange={(e) => prefs.set('showCoordinates', e.target.checked)} /> Show coordinates</label>
          <label className="checkbox"><input type="checkbox" checked={prefs.showLegalMoves} onChange={(e) => prefs.set('showLegalMoves', e.target.checked)} /> Highlight legal moves</label>
          <label className="checkbox"><input type="checkbox" checked={prefs.animations && !prefs.reducedMotion} disabled={prefs.reducedMotion} onChange={(e) => prefs.set('animations', e.target.checked)} /> Piece animations {prefs.reducedMotion && <span className="tiny muted">(disabled by reduced motion)</span>}</label>
          <SoundPreference />
          <label className="checkbox"><input type="checkbox" checked={prefs.premoves} onChange={(e) => prefs.set('premoves', e.target.checked)} /> Allow premoves in live games</label>
          <p className="tiny muted" style={{ marginBottom: 0 }}>Saved in this browser on this device.</p>
        </div></aside>
        <div style={{ gridColumn: '1 / -1' }}>
          <WallpaperSettings />
        </div>
        <div style={{ gridColumn: '1 / -1' }}>
          <PrivacyPreferences />
        </div>
      </div>}

      {tab === 'limits' && <div className="split" id="limits" role="tabpanel" aria-labelledby="settings-tab-limits">
        <div className="stack">
          <section className="card"><div className="card-header"><h2 className="card-title">Server-enforced limits</h2></div>
            <div className="grid-2">
              <label className="field"><span className="field-label">Daily deposit limit (USD)</span><input className="input" type="number" min="0" step="1" value={limits.deposit} onChange={(e) => setLimits((l) => ({ ...l, deposit: e.target.value }))} placeholder="No limit" /></label>
              <label className="field"><span className="field-label">Daily stake limit (USD)</span><input className="input" type="number" min="0" step="1" value={limits.stake} onChange={(e) => setLimits((l) => ({ ...l, stake: e.target.value }))} placeholder="No limit" /></label>
            </div>
            <button className="btn btn-primary" style={{ marginTop: '.75rem' }} onClick={() => void saveLimits()} disabled={busy}>Save limits</button>
            <p className="tiny muted" style={{ marginBottom: 0, marginTop: '.6rem' }}>Leave a field empty to remove that limit. Lowering a limit is immediate.</p>
          </section>
          <section className="card"><div className="card-header"><h2 className="card-title">Active restrictions</h2></div>
            {restrictions.data?.items.length === 0 && <p className="small muted">No active restrictions.</p>}
            {restrictions.data?.items.map((item) => <div className="alert" key={String(item.id)}>
              <strong>{String(item.type).replaceAll('_', ' ')}</strong><div className="tiny muted">Value: {item.value_cents === null ? 'n/a' : `$${(Number(item.value_cents) / 100).toFixed(2)}`} · Expires: {item.expires_at ? new Date(String(item.expires_at)).toLocaleDateString() : 'no expiry'}</div>
            </div>)}
          </section>
          <section className="card"><div className="card-header"><h2 className="card-title">Platform status</h2><Link className="btn btn-sm" to="/legal">Legal &amp; compliance</Link></div>
            <div className="stack" style={{ gap: '.5rem' }}>
              <div className={`alert ${status.data?.realMoneyEnabled ? 'alert-danger' : 'alert-success'}`}><strong>{status.data?.realMoneyEnabled ? 'Authorised real-money mode' : 'Real money disabled'}</strong><div className="small">{status.data?.legalNotice}</div></div>
              <div className="row-wrap">
                <span className="pill">Mode {status.data?.mode ?? '—'}</span>
                <span className="pill">Fee {status.data ? `${status.data.feeBps / 100}%` : '—'}</span>
                <span className="pill">Engine {status.data?.engine?.available ? 'available' : 'unavailable'}</span>
              </div>
            </div>
          </section>
        </div>
        <aside className="card"><h2 className="card-title">Self-exclusion</h2>
          <p className="small soft">Activating self-exclusion suspends your account, revokes all sessions and blocks competitions for a 180-day cooling-off period. This action is not reversible from the browser.</p>
          <label className="field"><span className="field-label">Reason (private, audited)</span><textarea className="textarea" value={excludeReason} onChange={(e) => setExcludeReason(e.target.value)} minLength={8} /></label>
          <button className="btn btn-danger btn-block" style={{ marginTop: '.75rem' }} onClick={() => setConfirmExclude(true)} disabled={excludeReason.trim().length < 8}>Activate self-exclusion</button>
          <hr />
          <p className="small soft" style={{ marginBottom: 0 }}>Read the <Link to="/legal">legal and responsible-play notice</Link> for limits, disputes and how paid play would be authorised.</p>
        </aside>
      </div>}

      <ConfirmDialog open={confirmExclude} onClose={() => setConfirmExclude(false)} onConfirm={selfExclude}
        title="Activate self-exclusion?" message="Your account will be suspended and all sessions revoked for 180 days. Contact an administrator after the cooling-off period." confirmLabel="Self-exclude" danger />
    </div>
  );
}
