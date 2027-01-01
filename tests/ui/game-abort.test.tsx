import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';
import { ThemeProvider } from '../../web/src/app/ThemeProvider';
import { GamePage } from '../../web/src/pages/GamePage';

/**
 * Before two plies the honest exit is Abort (void, both stakes back, no rating).
 * Once play is real the only exit is Resign, so nobody can undo a losing game by
 * "aborting" it after the fact.
 */

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const seat = (id: string, username: string) => ({ userId: id, username, rating: 1500, connected: true });
const move = (ply: number, san: string) => ({ ply, san, from: 'e2', to: 'e4', fen: START, clockMs: 180000, at: new Date().toISOString() });

function snapshot(moves: unknown[]) {
  return {
    id: 'g1', version: moves.length + 1, status: 'active', mode: 'test',
    fen: START, initialFen: START, pgn: '', moves,
    white: seat('me', 'me'), black: seat('rival', 'rival'),
    timeControl: { category: 'blitz', baseMs: 180000, incrementMs: 0 },
    whiteClockMs: 180000, blackClockMs: 180000, turnStartedAt: new Date().toISOString(),
    startedAt: new Date().toISOString(), serverTime: new Date().toISOString(),
    result: null, termination: null, lastMove: null, drawOfferBy: null, inCheck: false,
    competition: null, connection: 'connected', legalMoves: [], myColor: 'white',
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

let aborts = 0;

function mock(moves: unknown[]) {
  aborts = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.includes('/api/auth/session')) return json({ user: { id: 'me', username: 'me', rating: 1500, role: 'player' }, csrfToken: 'csrf', mfaEnabled: false });
    if (url.endsWith('/api/games/g1/abort') && method === 'POST') { aborts += 1; return json({ snapshot: { ...snapshot(moves), status: 'finished', result: 'void', termination: 'void' } }); }
    if (url.endsWith('/api/games/g1')) return json(snapshot(moves));
    if (url.includes('/api/games/g1/chat')) return json({ items: [] });
    return json({ ok: true });
  }));
}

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

describe('leaving an unfinished game', () => {
  beforeEach(() => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 40, height: 40, top: 0, left: 0, right: 40, bottom: 40, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect);
    window.localStorage.clear();
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); window.localStorage.clear(); });

  it('offers Abort before real play and voids the game after one confirmation', async () => {
    mock([]);
    await renderGame();
    // The exits live behind "More" so the live toolbar stays four items wide.
    fireEvent.click(await screen.findByRole('button', { name: /More/ }));
    const abort = await screen.findByRole('button', { name: /Abort game/ });
    // Aborting is only on offer before real play; Resign is not shown at all yet.
    expect(screen.queryByRole('button', { name: /^Resign/ })).toBeNull();

    fireEvent.click(abort);
    expect(await screen.findByText('Abort this game?')).toBeTruthy();
    expect(screen.getByText(/both stakes are returned in full/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Abort game' }));

    await waitFor(() => expect(aborts).toBe(1));
    expect(await screen.findByText('Game aborted')).toBeTruthy();
  });

  it('offers only Resign once two plies are on the board', async () => {
    mock([move(1, 'e4'), move(2, 'e5')]);
    await renderGame();
    fireEvent.click(await screen.findByRole('button', { name: /More/ }));
    expect(await screen.findByRole('button', { name: /^Resign/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Abort/ })).toBeNull();
  });
});
