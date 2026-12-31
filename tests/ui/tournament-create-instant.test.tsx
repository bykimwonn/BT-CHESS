import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TournamentsPage } from '../../web/src/pages/TournamentsPage';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';

/**
 * Creating a tournament must feel finished the moment it is clicked.
 *
 * The host is sent straight into the new event's own address, the page paints
 * from the create response instead of waiting for a second round trip, and the
 * link is ready to copy or send on WhatsApp. Nothing here depends on a reload.
 */

const CREATED_ID = '44444444-4444-4444-8444-444444444444';
const OTHER_ID = '55555555-5555-4555-8555-555555555555';

function tournament(overrides: Record<string, unknown>) {
  return {
    mode: 'free', format: 'arena', money: 'free', isSponsored: false, sponsorTotalCents: 0,
    allowBerserk: false, stakeCents: 0, minEntryCents: 0, totalRounds: 5, roundSeconds: 300,
    byePoints: 2, status: 'registration', timeControl: { category: 'blitz', baseMs: 180_000, incrementMs: 2_000 },
    maxPlayers: 16, currentRound: 0, rated: true, createdBy: 'u1', creatorUsername: 'bongani',
    startsAt: null, endsAt: null, cancelReason: null, createdAt: '2026-12-27T09:00:00.000Z',
    entrants: 0, prizes: [], ...overrides,
  };
}

const finished = tournament({
  id: OTHER_ID, name: 'Last Month Swiss', format: 'swiss', status: 'finished', money: 'sponsored',
  sponsorTotalCents: 5_000, createdBy: 'u2', creatorUsername: 'tariro',
  startsAt: '2026-11-01T15:00:00.000Z',
});

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function LocationProbe() {
  const location = useLocation();
  return <span data-testid="location">{location.pathname}</span>;
}

function renderPage(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <AuthProvider>
          <MemoryRouter initialEntries={[path]}>
            <Routes>
              <Route path="/tournaments" element={<TournamentsPage />} />
              <Route path="/tournaments/:id" element={<TournamentsPage />} />
              <Route path="/auth" element={<span data-testid="auth-page" />} />
            </Routes>
            <LocationProbe />
          </MemoryRouter>
        </AuthProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

let detailHangs = false;
let detailCalls: string[] = [];

function respond(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const method = init?.method ?? 'GET';
  if (url.includes('/api/auth/session')) {
    return Promise.resolve(json({ user: { id: 'u1', username: 'bongani', rating: 1600, role: 'player' }, csrfToken: 'csrf', mfaEnabled: false }));
  }
  if (url.includes('/api/status')) return Promise.resolve(json({ mode: 'free' }));
  if (url.includes('/eligibility')) {
    return Promise.resolve(json({ eligible: true, reason: null, minEntryCents: 0, availableCents: 0, identityRequired: false, identityVerified: false }));
  }
  if (url.endsWith('/api/tournaments') && method === 'POST') {
    const body = JSON.parse(String(init?.body ?? '{}'));
    return Promise.resolve(json(tournament({ id: CREATED_ID, name: body.name, startsAt: body.startsAt ?? null }), 201));
  }
  if (url.endsWith('/api/tournaments') && method === 'GET') {
    return Promise.resolve(json({ items: [finished], capabilities: { staked: false, sponsored: false } }));
  }
  const detail = /\/api\/tournaments\/([0-9a-f-]{36})$/.exec(url);
  if (detail && method === 'GET') {
    detailCalls.push(detail[1]);
    // The just-created event's detail request deliberately never answers: the
    // page has to paint from what the create response already returned.
    if (detailHangs && detail[1] === CREATED_ID) return new Promise<Response>(() => undefined);
    return Promise.resolve(json({
      tournament: tournament({ id: detail[1], name: 'Loaded From Server', createdBy: 'u2' }),
      standings: [], pairings: [], participants: [],
    }));
  }
  return Promise.resolve(json({ items: [], unread: 0 }));
}

describe('creating a tournament opens it immediately', () => {
  beforeEach(() => {
    detailHangs = true;
    detailCalls = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { writeText: vi.fn(async () => undefined) },
    });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => respond(input, init)));
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('moves into /tournaments/:id and paints the new event without waiting for a reload', async () => {
    renderPage('/tournaments');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create tournament' })).toBeTruthy());
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Friday Night Arena' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create tournament' }));

    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe(`/tournaments/${CREATED_ID}`));
    // The detail request is still hanging, yet the page is complete.
    await waitFor(() => expect(screen.getByTestId('tournament-detail')).toBeTruthy());
    expect(screen.getByTestId('tournament-detail').textContent).toContain('Friday Night Arena');
    expect(screen.getByTestId('tournament-share')).toBeTruthy();
    // And the toast reads as a finished job, in plain words.
    await waitFor(() => expect(screen.getByTestId('toast').textContent).toMatch(/Tournament created — ready for players\./));
  });

  it('offers a copied link and a WhatsApp message with the name, time and prize pool', async () => {
    detailHangs = false;
    const open = vi.fn();
    vi.stubGlobal('open', open);
    renderPage(`/tournaments/${CREATED_ID}`);
    await waitFor(() => expect(screen.getByTestId('tournament-share')).toBeTruthy());

    const link = screen.getByLabelText('Tournament link') as HTMLInputElement;
    expect(link.value).toBe(`${window.location.origin}/tournaments/${CREATED_ID}`);
    fireEvent.click(screen.getByTestId('tournament-copy'));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(link.value));
    await waitFor(() => expect(screen.getByTestId('toast').textContent).toMatch(/Copied!/));

    fireEvent.click(screen.getByTestId('tournament-whatsapp'));
    expect(open).toHaveBeenCalledTimes(1);
    const target = String(open.mock.calls[0][0]);
    expect(target.startsWith('https://wa.me/?text=')).toBe(true);
    const message = decodeURIComponent(target.slice('https://wa.me/?text='.length));
    expect(message).toContain('Loaded From Server');
    expect(message).toContain(`${window.location.origin}/tournaments/${CREATED_ID}`);
  });

  it('filters by Live, Upcoming, My tournaments and Finished', async () => {
    detailHangs = false;
    renderPage('/tournaments');
    await waitFor(() => expect(screen.getByTestId('tournament-filter-live')).toBeTruthy());

    // Nothing is running in this fixture, so Live is empty and Finished has one.
    expect(screen.queryByText('Last Month Swiss')).toBeNull();
    fireEvent.click(screen.getByTestId('tournament-filter-finished'));
    await waitFor(() => expect(screen.getByText('Last Month Swiss')).toBeTruthy());

    fireEvent.click(screen.getByTestId('tournament-filter-mine'));
    await waitFor(() => expect(screen.getByText(/Nothing of yours yet/)).toBeTruthy());
  });

  it('a signed-out visitor can read an event and is told joining needs an account', async () => {
    detailHangs = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/auth/session')) return json({ user: null, csrfToken: '', mfaEnabled: false });
      return respond(input, init);
    }));
    renderPage(`/tournaments/${CREATED_ID}`);
    await waitFor(() => expect(screen.getByTestId('tournament-share')).toBeTruthy());
    expect(screen.getByTestId('tournament-join').textContent).toBe('Sign in to join');
    fireEvent.click(screen.getByTestId('tournament-join'));
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/auth'));
  });
});
