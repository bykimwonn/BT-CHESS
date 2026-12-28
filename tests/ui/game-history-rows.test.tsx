import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { PublicUser } from '@shared/contracts';
import { HistoryPage } from '../../web/src/pages/HistoryPage';
import { ProfilePage } from '../../web/src/pages/ProfilePage';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';

const viewer: PublicUser = {
  id: 'me', username: 'Viewer', displayName: 'Viewer', role: 'player', status: 'active',
  emailVerified: true, ageVerified: false, country: 'ZW', countryShared: true,
  timezone: null, timezoneShared: false, accountCurrency: 'USD', createdAt: '2026-01-01T00:00:00.000Z', rating: 1500,
};

const pgn = '[Event "Rated blitz"]\n[Opening "Sicilian Defence"]\n\n1. e4 c5 2. Nf3 d6';

const historyRows = [
  {
    id: 'game-1', status: 'finished', result: 'white', termination: 'resignation', mode: 'free',
    time_control: { category: 'blitz', baseMs: 180_000, incrementMs: 0 }, started_at: '2026-12-10T10:00:00.000Z',
    ended_at: '2026-12-10T10:06:00.000Z', white_id: 'me', black_id: 'rival', white_name: 'Viewer', black_name: 'Rival',
    played_white: true, outcome: 'win', pgn, rating_delta: 12, opponent_rating: 1480,
  },
  {
    id: 'game-2', status: 'finished', result: 'white', termination: 'checkmate', mode: 'free',
    time_control: { category: 'bullet', baseMs: 60_000, incrementMs: 0 }, started_at: '2026-12-09T10:00:00.000Z',
    ended_at: '2026-12-09T10:02:00.000Z', white_id: 'rival', black_id: 'me', white_name: 'Rival', black_name: 'Viewer',
    played_white: false, outcome: 'loss', pgn: '', rating_delta: -9, opponent_rating: 1520,
  },
];

// The same two games seen from Rival's side: played_white and outcome flip.
const profileGames = [
  { ...historyRows[0], played_white: false, outcome: 'loss', white_name: 'Viewer', black_name: 'Rival' },
  { ...historyRows[1], played_white: true, outcome: 'win', white_name: 'Rival', black_name: 'Viewer' },
];

const profile = {
  user: {
    id: 'rival', username: 'Rival', displayName: 'Rival', rating: 1500, puzzleRating: 1400,
    gamesPlayed: 4, wins: 1, losses: 2, draws: 1, winPercentage: 25, favouriteTimeControl: 'blitz',
    country: 'ZW', countryShared: true, timezone: null, timezoneShared: false, accountCurrency: 'USD',
    memberSince: '2026-01-01T00:00:00.000Z', emailVerified: true, ageVerified: false, ratingHistory: [],
  },
  recentGames: [],
  achievements: [],
};

function json(body: unknown, code = 200): Response {
  return new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json' } });
}

function mockFetch() {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/auth/session') return json({ user: viewer, csrfToken: 'csrf', mfaEnabled: false });
    if (url.startsWith('/api/games?')) return json({ items: historyRows });
    if (url.startsWith('/api/users/Rival/profile')) return json(profile);
    if (url.startsWith('/api/users/Rival/games')) return json({ items: profileGames });
    throw new Error(`Unexpected request: ${url}`);
  }));
}

function renderAt(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mockFetch();
  render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={client}>
        <ToastProvider>
          <AuthProvider>
            <Routes>
              <Route path="/history" element={<HistoryPage />} />
              <Route path="/profile/:username" element={<ProfilePage />} />
            </Routes>
          </AuthProvider>
        </ToastProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('history rows', () => {
  it('shows colour, opponent rating, rating movement, control, opening and both actions', async () => {
    renderAt('/history');
    const row = (await screen.findAllByText('Rival'))[0]!.closest('tr')!;
    expect(within(row).getByLabelText('White')).toBeTruthy();
    expect(within(row).getByText('(1480)')).toBeTruthy();
    expect(within(row).getByText('Win')).toBeTruthy();
    expect(within(row).getByText('+12')).toBeTruthy();
    expect(within(row).getByText(/blitz · 3\+0/)).toBeTruthy();
    expect(within(row).getByText('Sicilian Defence')).toBeTruthy();
    expect(within(row).getByRole('link', { name: 'Analyze' }).getAttribute('href')).toBe('/analysis?gameId=game-1');
    expect(within(row).getByRole('link', { name: /PGN/ }).getAttribute('href')).toBe('/api/games/game-1/pgn');
  });

  it('keeps the filters behind a toggle', async () => {
    renderAt('/history');
    await screen.findAllByText('Rival');
    expect(screen.getByLabelText('Filter by opponent')).toBeTruthy();
    // The panel is collapsed by CSS on phones; the toggle reports its state.
    const toggle = screen.getByRole('button', { name: /filters/i });
    expect(toggle).toHaveProperty('ariaExpanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveProperty('ariaExpanded', 'true');
  });
});

describe('profile rows', () => {
  it('offers Analyze next to PGN on every row and filters by time control', async () => {
    renderAt('/profile/Rival');
    expect(await screen.findByRole('heading', { name: /@Rival/ })).toBeTruthy();
    expect(screen.getAllByRole('link', { name: 'Analyze' }).map((link) => link.getAttribute('href')))
      .toEqual(['/analysis?gameId=game-1', '/analysis?gameId=game-2']);
    expect(screen.getAllByRole('link', { name: /PGN/ })).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: 'Bullet' }));
    expect(screen.getAllByRole('link', { name: 'Analyze' }).map((link) => link.getAttribute('href'))).toEqual(['/analysis?gameId=game-2']);
  });

  it('counts head-to-head from the persisted games instead of inventing a score', async () => {
    renderAt('/profile/Rival');
    const line = await screen.findByTestId('head-to-head');
    // Rival's own results are a win and a loss, so the viewer's record is 1W – 0D – 1L.
    expect(line.textContent).toContain('You vs @Rival:');
    expect(line.textContent).toContain('1W – 0D – 1L');
  });
});
