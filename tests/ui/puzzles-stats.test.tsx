import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { PublicUser } from '@shared/contracts';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';
import { ThemeProvider } from '../../web/src/app/ThemeProvider';
import { PuzzlesPage } from '../../web/src/pages/PuzzlesPage';

const puzzle = { id: 'p1', fen: '6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1', theme: 'mateIn1', rating: 900, source: 'original-composed' };

const user: PublicUser = {
  id: 'u1', username: 'Solver', displayName: 'Solver', role: 'player', status: 'active',
  emailVerified: true, ageVerified: false, country: 'ZW', countryShared: false, timezone: null,
  timezoneShared: false, accountCurrency: 'USD', createdAt: '2026-01-01T00:00:00.000Z', rating: 1500,
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function renderPage(signedIn: boolean) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/auth/session')) {
      return signedIn
        ? json({ user, csrfToken: 'csrf', mfaEnabled: false })
        : json({ error: { code: 'unauthorized', message: 'Sign in first' } }, 401);
    }
    if (url.includes('/api/puzzles/me/stats')) return json({ solved: 7, attempted: 12, streak: 3 });
    if (url.includes('/api/puzzles/next')) return json({ item: puzzle, resumed: false, remaining: 400, exhausted: false });
    if (url.includes('/api/users/Solver/profile')) return json({ user: { puzzleRating: 1320, gamesPlayed: 4 } });
    if (url.includes('/api/puzzles')) return json({ items: [puzzle] });
    return json({ items: [] });
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <MemoryRouter initialEntries={['/puzzles']}>
      <QueryClientProvider client={client}>
        <AuthProvider><ThemeProvider><ToastProvider><PuzzlesPage /></ToastProvider></ThemeProvider></AuthProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return view;
}

beforeEach(() => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    width: 40, height: 40, top: 0, left: 0, right: 40, bottom: 40, x: 0, y: 0, toJSON: () => ({}),
  } as DOMRect);
});

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); window.localStorage.clear(); });

describe('puzzle page polish', () => {
  it('names the signed-out rating badge with a separator instead of run-on words', async () => {
    renderPage(false);
    const badges = await screen.findAllByText(/Puzzle rating/);
    expect(badges.map((badge) => badge.textContent)).toContain('Puzzle rating · Sign in');
    expect(screen.getByRole('link', { name: 'Sign in' })).toBeTruthy();
  });

  it('does not repeat the puzzle heading in a second top-right pill', async () => {
    renderPage(false);
    await waitFor(() => expect(screen.getAllByText(/Mate in 1 · rated 900/).length).toBe(1));
  });

  it('shows solved count and streak from the server once signed in', async () => {
    renderPage(true);
    const stats = await screen.findByTestId('puzzle-stats');
    await waitFor(() => expect(stats.textContent).toContain('Solved'));
    await waitFor(() => expect(stats.textContent).toContain('7'));
    expect(stats.textContent).toContain('3');
    expect(stats.textContent).toContain('12');
    // A signed-in player sees their rating, not a sign-in prompt.
    expect(screen.queryByText(/Puzzle rating · Sign in/)).toBeNull();
  });

  it('invites a signed-out visitor to sign in for stored practice stats', async () => {
    renderPage(false);
    const stats = await screen.findByTestId('puzzle-stats');
    expect(stats.textContent).toMatch(/Sign in to keep a solved count and a streak/i);
  });
});
