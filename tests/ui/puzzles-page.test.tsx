import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';
import { ThemeProvider } from '../../web/src/app/ThemeProvider';
import { PuzzlesPage } from '../../web/src/pages/PuzzlesPage';

/**
 * The trainer follows the Lichess rules: the server decides which puzzle comes
 * next (resuming the one you left), a puzzle you attempted never returns, one
 * wrong move ends the attempt, and the rating you gain or lose depends on the
 * difficulty of the position rather than a flat number.
 */

const mateInOne = {
  id: 'p-mate1', fen: '6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1',
  theme: 'mateIn1', rating: 900, source: 'original-composed', solverMoves: 1,
  difficulty: { key: 'beginner', label: 'Beginner', hint: 'One clear move, often a mate.' },
  solveChance: 88,
};
const forkPuzzle = {
  id: 'p-fork', fen: 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w kq - 0 1',
  theme: 'fork', rating: 1500, source: 'lichess-cc0', solverMoves: 2,
  difficulty: { key: 'intermediate', label: 'Intermediate', hint: 'Two or three moves of calculation.' },
  solveChance: 34,
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const square = (id: string) => document.querySelector(`[data-square="${id}"]`) as HTMLElement;

let attempted: Set<string>;
let nextCalls: string[];
let attempts: Array<{ id: string; body: any }>;

function mockServer(options: { exhausted?: boolean; signedIn?: boolean } = {}) {
  attempted = new Set();
  nextCalls = [];
  attempts = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.includes('/api/auth/session')) {
      return options.signedIn
        ? json({ user: { id: 'u1', username: 'Solver', rating: 1500, role: 'player' }, csrfToken: 'csrf', mfaEnabled: false })
        : json({ error: { code: 'unauthorized', message: 'Sign in first' } }, 401);
    }
    if (url.includes('/api/puzzles/me/stats')) return json({ solved: 7, attempted: 12, streak: 3, bestStreak: 6, remaining: 400, total: 412 });
    if (url.includes('/api/puzzles/next')) {
      nextCalls.push(url);
      if (options.exhausted) return json({ item: null, targetRating: 1500, band: null, resumed: false, remaining: 0, exhausted: true });
      const item = [mateInOne, forkPuzzle].find((puzzle) => !attempted.has(puzzle.id)) ?? null;
      return json({ item, targetRating: 1500, band: 100, resumed: nextCalls.length === 1, remaining: 2 - attempted.size, exhausted: item === null });
    }
    if (url.includes('/reply') && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (url.includes('p-mate1')) {
        const ok = body.moves[0] === 'a1a8';
        return json(ok
          ? { correct: true, complete: true, reply: null, fen: mateInOne.fen, rating: 900 }
          : { correct: false, reason: 'That is not the puzzle move', rating: 900 });
      }
      return json({ correct: true, complete: true, reply: null, fen: forkPuzzle.fen, rating: 1500 });
    }
    if (url.includes('/attempt') && method === 'POST') {
      const id = url.includes('p-mate1') ? 'p-mate1' : 'p-fork';
      const body = JSON.parse(String(init?.body ?? '{}'));
      attempts.push({ id, body });
      attempted.add(id);
      const correct = id === 'p-mate1' && body.moves[0] === 'a1a8';
      return json({
        correct, rated: true, firstAttempt: true,
        ratingDelta: correct ? 12 : -9,
        ratingBefore: 1320, ratingAfter: correct ? 1332 : 1311,
        puzzleRating: 900,
        difficulty: mateInOne.difficulty,
        solverMoves: 1,
        solution: ['a1a8'],
      });
    }
    if (url.includes('/api/users/')) return json({ user: { puzzleRating: 1320, gamesPlayed: 4 } });
    return json({ items: [] });
  }));
}

