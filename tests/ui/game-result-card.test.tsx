import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';
import { ThemeProvider } from '../../web/src/app/ThemeProvider';
import { GamePage } from '../../web/src/pages/GamePage';

/**
 * The last screen of a game is the one that decides whether there is another
 * game. It has to say what happened in the player's own terms, show the rating
 * change for a rated game, and offer three obvious doors: rematch, review, or a
 * fresh game. A free rematch must not ask for a confirmation nobody needs.
 */

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const seat = (id: string, username: string, rating = 1500) => ({ userId: id, username, rating, connected: true });

type Overrides = {
  result: 'white' | 'black' | 'draw' | 'void';
  termination: string;
  rated?: boolean;
  ratingDelta?: number | null;
};

function snapshot({ result, termination, rated = true, ratingDelta = 20 }: Overrides) {
  const white = seat('me', 'me', result === 'white' ? 1520 : 1480);
  const black = seat('rival', 'rival', result === 'white' ? 1480 : 1520);
  return {
    id: 'g1', version: 9, status: 'finished', mode: 'test', rated,
    fen: START, initialFen: START, pgn: '', moves: [
      { ply: 1, san: 'e4', uci: 'e2e4', fen: START, clockMs: 180000, color: 'w', createdAt: new Date().toISOString() },
    ],
    white, black,
    timeControl: { category: 'blitz', baseMs: 180000, incrementMs: 0 },
    whiteClockMs: 180000, blackClockMs: 180000, turnStartedAt: null,
    startedAt: new Date().toISOString(), serverTime: new Date().toISOString(),
    result, termination, ratingDelta, lastMove: { from: 'e2', to: 'e4' },
    drawOfferBy: null, inCheck: false, competition: null, connection: 'connected', legalMoves: [],
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

let challengePosts = 0;

function mockGame(game: ReturnType<typeof snapshot>) {
  challengePosts = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.includes('/api/auth/session')) return json({ user: { id: 'me', username: 'me', rating: 1500, role: 'player' }, csrfToken: 'csrf', mfaEnabled: false });
    if (url.endsWith('/api/challenges') && method === 'POST') {
      challengePosts += 1;
      return json({ challenge: { id: 'c1' }, inviteUrl: null });
    }
    if (url.endsWith('/api/games/g1')) return json(game);
    if (url.includes('/api/games/g1/chat')) return json({ items: [] });
    return json({ ok: true });
  }));
}

function renderGame() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <AuthProvider>
          <ThemeProvider>
            <MemoryRouter initialEntries={['/game/g1']}>
              <Routes>
                <Route path="/game/:id" element={<GamePage />} />
                <Route path="/challenge/:id" element={<div>Contract offered</div>} />
              </Routes>
            </MemoryRouter>
          </ThemeProvider>
        </AuthProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    width: 40, height: 40, top: 0, left: 0, right: 40, bottom: 40, x: 0, y: 0, toJSON: () => ({}),
  } as DOMRect);
  window.localStorage.clear();
});

afterEach(() => {
  // cleanup() must run before the globals go: react-chessboard measures on unmount.
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe('post-game result card', () => {
  it('leads with the outcome in the player\'s words, the rating change and three doors', async () => {
    mockGame(snapshot({ result: 'white', termination: 'resignation', ratingDelta: 20 }));
    renderGame();

    const card = await screen.findByTestId('result-card');
    expect(card.getAttribute('data-outcome')).toBe('win');
    expect(screen.getByRole('heading', { name: 'Opponent resigned' })).toBeTruthy();
    expect(screen.getByTestId('rating-delta').textContent).toBe('+20');
    expect(card.textContent).toContain('1520');

    const rematch = screen.getByRole('button', { name: /Rematch/ });
    const review = screen.getByRole('link', { name: /Review & retry mistakes/ });
    const newGame = screen.getByRole('link', { name: /New game/ });
    expect(review.getAttribute('href')).toBe('/analysis?gameId=g1&autoRate=1');
    expect(newGame.getAttribute('href')).toBe('/play');

    fireEvent.click(rematch);
    // A free game rematches immediately: no dialog, straight to the new contract.
    expect(await screen.findByText('Contract offered')).toBeTruthy();
    await waitFor(() => expect(challengePosts).toBe(1));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('reads a loss as a loss and shows a negative delta', async () => {
    mockGame(snapshot({ result: 'black', termination: 'checkmate', ratingDelta: -12 }));
    renderGame();

    const card = await screen.findByTestId('result-card');
    expect(card.getAttribute('data-outcome')).toBe('loss');
    expect(screen.getByRole('heading', { name: 'Checkmate · You lost' })).toBeTruthy();
    expect(screen.getByTestId('rating-delta').textContent).toBe('−12');
  });

  it('names the drawing rule and omits the rating pill on a casual game', async () => {
    mockGame(snapshot({ result: 'draw', termination: 'stalemate', rated: false, ratingDelta: null }));
    renderGame();

    const card = await screen.findByTestId('result-card');
    expect(card.getAttribute('data-outcome')).toBe('draw');
    expect(screen.getByRole('heading', { name: 'Draw by stalemate' })).toBeTruthy();
    expect(screen.queryByTestId('rating-delta')).toBeNull();
    expect(card.textContent).toContain('Casual');
  });
});
