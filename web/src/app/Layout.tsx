import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import type { NotificationView, PlatformStatus } from '@shared/contracts';
import { api } from '../lib/api';
import { summarizeMode } from '../lib/platformMode';
import { useAuth } from './AuthProvider';
import { useToast } from './ToastProvider';
import { APP_THEMES, usePreferences, type AppThemeOption, type ThemeName } from './ThemeProvider';
import { Icon } from '../components/Icon';
import { BrandLogo } from '../components/BrandLogo';
import { InstallAppButton } from '../components/InstallAppButton';
import { AppErrorBoundary } from '../components/AppErrorBoundary';
import { DeviceStatusBar } from '../components/DeviceStatusBar';
import { SignalBars } from '../components/SignalBars';
import { prefetchRoute } from '../lib/prefetch';
import { PlayerSearch } from '../features/match/PlayerSearch';
import { ChallengeInboxBadge } from '../features/match/IncomingChallenges';
import { useQueryClient } from '@tanstack/react-query';

// Four destinations stay on the bar; the rest live behind "More" so the header
// never wraps on a laptop and the mobile drawer stays a single scroll.
const NAV = [
  { to: '/play', label: 'Play', icon: 'board' },
  { to: '/competitions', label: 'Compete', icon: 'trophy' },
  { to: '/puzzles', label: 'Puzzles', icon: 'puzzle' },
  { to: '/learn', label: 'Learn', icon: 'book' },
];
const NAV_MORE = [
  { to: '/tournaments', label: 'Tournaments', icon: 'leaderboard' },
  { to: '/bots', label: 'Bot ladder', icon: 'robot' },
  { to: '/exhibitions', label: 'Bot exhibitions', icon: 'eye' },
  { to: '/train', label: 'Practice the engine', icon: 'play' },
  { to: '/analysis', label: 'Analysis board', icon: 'analysis' },
  { to: '/boards', label: 'Board studio', icon: 'board' },
  { to: '/leaderboard', label: 'Leaderboard', icon: 'leaderboard' },
  { to: '/about', label: 'About', icon: 'info' },
  { to: '/support', label: 'Support', icon: 'support' },
];

const BANNER_DISMISSED_KEY = 'rs_status_banner_dismissed';

/** The order the header toggle walks: emerald → slate → light → emerald. */
const NEXT_THEME: Record<ThemeName, AppThemeOption> = {
  emerald: APP_THEMES[1],
  slate: APP_THEMES[2],
  light: APP_THEMES[0],
};

/**
 * The compliance line, where compliance is actually being decided: the wallet,
 * and the create-game form once a stake is chosen. Showing it above every page
 * cost a phone about fifty pixels of board for information that only matters at
 * the moment money is involved.
 */
function StatusBanner() {
  const { data } = useQuery({ queryKey: ['platform-status'], queryFn: () => api<PlatformStatus>('/status'), staleTime: 60_000 });
  // The compliance strip is one slim line and can be dismissed: on a 900px-tall
  // laptop every pixel above the board counted against the bottom ranks.
  const [dismissed, setDismissed] = useState(() => {
    try { return window.localStorage.getItem(BANNER_DISMISSED_KEY) === '1'; } catch { return false; }
  });
  if (!data || dismissed) return null;
  const mode = summarizeMode(data);
  return (
    <div className="status-banner" data-mode={mode.key}>
      <div className="container status-banner-inner">
        <span className={`pill ${mode.tone}`}>{mode.label}</span>
        <span className="status-banner-message">{mode.message}</span>
        <Link to="/legal#compliance" className="small">Compliance details</Link>
        <button className="status-banner-close" type="button" aria-label="Dismiss compliance notice"
          onClick={() => {
            setDismissed(true);
            try { window.localStorage.setItem(BANNER_DISMISSED_KEY, '1'); } catch { /* storage may be blocked */ }
          }}>
          <Icon name="close" size={14} />
        </button>
      </div>
    </div>
  );
}

