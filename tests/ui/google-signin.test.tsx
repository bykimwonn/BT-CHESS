import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthPage } from '../../web/src/pages/AuthPage';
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
        <Route path="/" element={<span data-testid="home" />} />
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
    await waitFor(() => expect(screen.getByTestId('home')).toBeTruthy());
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
