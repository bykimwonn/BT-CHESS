import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { HistoryPage } from '../../web/src/pages/HistoryPage';
import { OpenChallenges } from '../../web/src/components/OpenChallenges';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';

const viewer = {
  id: 'me', username: 'Tariro', displayName: 'Tariro', role: 'player', status: 'active',
  emailVerified: true, ageVerified: false, country: 'ZW', countryShared: true,
  timezone: null, timezoneShared: false, accountCurrency: 'USD', createdAt: '2026-01-01T00:00:00.000Z', rating: 1500,
};

const BLITZ = { category: 'blitz', baseMs: 180_000, incrementMs: 0 };

const rows = [
  {
    id: 'live-1', status: 'active', result: null, termination: null, mode: 'free',
    time_control: BLITZ, started_at: '2026-12-28T10:00:00.000Z', ended_at: null,
    white_id: 'me', black_id: 'rival', white_name: 'Tariro', black_name: 'Rival',
    played_white: true, outcome: 'ongoing', pgn: '', ply_count: 0, abortable: true,
  },
  {
    id: 'live-2', status: 'active', result: null, termination: null, mode: 'free',
    time_control: BLITZ, started_at: '2026-12-28T09:00:00.000Z', ended_at: null,
    white_id: 'rival', black_id: 'me', white_name: 'Rival', black_name: 'Tariro',
    played_white: false, outcome: 'ongoing', pgn: '', ply_count: 5, abortable: false,
  },
];

const myChallenge = {
  id: 'challenge-1', kind: 'open', creator: { id: 'me', username: 'Tariro', rating: 1500 },
  opponent: null, timeControl: BLITZ, stakeCents: 0, terms: null, ratingMin: 1200, ratingMax: 1800,
  status: 'open', rated: true, creatorColor: 'random',
  expiresAt: new Date(Date.now() + 600_000).toISOString(), createdAt: new Date().toISOString(),
  inviteUrl: 'https://chess.test/challenge/challenge-1', gameId: null, requiresAcceptance: false,
};

let calls: Array<{ url: string; method: string }>;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function mockApi(handler?: (url: string, method: string) => Response | null) {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ url, method });
    if (url === '/api/auth/session') return json({ user: viewer, csrfToken: 'csrf', mfaEnabled: false });
    const custom = handler?.(url, method);
    if (custom) return custom;
    if (url.startsWith('/api/games?')) return json({ items: rows });
    if (url.startsWith('/api/challenges?')) return json({ items: [myChallenge], total: 1 });
    if (url.includes('/api/wallet')) return json({ availableCents: 0, reservedCents: 0, totalCents: 0, currency: 'USD' });
    return json({ ok: true });
  }));
}

function renderWith(node: React.ReactNode, path = '/history') {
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

afterEach(() => { vi.unstubAllGlobals(); });

describe('ongoing games', () => {
  it('offers Resume and Abort on rows with no real play, and Resume only once moves exist', async () => {
    mockApi();
    renderWith(<HistoryPage />);
    const [early, later] = await screen.findAllByText('Rival');

    const firstRow = early.closest('tr')!;
    expect(within(firstRow).getByRole('link', { name: /Resume/ }).getAttribute('href')).toBe('/game/live-1');
    expect(within(firstRow).getByRole('button', { name: /Abort/ })).toBeTruthy();

    const secondRow = later.closest('tr')!;
    expect(within(secondRow).getByRole('link', { name: /Resume/ })).toBeTruthy();
    // Five plies in: the only way out is a resignation on the game page.
    expect(within(secondRow).queryByRole('button', { name: /Abort/ })).toBeNull();
  });

  it('aborts on the second tap, so one stray click never ends a game', async () => {
    mockApi((url, method) => (url === '/api/games/live-1/abort' && method === 'POST' ? json({ ok: true }) : null));
    renderWith(<HistoryPage />);
    const [early] = await screen.findAllByText('Rival');
    const row = early.closest('tr')!;
    const abort = within(row).getByRole('button', { name: /Abort/ });

    fireEvent.click(abort);
    expect(calls.some((call) => call.url.endsWith('/api/games/live-1/abort'))).toBe(false);
    expect(within(row).getByRole('button', { name: /Confirm abort/ })).toBeTruthy();

    fireEvent.click(within(row).getByRole('button', { name: /Confirm abort/ }));
    await waitFor(() => expect(calls.some((call) => call.method === 'POST' && call.url.endsWith('/api/games/live-1/abort'))).toBe(true));
    expect(await screen.findByText('Game aborted')).toBeTruthy();
  });
});

describe('my own open challenge', () => {
  it('can be cancelled from the lobby and the list refreshes', async () => {
    mockApi((url, method) => (url === '/api/challenges/challenge-1' && method === 'DELETE' ? json({ ok: true }) : null));
    renderWith(<OpenChallenges />, '/play');

    expect(await screen.findByText('@Tariro')).toBeTruthy();
    expect(screen.queryByText('Your challenge')).toBeNull();

    const cancel = screen.getByRole('button', { name: /Cancel/ });
    fireEvent.click(cancel);
    await waitFor(() => expect(calls.some((call) => call.method === 'DELETE' && call.url === '/api/challenges/challenge-1')).toBe(true));
    expect(await screen.findByText('Challenge cancelled')).toBeTruthy();
  });

  it('copies the invite link so the creator can share it', async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    mockApi();
    renderWith(<OpenChallenges />, '/play');
    fireEvent.click(await screen.findByRole('button', { name: /Copy link/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('https://chess.test/challenge/challenge-1'));
    expect(await screen.findByRole('button', { name: /Copied/ })).toBeTruthy();
  });
});