function Notifications({ open, setOpen }: { open: boolean; setOpen: (open: boolean) => void }) {
  const { user } = useAuth();
  const { data, refetch } = useQuery({
    queryKey: ['notifications'],
    queryFn: () => api<{ items: NotificationView[]; unread: number }>('/notifications'),
    enabled: !!user,
    refetchInterval: 20_000,
  });
  if (!user) return null;
  const unread = data?.unread ?? 0;
  return (
    <div className="notification-menu">
      <button className="btn btn-icon btn-ghost" aria-label={`Notifications, ${unread} unread`} aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="bell" size={19} />{unread > 0 && <span className="badge" style={{ position: 'absolute', transform: 'translate(10px,-10px)' }}>{unread}</span>}
      </button>
      {open && (
        <div className="notification-popover" role="region" aria-label="Notifications">
          <div className="spread" style={{ padding: '.4rem' }}>
            <strong>Notifications</strong>
            <button className="btn btn-sm btn-ghost" onClick={() => void api('/notifications/read-all', { method: 'POST', body: {} }).then(() => refetch())}>Mark all read</button>
          </div>
          {!data?.items.length && <p className="small muted" style={{ padding: '.5rem' }}>No notifications yet.</p>}
          {data?.items.slice(0, 12).map((item) => (
            <div className={`notification-item ${item.readAt ? '' : 'unread'}`} key={item.id}>
              <div className="spread"><strong className="small">{item.title}</strong><span className="tiny muted">{new Date(item.createdAt).toLocaleDateString()}</span></div>
              <div className="small soft">{item.body}</div>
              {item.link && <Link className="tiny" to={item.link} onClick={() => setOpen(false)}>Open</Link>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Thumb-reachable primary navigation on phones. Signed out, "Home" is the
 * landing page. Signed in there is no Home at all: "/" sends a signed-in
 * player straight to /play, so the dock is the five things they actually do
 * — Play, Compete, Puzzles, Bots, Me.
 */
function MobileTabBar({ signedIn, username }: { signedIn: boolean; username?: string }) {
  const tabs = signedIn
    ? [
        { to: '/play', label: 'Play', icon: 'board', end: false },
        { to: '/competitions', label: 'Compete', icon: 'trophy', end: false },
        { to: '/puzzles', label: 'Puzzles', icon: 'puzzle', end: false },
        { to: '/bots', label: 'Bots', icon: 'robot', end: false },
        { to: `/profile/${encodeURIComponent(username ?? '')}`, label: 'Me', icon: 'user', end: false },
      ]
    : [
        { to: '/', label: 'Home', icon: 'home', end: true },
        { to: '/play', label: 'Play', icon: 'board', end: false },
        { to: '/competitions', label: 'Compete', icon: 'trophy', end: false },
        { to: '/puzzles', label: 'Puzzles', icon: 'puzzle', end: false },
        { to: '/auth', label: 'Sign in', icon: 'user', end: false },
      ];
  return (
    <nav className="dock-nav" aria-label="Primary">
      {tabs.map((tab) => (
        <NavLink key={tab.label} to={tab.to} end={tab.end}
          className={({ isActive }) => `dock-item${isActive ? ' active' : ''}`}>
          <Icon name={tab.icon} size={20} />
          <span>{tab.label}</span>
        </NavLink>
      ))}
    </nav>
  );
}

export function Layout() {
  const { user, logout, refresh } = useAuth();
  const { theme, toggleTheme } = usePreferences();
  const toast = useToast();
  const queryClient = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [userMenu, setUserMenu] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [temporaryPassword, setTemporaryPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [passwordBusy, setPasswordBusy] = useState(false);
  const signOut = () => {
    // logout() clears the local session synchronously; navigation must not wait
    // for the request, or a slow logout leaves the signed-in page on screen.
    const pending = logout();
    navigate('/', { replace: true });
    void pending.catch(() => toast.error('Sign out may not have completed', 'Reload the page and try again.'));
  };
  const adminRouteBlocked = user?.role === 'admin' && !location.pathname.startsWith('/admin');
  // A live game owns the whole screen: the dock would sit on top of the board and
  // the clocks. Money pages are where the compliance line earns its space.
  const inActiveGame = /^\/game\/[^/]+/.test(location.pathname);
  const moneyPage = /^\/(wallet|agent)/.test(location.pathname);
  useEffect(() => {
    setMobileOpen(false); setUserMenu(false); setMoreOpen(false); window.scrollTo({ top: 0, behavior: 'auto' });
    if (adminRouteBlocked) navigate('/admin', { replace: true });
  }, [location.pathname, location.hash, adminRouteBlocked, navigate]);

  return (
    <div className="app-shell" data-in-game={inActiveGame ? 'true' : 'false'}>
      {/* Decorative: the wallpaper is painted behind everything, dimmed so cards
          and the board stay legible in both themes. */}
      <div className="app-wallpaper" aria-hidden="true">
        <div className="app-wallpaper-image" />
        <div className="app-wallpaper-dim" />
      </div>
      <a className="skip-link" href="#main-content">Skip to main content</a>
      {moneyPage && <StatusBanner />}
      <header className="site-header">
        <div className="container header-inner">
          <BrandLogo to={user ? '/play' : '/'} />
          <nav className="main-nav" aria-label="Main navigation">
            {user?.role === 'admin' ? <NavLink to="/admin" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>Admin dashboard</NavLink> : <>
              {NAV.map((item) => <NavLink key={item.to} to={item.to}
                onMouseEnter={() => prefetchRoute(item.to, queryClient)}
                onFocus={() => prefetchRoute(item.to, queryClient)}
                className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
                {item.label}
              </NavLink>)}
              <div className="notification-menu">
                <button className="nav-link nav-more" aria-expanded={moreOpen} onClick={() => setMoreOpen((value) => !value)}>
                  More <span className="caret" aria-hidden="true">▾</span>
                </button>
                {moreOpen && (
                  <div className="notification-popover nav-more-menu" role="menu">
                    {NAV_MORE.map((item) => (
                      <Link key={item.to} className="nav-link" to={item.to} role="menuitem"
                        onMouseEnter={() => prefetchRoute(item.to, queryClient)}
                        onFocus={() => prefetchRoute(item.to, queryClient)}
                        onClick={() => setMoreOpen(false)}>
                        <Icon name={item.icon} size={16} /> {item.label}
                      </Link>
                    ))}
                  </div>
                )}
              </div>
            </>}
          </nav>
          <div className="header-actions">
            {user?.role !== 'admin' && <><span className="header-status"><DeviceStatusBar showReminders={false} /></span>
            <span className="header-install"><InstallAppButton /></span></>}
            {/* Finding a player and answering an invitation are both one tap from
                anywhere: an invitation only lasts five minutes. */}
            {user && user.role !== 'admin' && <span className="header-search-slot"><PlayerSearch variant="header" /></span>}
            {user?.role !== 'admin' && <ChallengeInboxBadge />}
            {/* Connection trouble is reported here and nowhere else: no banner
                ever appears over a board. */}
            <SignalBars />
            {/* One tap walks the three looks in order; Settings names them. */}
            <button className="btn btn-icon btn-ghost" onClick={toggleTheme} aria-label={`Switch to ${NEXT_THEME[theme].label} theme`}
              title={`Look: ${APP_THEMES.find((entry) => entry.id === theme)?.label ?? ''} — tap for ${NEXT_THEME[theme].label}`}>
              <Icon name={theme === 'light' ? 'moon' : 'sun'} size={19} />
            </button>
            {user?.role !== 'admin' && <Notifications open={notificationsOpen} setOpen={(open) => { setNotificationsOpen(open); if (open) setUserMenu(false); }} />}
            {user ? (
              <div className="notification-menu">
                <button className="btn btn-sm" aria-expanded={userMenu} onClick={() => { setUserMenu((v) => !v); setNotificationsOpen(false); }}>
                  <span className="avatar" style={{ width: 24, height: 24, fontSize: '.7rem' }}>{user.username.slice(0, 1).toUpperCase()}</span>
                  <span className="btn-label">{user.username}</span>
                </button>
                {userMenu && (
                  <div className="notification-popover" style={{ width: 220 }}>
                    {user.role === 'admin' ? <>
                      <Link className="nav-link" to="/admin"><Icon name="shield" size={16} /> Admin dashboard</Link>
                    </> : <>
                      <Link className="nav-link" to={`/profile/${user.username}`}><Icon name="user" size={16} /> Profile</Link>
                      <Link className="nav-link" to="/history"><Icon name="clock" size={16} /> Game history</Link>
                      <Link className="nav-link" to="/wallet"><Icon name="wallet" size={16} /> Wallet</Link>
                      <Link className="nav-link" to="/settings"><Icon name="settings" size={16} /> Settings</Link>
                      <Link className="nav-link" to="/support"><Icon name="support" size={16} /> Support</Link>
                      {user.role === 'agent' && <Link className="nav-link" to="/agent"><Icon name="wallet" size={16} /> Agent</Link>}
                    </>}
                    <button className="nav-link" style={{ width: '100%', border: 0, background: 'transparent', textAlign: 'left' }}
                      onClick={() => { setUserMenu(false); signOut(); }}>Log out</button>
                  </div>
                )}
              </div>
            ) : (
              <>
                <Link className="btn btn-ghost btn-sm header-signin" to="/auth">Sign in</Link>
                <Link className="btn btn-primary btn-sm header-signup" to="/auth?mode=register">Create account</Link>
              </>
            )}
            <button className="btn btn-icon btn-ghost mobile-nav-toggle" onClick={() => setMobileOpen((v) => !v)} aria-label="Toggle navigation" aria-expanded={mobileOpen}>
              <Icon name={mobileOpen ? 'close' : 'menu'} size={20} />
            </button>
          </div>
        </div>
        {mobileOpen && (
          <div className="container mobile-nav" aria-label="Mobile navigation">
            {user?.role === 'admin' ? <Link className="nav-link" to="/admin"><Icon name="shield" size={16} />Admin dashboard</Link> : <>{[...NAV, ...NAV_MORE].map((item) => <NavLink key={item.to} to={item.to} className="nav-link"><Icon name={item.icon} size={16} />{item.label}</NavLink>)}
            <Link className="nav-link" to="/wallet"><Icon name="wallet" size={16} />Wallet</Link>
            <Link className="nav-link" to="/help"><Icon name="help" size={16} />Help centre</Link>
            {user?.role === 'agent' && <Link className="nav-link" to="/agent"><Icon name="wallet" size={16} />Agent</Link>}</>}
            {/* Signed-out and install actions live here on phones so the header
                stays a single 56px row instead of wrapping into two. */}
            {user && user.role !== 'admin' && <div className="mobile-nav-search"><PlayerSearch /></div>}
            <div className="mobile-nav-extras">
              {!user && <>
                <Link className="btn btn-ghost btn-sm" to="/auth">Sign in</Link>
                <Link className="btn btn-primary btn-sm" to="/auth?mode=register">Create account</Link>
              </>}
              {user?.role !== 'admin' && <InstallAppButton />}
            </div>
          </div>
        )}
      </header>
      <main className="site-main" id="main-content">
        <AppErrorBoundary key={location.pathname}>
          {adminRouteBlocked ? <div className="container"><div className="card" role="status"><span className="loading" /> Opening Admin dashboard…</div></div> : <Outlet />}
        </AppErrorBoundary>
      </main>
      {user?.role !== 'admin' && !inActiveGame && <MobileTabBar signedIn={Boolean(user)} username={user?.username} />}
      {user?.role !== 'admin' && <footer className="site-footer">
        <div className="container footer-grid">
          <div className="footer-brand">
            <BrandLogo to={user ? '/play' : '/'} size="sm" />
            <p className="small muted footer-tagline" style={{ marginTop: '.75rem' }}>Play, learn, and compete in real-time chess.</p>
          </div>
          <div className="footer-links"><strong>Play</strong><Link to="/play">Lobby</Link><Link to="/competitions">Competitions</Link><Link to="/puzzles">Puzzles</Link><Link to="/train">Practice the engine</Link><Link to="/boards">Board studio</Link><Link to="/leaderboard">Leaderboard</Link></div>
          <div className="footer-links"><strong>Account</strong><Link to="/wallet">Wallet</Link><Link to="/history">History</Link><Link to="/settings">Settings</Link><Link to="/help">Help</Link></div>
          <div className="footer-links"><strong>Company</strong><Link to="/about">About</Link><Link to="/support">Support</Link><Link to="/help">Help centre</Link><Link to="/about">How it works</Link></div>
          <div className="footer-links"><strong>Legal</strong><Link to="/legal#terms">Terms</Link><Link to="/legal#privacy">Privacy</Link><Link to="/legal#responsible">Responsible play</Link><Link to="/legal#compliance">Compliance</Link><Link to="/legal#licences">Licences</Link></div>
        </div>
        <div className="container small muted" style={{ marginTop: '1.5rem', borderTop: '1px solid var(--border)', paddingTop: '1rem' }}>
          <span className="footer-fineprint">UniChess is a software implementation, not legal advice. Cash matches open only where authorised. Stockfish is GPL-3.0 licensed — see <Link to="/legal#licences">licences</Link>.</span>
        </div>
      </footer>}
      {user?.mustChangePassword && <div className="modal-backdrop" role="presentation"><section className="modal card" role="dialog" aria-modal="true" aria-labelledby="temporary-password-title"><h2 id="temporary-password-title">Change your temporary password</h2><p className="small soft">Set a strong new password before using administrator, wallet, or game actions.</p><form className="stack" onSubmit={(event)=>{event.preventDefault();setPasswordError('');setPasswordBusy(true);void api('/auth/change-password',{method:'POST',body:{currentPassword:temporaryPassword,newPassword}}).then(async()=>{await refresh();navigate('/admin',{replace:true});}).catch((error:unknown)=>setPasswordError(error instanceof Error?error.message:'Password change failed')).finally(()=>setPasswordBusy(false));}}><label className="field"><span className="field-label">Temporary password</span><input className="input" type="password" required autoComplete="current-password" value={temporaryPassword} onChange={e=>setTemporaryPassword(e.target.value)} /></label><label className="field"><span className="field-label">New strong password</span><input className="input" type="password" required minLength={12} autoComplete="new-password" value={newPassword} onChange={e=>setNewPassword(e.target.value)} /></label>{passwordError&&<p className="alert alert-danger">{passwordError}</p>}<button className="btn btn-primary" disabled={passwordBusy||!newPassword||newPassword===temporaryPassword}>{passwordBusy?'Updating…':'Change password and continue'}</button></form></section></div>}
    </div>
  );
}
