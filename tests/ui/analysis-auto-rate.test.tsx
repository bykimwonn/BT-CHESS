import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { AnalysisPage } from '../../web/src/pages/AnalysisPage';
import { ToastProvider } from '../../web/src/app/ToastProvider';
import { ThemeProvider } from '../../web/src/app/ThemeProvider';

/**
 * `?autoRate=1` is the "Review & retry mistakes" door on the result card: the
 * stored game loads and Stockfish starts rating it without a second click.
 */

vi.mock('../../web/src/features/engine/EnginePanel', () => ({
  EnginePanel: ({ autoAnalyse }: { autoAnalyse?: boolean }) => (
    <div data-testid="engine-panel">{autoAnalyse ? 'analysing' : 'idle'}</div>
  ),
}));

const PGN = '[Event "UniChess"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 *';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function renderAnalysis(entry: string) {
  const requests: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    if (url.startsWith('/api/auth/session')) return json({ csrfToken: 'csrf', mfaEnabled: false });
    if (url.endsWith('/api/games/g1/pgn')) return new Response(PGN, { status: 200, headers: { 'content-type': 'application/x-chess-pgn' } });
    throw new Error(`Unexpected request: ${url}`);
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter initialEntries={[entry]}>
      <QueryClientProvider client={client}>
        <ToastProvider><ThemeProvider><AnalysisPage /></ThemeProvider></ToastProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return requests;
}

beforeEach(() => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    width: 40, height: 40, top: 0, left: 0, right: 40, bottom: 40, x: 0, y: 0, toJSON: () => ({}),
  } as DOMRect);
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe('review & retry entry point', () => {
  it('starts rating the stored game as soon as the PGN has loaded', async () => {
    const requests = renderAnalysis('/analysis?gameId=g1&autoRate=1');

    expect(await screen.findByRole('button', { name: /Stop rating/i })).toBeTruthy();
    expect(await screen.findByTestId('engine-panel')).toBeTruthy();
    expect(requests.some((url) => url.endsWith('/api/games/g1/pgn'))).toBe(true);
    // The board starts at the top of the game so every ply can be rated.
    expect(screen.getByRole('button', { name: /Stop rating/i }).closest('.row-wrap')?.textContent).toContain('Analysing 0 of 6');
  });

  it('waits for the operator to press Rate whole game without the flag', async () => {
    renderAnalysis('/analysis?gameId=g1');
    expect(await screen.findByRole('button', { name: /Rate whole game/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Stop rating/i })).toBeNull();
  });
});
