import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';
import { ThemeProvider } from '../../web/src/app/ThemeProvider';
import { PuzzlesPage } from '../../web/src/pages/PuzzlesPage';

/**
 * The puzzle page is a board, not a list: one position at a time, a solved line
 * records itself and the next puzzle arrives without a button press.
 */

const mateInOne = {
  id: 'p-mate1', fen: '6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1',
  theme: 'mateIn1', rating: 900, source: 'original-composed',
};
const forkPuzzle = {
  id: 'p-fork', fen: 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w kq - 0 1',
  theme: 'fork', rating: 1500, source: 'lichess-cc0',
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const square = (id: string) => document.querySelector(`[data-square="${id}"]`) as HTMLElement;

async function renderPage() {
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
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/api/auth/session')) {
        return json({ error: { code: 'unauthorized', message: 'Sign in first' } }, 401);
      }
      if (url.includes('/api/puzzles/next')) return json({ item: forkPuzzle });
      if (url.endsWith('/api/puzzles/p-mate1/reply') && method === 'POST') {
        return json({ correct: true, complete: true, reply: null, fen: mateInOne.fen, rating: 900 });
      }
      if (url.includes('/api/puzzles')) return json({ items: [mateInOne, forkPuzzle] });
      return json({ items: [] });
    }));
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('shows one board instead of a list of positions', async () => {
    await renderPage();
    expect(screen.queryByText(/positions$/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /Fork · 1500/ })).toBeNull();
    // The theme strip is the only chooser.
    expect(screen.getByRole('button', { name: 'Mate in 2' })).toBeTruthy();
  });

  it('moves to the next puzzle by itself once the line is solved', async () => {
    await renderPage();
    expect(screen.getAllByText(/Mate in 1 · rated 900/).length).toBeGreaterThan(0);

    fireEvent.click(square('a1'));
    fireEvent.click(square('a8'));

    await waitFor(() => expect(screen.getByText(/Solved/)).toBeTruthy());
    await waitFor(() => expect(screen.getAllByText(/Fork · rated 1500/).length).toBeGreaterThan(0), { timeout: 2000 });
  });
});
