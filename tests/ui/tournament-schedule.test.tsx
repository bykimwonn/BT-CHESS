import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TournamentsPage } from '../../web/src/pages/TournamentsPage';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';

/**
 * A tournament has to be schedulable and shareable.
 *
 * - The director picks a date and time in their own timezone; the server stores
 *   UTC and every player sees it in theirs.
 * - Leaving the date empty keeps the open start the director already had.
 * - `/tournaments/<id>` is the shareable form of the page: opening that link
 *   loads exactly that event, and the page hands back a link to copy.
 */

const TOURNAMENT_ID = '22222222-2222-4222-8222-222222222222';

const baseTournament = {
  id: TOURNAMENT_ID,
  name: 'Harare Friday Arena',
  mode: 'free',
  format: 'arena',
  money: 'free',
  isSponsored: false,
  sponsorTotalCents: 0,
  allowBerserk: false,
  stakeCents: 0,
  minEntryCents: 0,
  totalRounds: 5,
  roundSeconds: 300,
  byePoints: 2,
  status: 'registration',
  timeControl: { category: 'blitz', baseMs: 180000, incrementMs: 2000 },
  maxPlayers: 16,
  currentRound: 0,
  rated: true,
  createdBy: 'u2',
  creatorUsername: 'tariro',
  startsAt: null as string | null,
  createdAt: '2026-12-27T09:00:00.000Z',
  entrants: 2,
  prizes: [],
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

let created: Record<string, any>[] = [];
let detailCalls: string[] = [];
let detailStartsAt: string | null = null;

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
            </Routes>
            <LocationProbe />
          </MemoryRouter>
        </AuthProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('tournament schedule and share link', () => {
  beforeEach(() => {
    created = [];
    detailCalls = [];
    detailStartsAt = null;
    window.localStorage.clear();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(async () => undefined) },
    });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/api/auth/session')) {
        return json({ user: { id: 'u1', username: 'bongani', rating: 1600, role: 'player' }, csrfToken: 'csrf', mfaEnabled: false });
      }
      if (url.includes('/api/status')) {
        return json({ mode: 'free', competitionsEnabled: false, freeChessEnabled: true, ledgerBaseCurrency: 'USD' });
      }
      if (url.includes('/eligibility')) {
        return json({ eligible: true, reason: null, minEntryCents: 0, availableCents: 0, identityRequired: false, identityVerified: false });
      }
      if (url.endsWith('/api/tournaments') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        created.push(body);
        return json({ ...baseTournament, id: '33333333-3333-4333-8333-333333333333', name: body.name, startsAt: body.startsAt ?? null }, 201);
      }
      if (url.endsWith('/api/tournaments') && method === 'GET') {
        return json({ items: [baseTournament], capabilities: { staked: false, sponsored: false } });
      }
      const detail = /\/api\/tournaments\/([0-9a-f-]{36})$/.exec(url);
      if (detail && method === 'GET') {
        detailCalls.push(detail[1]);
        return json({ tournament: { ...baseTournament, id: detail[1], startsAt: detailStartsAt }, standings: [], pairings: [] });
      }
      return json({ items: [], unread: 0 });
    }));
  });
  afterEach(() => { vi.unstubAllGlobals(); window.localStorage.clear(); });

  it('opens the shared link straight onto that event and offers the link back', async () => {
    renderPage(`/tournaments/${TOURNAMENT_ID}`);
    await waitFor(() => expect(screen.getByTestId('tournament-share')).toBeTruthy());
    expect(detailCalls).toContain(TOURNAMENT_ID);
    const link = screen.getByLabelText('Tournament link') as HTMLInputElement;
    expect(link.value).toBe(`${window.location.origin}/tournaments/${TOURNAMENT_ID}`);
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(link.value));
    // No time set on this event: the page says so instead of inventing one.
    expect(screen.getByTestId('tournament-share').textContent).toMatch(/No time set/i);
  });

  it('says when a scheduled event starts', async () => {
    detailStartsAt = '2026-12-31T16:30:00.000Z';
    renderPage(`/tournaments/${TOURNAMENT_ID}`);
    await waitFor(() => expect(screen.getByTestId('tournament-share')).toBeTruthy());
    expect(screen.getByTestId('tournament-share').textContent).toMatch(/Scheduled to start/i);
    expect(screen.getByTestId('tournament-share').textContent).toMatch(/in your timezone/i);
    // The stored value is UTC; the page renders it in the viewer's zone.
    expect(screen.getByTestId('tournament-share').textContent).toContain(
      new Date(detailStartsAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }).slice(0, 6),
    );
  });

  it('sends the chosen date and time to the server and moves to the new page', async () => {
    renderPage('/tournaments');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create tournament' })).toBeTruthy());
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Friday Night Arena' } });
    fireEvent.change(screen.getByLabelText(/^Date/), { target: { value: '2026-12-31' } });
    fireEvent.change(screen.getByLabelText(/^Start time/), { target: { value: '18:30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create tournament' }));

    await waitFor(() => expect(created.length).toBe(1));
    const expected = new Date('2026-12-31T18:30').toISOString();
    expect(created[0].startsAt).toBe(expected);
    // The new event's own URL is the page the director can share.
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/tournaments/33333333-3333-4333-8333-333333333333'));
  });

  it('leaves the start open when no date is given', async () => {
    renderPage('/tournaments');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create tournament' })).toBeTruthy());
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Open Start Blitz' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create tournament' }));
    await waitFor(() => expect(created.length).toBe(1));
    expect('startsAt' in created[0]).toBe(false);
  });
});
