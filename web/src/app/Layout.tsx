import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import type { NotificationView, PlatformStatus } from '@shared/contracts';
import { api } from '../lib/api';
import { useAuth } from './AuthProvider';
import { useToast } from './ToastProvider';
import { usePreferences } from './ThemeProvider';
import { Icon } from '../components/Icon';
import { InstallAppButton } from '../components/InstallAppButton';
import { AppErrorBoundary } from '../components/AppErrorBoundary';

const NAV = [
  { to: '/play', label: 'Play', icon: 'board' },
  { to: '/competitions', label: 'Competitions', icon: 'trophy' },
  { to: '/tournaments', label: 'Tournaments', icon: 'leaderboard' },
  { to: '/puzzles', label: 'Puzzles', icon: 'puzzle' },
  { to: '/learn', label: 'Learn', icon: 'book' },
  { to: '/train', label: 'Practice', icon: 'play' },
  { to: '/analysis', label: 'Analysis', icon: 'analysis' },
  { to: '/leaderboard', label: 'Leaderboard', icon: 'leaderboard' },
];

const BANNER_DISMISSED_KEY = 'rs_status_banner_dismissed';

function StatusBanner() {
  const { data } = useQuery({ queryKey: ['platform-status'], queryFn: () => api<PlatformStatus>('/status'), staleTime: 60_000 });
  // The compliance strip is one slim line and can be dismissed: on a 900px-tall
  // laptop every pixel above the board counted against the bottom ranks.
  const [dismissed, setDismissed] = useState(() => {
    try { return window.localStorage.getItem(BANNER_DISMISSED_KEY) === '1'; } catch { return false; }
  });
  if (!data || dismissed) return null;
  const message = data.mode === 'test'
    ? 'Internal test mode — test credits have no cash value.'
    : data.realMoneyEnabled
      ? 'Authorised real-money mode — 18+ verified players only.'
      : 'Free chess only. Paid competitions stay disabled until legal, age and payment approvals are verified.';
  return (
    <div className="status-banner">
      <div className="container status-banner-inner">
        <span className={`pill ${data.mode === 'test' ? 'pill-accent' : data.realMoneyEnabled ? 'pill-danger' : 'pill-teal'}`}>
          {data.mode === 'test' ? 'Internal test' : data.realMoneyEnabled ? 'Real money' : 'Free chess'}
        </span>
        <span className="status-banner-message">{message}</span>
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

export function Layout() {
  const { user, logout, refresh, mfaEnabled } = useAuth();
  const { theme, toggleTheme } = usePreferences();
  const toast = useToast();
  const location = useLocation();
  const navigate = useNavigate();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [userMenu, setUserMenu] = useState(false);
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
  const adminSetupAllowed = user?.role === 'admin' && !mfaEnabled && location.pathname === '/settings';
  const adminRouteBlocked = user?.role === 'admin' && !location.pathname.startsWith('/admin') && !adminSetupAllowed;
  useEffect(() => {
    setMobileOpen(false); setUserMenu(false); window.scrollTo({ top: 0, behavior: 'auto' });
    if (adminRouteBlocked) navigate('/admin', { replace: true });
  }, [location.pathname, location.hash, adminRouteBlocked, navigate]);

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">Skip to main content</a>
      <StatusBanner />
      <header className="site-header">
        <div className="container header-inner">
          <Link to="/" className="brand" aria-label="Rookstone Arena home">
            <span className="brand-mark" aria-hidden="true">♜</span>
            <span className="brand-text"><strong>Rookstone</strong><span>Arena</span></span>
          </Link>
          <nav className="main-nav" aria-label="Main navigation">
            {user?.role === 'admin' ? <NavLink to="/admin" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>Admin dashboard</NavLink> : NAV.map((item) => <NavLink key={item.to} to={item.to} className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
              {item.label}
            </NavLink>)}
          </nav>
          <div className="header-actions">
            <span className="header-install"><InstallAppButton /></span>
            <button className="btn btn-icon btn-ghost" onClick={toggleTheme} aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}>
              <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={19} />
            </button>
            <Notifications open={notificationsOpen} setOpen={(open) => { setNotificationsOpen(open); if (open) setUserMenu(false); }} />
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
                      {!mfaEnabled && <Link className="nav-link" to="/settings"><Icon name="settings" size={16} /> Set up MFA</Link>}
                    </> : <>
                      <Link className="nav-link" to={`/profile/${user.username}`}><Icon name="user" size={16} /> Profile</Link>
                      <Link className="nav-link" to="/history"><Icon name="clock" size={16} /> Game history</Link>
                      <Link className="nav-link" to="/wallet"><Icon name="wallet" size={16} /> Wallet</Link>
                      <Link className="nav-link" to="/settings"><Icon name="settings" size={16} /> Settings</Link>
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
            {user?.role === 'admin' ? <Link className="nav-link" to="/admin"><Icon name="shield" size={16} />Admin dashboard</Link> : <>{NAV.map((item) => <NavLink key={item.to} to={item.to} className="nav-link"><Icon name={item.icon} size={16} />{item.label}</NavLink>)}
            <Link className="nav-link" to="/wallet"><Icon name="wallet" size={16} />Wallet</Link>
            <Link className="nav-link" to="/train"><Icon name="play" size={16} />Practice the engine</Link>
            <Link className="nav-link" to="/boards"><Icon name="board" size={16} />Board studio</Link>
            <Link className="nav-link" to="/help"><Icon name="help" size={16} />Help</Link>
            {user?.role === 'agent' && <Link className="nav-link" to="/agent"><Icon name="wallet" size={16} />Agent</Link>}</>}
            {/* Signed-out and install actions live here on phones so the header
                stays a single 56px row instead of wrapping into two. */}
            <div className="mobile-nav-extras">
              {!user && <>
                <Link className="btn btn-ghost btn-sm" to="/auth">Sign in</Link>
                <Link className="btn btn-primary btn-sm" to="/auth?mode=register">Create account</Link>
              </>}
              <InstallAppButton />
            </div>
          </div>
        )}
      </header>
      <main className="site-main" id="main-content">
        <AppErrorBoundary key={location.pathname}>
          {adminRouteBlocked ? <div className="container"><div className="card" role="status"><span className="loading" /> Opening Admin dashboard…</div></div> : <Outlet />}
        </AppErrorBoundary>
      </main>
      <footer className="site-footer">
        <div className="container footer-grid">
          <div>
            <Link to="/" className="brand"><span className="brand-mark">♜</span><span className="brand-text"><strong>Rookstone</strong><span>Arena</span></span></Link>
            <p className="small muted" style={{ marginTop: '.75rem' }}>Original competitive chess with an authoritative server. No fake opponents, balances or engine evaluations.</p>
          </div>
          <div className="footer-links"><strong>Play</strong><Link to="/play">Lobby</Link><Link to="/competitions">Competitions</Link><Link to="/puzzles">Puzzles</Link><Link to="/train">Practice the engine</Link><Link to="/boards">Board studio</Link><Link to="/leaderboard">Leaderboard</Link></div>
          <div className="footer-links"><strong>Account</strong><Link to="/wallet">Wallet</Link><Link to="/history">History</Link><Link to="/settings">Settings</Link><Link to="/help">Help</Link></div>
          <div className="footer-links"><strong>Legal</strong><Link to="/legal#terms">Terms</Link><Link to="/legal#privacy">Privacy</Link><Link to="/legal#responsible">Responsible play</Link><Link to="/legal#compliance">Compliance</Link><Link to="/legal#licences">Licences</Link></div>
        </div>
        <div className="container small muted" style={{ marginTop: '1.5rem', borderTop: '1px solid var(--border)', paddingTop: '1rem' }}>
          Rookstone Arena is a software implementation, not legal advice. Real-money competitions remain disabled until independently verified authorisation. Stockfish is GPL-3.0 licensed.
        </div>
      </footer>
      {user?.mustChangePassword && <div className="modal-backdrop" role="presentation"><section className="modal card" role="dialog" aria-modal="true" aria-labelledby="temporary-password-title"><h2 id="temporary-password-title">Change your temporary password</h2><p className="small soft">Set a strong new password before using administrator, wallet, or game actions.</p><form className="stack" onSubmit={(event)=>{event.preventDefault();setPasswordError('');setPasswordBusy(true);void api('/auth/change-password',{method:'POST',body:{currentPassword:temporaryPassword,newPassword}}).then(async()=>{await refresh();navigate('/admin',{replace:true});}).catch((error:unknown)=>setPasswordError(error instanceof Error?error.message:'Password change failed')).finally(()=>setPasswordBusy(false));}}><label className="field"><span className="field-label">Temporary password</span><input className="input" type="password" required autoComplete="current-password" value={temporaryPassword} onChange={e=>setTemporaryPassword(e.target.value)} /></label><label className="field"><span className="field-label">New strong password</span><input className="input" type="password" required minLength={12} autoComplete="new-password" value={newPassword} onChange={e=>setNewPassword(e.target.value)} /></label>{passwordError&&<p className="alert alert-danger">{passwordError}</p>}<button className="btn btn-primary" disabled={passwordBusy||!newPassword||newPassword===temporaryPassword}>{passwordBusy?'Updating…':'Change password and continue'}</button></form></section></div>}
    </div>
  );
}
