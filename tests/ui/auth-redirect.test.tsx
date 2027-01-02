import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthPage } from '../../web/src/pages/AuthPage';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';

/**
 * The reported bug: log out, open /admin, sign in as a regular player, and the
 * app answered "Administrator access required" on a page the account may not
 * have. `next` is a URL parameter, so it is also a redirect risk when a link
 * points somewhere off-origin. Both are decided after sign-in, from the role
 * the server just returned.
 */

function LocationProbe() {
  const location = useLocation();
  return <span data-testid="location">{location.pathname + location.search}</span>;
}

const PLAYER = {
  id: 'u1', username: 'sibongile', displayName: 'Sibongile', email: 'sib@example.com',
  role: 'player', emailVerified: true, rating: 1500,
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function renderAuth(entry: string, user: Record<string, unknown> | null = PLAYER) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <AuthProvider>
          <MemoryRouter initialEntries={[entry]}>
            <Routes>
              <Route path="/auth" element={<AuthPage />} />
              <Route path="*" element={<LocationProbe />} />
            </Routes>
          </MemoryRouter>
        </AuthProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

function signIn(email = 'sib@example.com') {
  fireEvent.change(screen.getByPlaceholderText('you@example.com'), { target: { value: email } });
  fireEvent.change(screen.getByPlaceholderText('Enter your password'), { target: { value: 'Password123!' } });
  fireEvent.click(screen.getByRole('button', { name: /^Sign in$/i }));
}

describe('post sign-in landing', () => {
  let sessionUser: Record<string, unknown> | null;

  beforeEach(() => {
    sessionUser = null;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/auth/login')) {
        sessionUser = PLAYER;
        return json({ user: PLAYER, csrfToken: 'csrf' });
      }
      if (url.includes('/api/auth/session')) {
        return json({ user: sessionUser, csrfToken: sessionUser ? 'csrf' : '', mfaEnabled: false });
      }
      if (url.includes('/api/status')) {
        return json({ mode: 'real', realMoneyEnabled: true, competitionsEnabled: true, freeChessEnabled: true, ledgerBaseCurrency: 'USD', freePlayGlobal: true });
      }
      return json({ items: [] });
    }));
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('sends a regular player who followed an /admin link to the play screen', async () => {
    renderAuth('/auth?next=%2Fadmin');
    await waitFor(() => expect(screen.getByPlaceholderText('Enter your password')).toBeTruthy());
    signIn();
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/play'));
    expect(screen.queryByText(/Administrator access required/i)).toBeNull();
  });

  it('sends a player who followed an /agent link to the play screen', async () => {
    renderAuth('/auth?next=%2Fagent%2Fcash');
    await waitFor(() => expect(screen.getByPlaceholderText('Enter your password')).toBeTruthy());
    signIn();
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/play'));
  });

  it('defaults to the play screen when there is no next target', async () => {
    renderAuth('/auth');
    await waitFor(() => expect(screen.getByPlaceholderText('Enter your password')).toBeTruthy());
    signIn();
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/play'));
  });

  it('honours a safe relative next target such as a game invitation', async () => {
    renderAuth('/auth?next=%2Fgame%2Fabc-123');
    await waitFor(() => expect(screen.getByPlaceholderText('Enter your password')).toBeTruthy());
    signIn();
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/game/abc-123'));
  });

  it('refuses to leave the app when next points at another origin', async () => {
    renderAuth('/auth?next=%2F%2Fevil.example%2Fsteal');
    await waitFor(() => expect(screen.getByPlaceholderText('Enter your password')).toBeTruthy());
    signIn();
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/play'));
  });

  it('keeps an admin on the page they asked for', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const admin = { ...PLAYER, role: 'admin', username: 'operator' };
      if (url.includes('/api/auth/login')) { sessionUser = admin; return json({ user: admin, csrfToken: 'csrf' }); }
      if (url.includes('/api/auth/session')) return json({ user: sessionUser, csrfToken: 'csrf', mfaEnabled: false });
      return json({ items: [] });
    }));
    renderAuth('/auth?next=%2Fadmin%3Ftab%3Dusers');
    await waitFor(() => expect(screen.getByPlaceholderText('Enter your password')).toBeTruthy());
    signIn('ops@example.com');
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/admin?tab=users'));
  });
});
