import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';
import { ThemeProvider } from '../../web/src/app/ThemeProvider';
import { GamePage } from '../../web/src/pages/GamePage';

/**
 * Premoves on the live board: you may choose your reply while the opponent is
 * thinking, and it is played the instant the position allows it.
 */

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const AFTER_E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1';

const seat = (id: string, username: string, rating: number) => ({ userId: id, username, rating, connected: true });

function snapshot(overrides: Record<string, unknown>) {
  return {
    id: 'g1', version: 1, status: 'active', mode: 'test',
    fen: START, initialFen: START, pgn: '', moves: [],
    white: seat('opponent', 'tariro', 1500), black: seat('me', 'me', 1500),
    timeControl: { category: 'blitz', baseMs: 180000, incrementMs: 2000 },
    whiteClockMs: 180000, blackClockMs: 180000, turnStartedAt: new Date().toISOString(),
    startedAt: new Date().toISOString(), serverTime: new Date().toISOString(),
    result: null, termination: null, lastMove: null, drawOfferBy: null, inCheck: false,
    competition: null, connection: 'connected', legalMoves: [],
    ...overrides,
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const square = (id: string) => document.querySelector(`[data-square="${id}"]`) as HTMLElement;

async function renderGame() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <AuthProvider>
          <ThemeProvider>
            <MemoryRouter initialEntries={['/game/g1']}>
              <Routes><Route path="/game/:id" element={<GamePage />} /></Routes>
            </MemoryRouter>
          </ThemeProvider>
        </AuthProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  await waitFor(() => expect(document.querySelector('.board-container')).not.toBeNull());
}

describe('premoves', () => {
  let phase: 'white' | 'black';
  let moveBodies: any[];

  beforeEach(() => {
    phase = 'white';
    moveBodies = [];
    // jsdom has no layout; react-chessboard measures squares when a piece moves.
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 40, height: 40, top: 0, left: 0, right: 40, bottom: 40, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect);
    window.localStorage.clear();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/api/auth/session')) {
        return json({ user: { id: 'me', username: 'me', rating: 1500, role: 'player' }, csrfToken: 'csrf', mfaEnabled: false });
      }
      if (url.includes('/api/games/g1/moves') && method === 'POST') {
        moveBodies.push(JSON.parse(String(init?.body ?? '{}')));
        return json({ snapshot: snapshot({ fen: AFTER_E4, version: 3, legalMoves: [] }) });
      }
      if (url.endsWith('/api/games/g1')) {
        return json(phase === 'white'
          ? snapshot({ legalMoves: ['e2e4'] })
          : snapshot({ fen: AFTER_E4, version: 2, legalMoves: ['e7e5', 'e7e6', 'b8c6'] }));
      }
      if (url.includes('/api/games/g1/chat')) return json({ items: [] });
      return json({ ok: true });
    }));
  });
  // Unmount before the layout stub is restored: react-chessboard measures the
  // source square in a passive effect, and a teardown-time render without the
  // stub throws "Square width not found" in whichever run loses the race.
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); window.localStorage.clear(); });

  it('queues a reply during the opponent turn and plays it when the turn arrives', async () => {
    await renderGame();

    // White is thinking: the black pawn may be picked up and sent to e5.
    // The two clicks are retried because the board only accepts input once the
    // first snapshot has been applied, which under a loaded CI run lands after
    // the container itself is on screen.
    await waitFor(() => {
      const from = square('e7');
      const to = square('e5');
      if (!from || !to) throw new Error('board squares are not rendered yet');
      fireEvent.click(from);
      fireEvent.click(to);
      expect(screen.getByText(/Premove queued/i)).toBeTruthy();
    });
    expect(moveBodies).toHaveLength(0);

    // White plays; the next poll turns the board over to black.
    phase = 'black';
    await waitFor(() => expect(moveBodies.length).toBe(1), { timeout: 6000 });
    expect(moveBodies[0]).toMatchObject({ from: 'e7', to: 'e5' });
  }, 15000);
});