async function renderPage(options: { exhausted?: boolean; signedIn?: boolean } = {}) {
  mockServer(options);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <AuthProvider>
          <ThemeProvider>
            <MemoryRouter initialEntries={['/puzzles']}>
              <PuzzlesPage />
            </MemoryRouter>
          </ThemeProvider>
        </AuthProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  await waitFor(() => expect(view.container.querySelector('.board-container')).not.toBeNull());
  return view;
}

describe('puzzles page', () => {
  beforeEach(() => {
    // jsdom has no layout, and react-chessboard measures squares to animate a
    // piece; a zero width makes it throw. Give every element a square of geometry.
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 40, height: 40, top: 0, left: 0, right: 40, bottom: 40, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect);
  });
  // Unmount first: react-chessboard measures squares as it unmounts, and the rect
  // stub has to still be in place or teardown throws "Square width not found".
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('asks the server for the puzzle to resume, and says so', async () => {
    await renderPage({ signedIn: true });
    expect(screen.getAllByText(/Mate in 1 · rated 900/).length).toBeGreaterThan(0);
    expect(screen.getByText('Continuing where you stopped')).toBeTruthy();
    // Difficulty and length come from the puzzle's own rating, not a fixed label.
    expect(screen.getByText('Beginner')).toBeTruthy();
    expect(screen.getByText('1 move to find')).toBeTruthy();
    expect(screen.getByText(/88% of players at your level solve it/)).toBeTruthy();
    expect(nextCalls[0]).not.toContain('exclude=');
  });

  it('scores the solve against the puzzle rating and moves on by itself', async () => {
    await renderPage({ signedIn: true });
    fireEvent.click(square('a1'));
    fireEvent.click(square('a8'));

    await waitFor(() => expect(screen.getByText('Solved')).toBeTruthy());
    expect(attempts[0]).toMatchObject({ id: 'p-mate1', body: { moves: ['a1a8'] } });
    expect(screen.getByText(/\+12 puzzle rating/)).toBeTruthy();

    // The next puzzle is requested with the finished one excluded, so it cannot
    // come back — and the solved one is never served again.
    await waitFor(() => expect(screen.getAllByText(/Fork · rated 1500/).length).toBeGreaterThan(0), { timeout: 3000 });
    expect(nextCalls.some((call) => call.includes('exclude=p-mate1'))).toBe(true);
  });

  it('ends the attempt on one wrong move, shows the answer and warns it was rated', async () => {
    await renderPage({ signedIn: true });
    fireEvent.click(square('a1'));
    fireEvent.click(square('a2'));

    // The miss is painted after the attempt round-trip. A loaded CI runner can
    // take a few seconds over that; the assertion is about the outcome, not the
    // latency, so it waits rather than racing the one-second default.
    await waitFor(() => expect(screen.getByText('Not this time')).toBeTruthy(), { timeout: 5_000 });
    expect(attempts[0]).toMatchObject({ id: 'p-mate1', body: { moves: ['a1a2'] } });
    expect(screen.getByText(/−9|-9/)).toBeTruthy();
    expect(screen.getByText('a1a8')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Try again \(not rated\)/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Next puzzle' })).toBeTruthy();
    // The board is closed: no second rated try on the same position.
    expect(attempts).toHaveLength(1);
  });

  it('skips a puzzle without rating it, asking for a different one', async () => {
    await renderPage({ signedIn: true });
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    await waitFor(() => expect(nextCalls.some((call) => call.includes('exclude=p-mate1'))).toBe(true));
    expect(attempts).toHaveLength(0);
  });

  it('says the set is finished instead of repeating a puzzle', async () => {
    mockServer({ exhausted: true, signedIn: true });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToastProvider><AuthProvider><ThemeProvider>
          <MemoryRouter initialEntries={['/puzzles']}><PuzzlesPage /></MemoryRouter>
        </ThemeProvider></AuthProvider></ToastProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByTestId('puzzle-exhausted')).toBeTruthy();
    expect(screen.getByText(/You have tried every puzzle here/)).toBeTruthy();
    expect(document.querySelector('.board-container')).toBeNull();
  });
});
