import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthPage } from '../../web/src/pages/AuthPage';
import { prefersRedirectFlow } from '../../web/src/components/GoogleSignInButton';
import { ChooseUsernamePage } from '../../web/src/pages/ChooseUsernamePage';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';

/**
 * The Google button appears only where it can work, and the name picker answers
 * while the player types instead of after they submit.
 */

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

let googleEnabled = false;
let chosen: string[] = [];
let sessionUser: Record<string, unknown> | null = null;

function respond(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const method = init?.method ?? 'GET';
  if (url.includes('/api/auth/google/config')) {
    return Promise.resolve(json({ enabled: googleEnabled, clientId: googleEnabled ? 'client.apps.googleusercontent.com' : null }));
  }
  if (url.includes('/api/auth/username-available')) {
    const username = new URL(url, 'http://localhost').searchParams.get('username') ?? '';
    return Promise.resolve(json({
      username,
      available: username.toLowerCase() !== 'takenname',
      reason: username.toLowerCase() === 'takenname' ? 'That player name is already taken.' : null,
    }));
  }
  if (url.includes('/api/auth/choose-username') && method === 'POST') {
    const body = JSON.parse(String(init?.body ?? '{}'));
    chosen.push(body.username);
    return Promise.resolve(json({
      user: { id: 'u9', username: body.username, displayName: body.username, role: 'player', rating: 1200, needsUsername: false },
      csrfToken: 'csrf',
    }));
  }
  if (url.includes('/api/auth/session')) {
    return Promise.resolve(json({ user: sessionUser, csrfToken: 'csrf', mfaEnabled: false }));
  }
  if (url.includes('/api/status')) return Promise.resolve(json({ mode: 'free' }));
  return Promise.resolve(json({ items: [], unread: 0 }));
}

function renderWithProviders(node: React.ReactNode, path = '/') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <AuthProvider>
          <MemoryRouter initialEntries={[path]}>{node}</MemoryRouter>
        </AuthProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('Google sign-in', () => {
  beforeEach(() => {
    googleEnabled = false;
    chosen = [];
    sessionUser = null;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => respond(input, init)));
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('hides the button entirely when the deployment has no Google client id', async () => {
    renderWithProviders(<AuthPage />, '/auth');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy());
    // Give the config request a turn to land: it must still find nothing.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByTestId('google-signin')).toBeNull();
  });

  it('shows the button when a client id is configured', async () => {
    googleEnabled = true;
    renderWithProviders(<AuthPage />, '/auth');
    await waitFor(() => expect(screen.getByTestId('google-signin')).toBeTruthy());
  });

  it('knows which browsers cannot hand a popup answer back', () => {
    // Desktop Chrome and Firefox keep the popup: it is one click, no navigation.
    expect(prefersRedirectFlow('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0 Safari/537.36')).toBe(false);
    expect(prefersRedirectFlow('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:122.0) Gecko/20100101 Firefox/122.0')).toBe(false);
    // Phones redirect: Android Chrome and iOS Safari both drop the message often
    // enough that a full navigation is the reliable path.
    expect(prefersRedirectFlow('Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0 Mobile Safari/537.36')).toBe(true);
    expect(prefersRedirectFlow('Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1')).toBe(true);
    // In-app browsers never work with a popup at all.
    expect(prefersRedirectFlow('Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36 WhatsApp/2.24.1')).toBe(true);
    expect(prefersRedirectFlow('Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/430.0]')).toBe(true);
    expect(prefersRedirectFlow('Mozilla/5.0 (Linux; Android 12; SM-A125F Build/SP1A; wv) AppleWebKit/537.36 Version/4.0 Chrome/109.0 Mobile Safari/537.36')).toBe(true);
    expect(prefersRedirectFlow('')).toBe(false);
  });

  it('falls back to plain English when Google sends the player back without a session', async () => {
    renderWithProviders(<AuthPage />, '/auth?google=failed');
    // The password form is still there, and the notice never leaks a status code.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('auth-notice').textContent).toMatch(/Google sign-in did not complete/i));
    expect(screen.getByTestId('auth-notice').className).toContain('alert-warning');
    expect(screen.queryByText(/Failed to fetch/i)).toBeNull();
    expect(screen.queryByText(/40[13]|invalid_grant|audience/i)).toBeNull();
  });

  it('continues into the app when the redirect came back with a session', async () => {
    sessionUser = {
      id: 'u9', username: 'GoldenPawn', displayName: 'GoldenPawn', role: 'player',
      rating: 1200, needsUsername: false, emailVerified: true,
    };
    renderWithProviders(
      <Routes>
        <Route path="/auth" element={<AuthPage />} />
        <Route path="*" element={<span data-testid="landed" />} />
      </Routes>,
      '/auth?google=1',
    );
    await waitFor(() => expect(screen.getByTestId('landed')).toBeTruthy());
  });
});

describe('the Check Spam note', () => {
  beforeEach(() => {
    googleEnabled = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => respond(input, init)));
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('sits under every form that sends mail, and nowhere else', async () => {
    for (const mode of ['register', 'forgot', 'verify', 'mfa-reset']) {
      const { unmount } = renderWithProviders(<AuthPage />, `/auth?mode=${mode}`);
      await waitFor(() => expect(screen.getByTestId('spam-note').textContent)
        .toContain("Didn't receive it? Check your Spam or Junk folder."));
      unmount();
    }
    const { unmount } = renderWithProviders(<AuthPage />, '/auth');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy());
    expect(screen.queryByTestId('spam-note')).toBeNull();
    unmount();
  });
});

describe('choosing a player name', () => {
  beforeEach(() => {
    chosen = [];
    sessionUser = {
      id: 'u9', username: 'player_ab12cd', displayName: 'Tendai Moyo', role: 'player',
      rating: 1200, needsUsername: true, emailVerified: true,
    };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => respond(input, init)));
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('tells the player whether a name is free, then saves it and moves on', async () => {
    renderWithProviders(
      <Routes>
        <Route path="/choose-username" element={<ChooseUsernamePage />} />
        <Route path="/play" element={<span data-testid="play-screen" />} />
      </Routes>,
      '/choose-username',
    );
    await waitFor(() => expect(screen.getByLabelText(/Player name/)).toBeTruthy());

    fireEvent.change(screen.getByLabelText(/Player name/), { target: { value: 'TakenName' } });
    await waitFor(() => expect(screen.getByTestId('username-availability').textContent).toMatch(/already taken/i));

    fireEvent.change(screen.getByLabelText(/Player name/), { target: { value: 'GoldenPawn' } });
    await waitFor(() => expect(screen.getByTestId('username-availability').textContent).toMatch(/is free/i));

    fireEvent.click(screen.getByRole('button', { name: 'Save my name' }));
    await waitFor(() => expect(chosen).toEqual(['GoldenPawn']));
    await waitFor(() => expect(screen.getByTestId('play-screen')).toBeTruthy());
  });

  it('refuses a name the rules do not allow before asking the server', async () => {
    renderWithProviders(
      <Routes><Route path="/choose-username" element={<ChooseUsernamePage />} /></Routes>,
      '/choose-username',
    );
    await waitFor(() => expect(screen.getByLabelText(/Player name/)).toBeTruthy());
    fireEvent.change(screen.getByLabelText(/Player name/), { target: { value: '9lives' } });
    await waitFor(() => expect(screen.getByTestId('username-availability').textContent).toMatch(/Start with a letter/i));
    expect((screen.getByRole('button', { name: 'Save my name' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
