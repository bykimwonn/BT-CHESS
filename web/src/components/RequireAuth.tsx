import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../app/AuthProvider';
import { AppLoading } from './AppLoading';

export function RequireAuth({ children, admin = false, agent = false }: { children: ReactNode; admin?: boolean; agent?: boolean }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) return <AppLoading label="Checking your session…" compact />;
  if (!user) return <Navigate to={`/auth?next=${encodeURIComponent(location.pathname + location.search)}`} replace />;
  // The server refuses protected calls until a temporary password is rotated,
  // so mounting the page behind that dialog only produced a wall of 403s.
  if (user.mustChangePassword) {
    return (
      <div className="container section">
        <div className="card">
          <h2 className="card-title">Change your temporary password</h2>
          <p className="small soft" style={{ marginBottom: 0 }}>
            Administrator and wallet actions stay locked until the temporary password from setup is replaced.
            Use the dialog on screen to choose a new password.
          </p>
        </div>
      </div>
    );
  }
  if (admin && user.role !== 'admin') {
    return (
      <div className="container section">
        <div className="alert alert-danger"><strong>Administrator access required.</strong> This area is protected by role-based access control.</div>
      </div>
    );
  }
  if (agent && user.role !== 'agent' && user.role !== 'admin') {
    return (
      <div className="container section">
        <div className="alert alert-danger"><strong>Cash-agent access required.</strong> Only registered teller accounts can open this console.</div>
      </div>
    );
  }
  return <>{children}</>;
}
