import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import type { GameReport } from '@shared/analysis';
import { AnalysisPage, mistakeTargets } from '../../web/src/pages/AnalysisPage';
import { ToastProvider } from '../../web/src/app/ToastProvider';
import { ThemeProvider } from '../../web/src/app/ThemeProvider';

// The live engine worker is not the subject here; the panel wiring is.
vi.mock('../../web/src/features/engine/EnginePanel', () => ({
  EnginePanel: ({ fen }: { fen: string }) => <div data-testid="engine-panel">engine {fen.split(' ')[1]}</div>,
}));

function json(body: unknown, code = 200): Response {
  return new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json' } });
}

function renderAnalysis(entry: string) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('/api/auth/session')) return json({ csrfToken: 'csrf', mfaEnabled: false });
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
}

const PGN = '1. e4 e5 2. Nf3';

beforeEach(() => {
  // jsdom has no layout and react-chessboard measures squares when a piece moves.
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    width: 40, height: 40, top: 0, left: 0, right: 40, bottom: 40, x: 0, y: 0, toJSON: () => ({}),
  } as DOMRect);
});

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('analysis page', () => {
  it('reports the imported notation with the corrected wording', async () => {
    renderAnalysis(`/analysis?pgn=${encodeURIComponent(PGN)}`);
    expect(await screen.findByText(/loaded from the supplied notation/i)).toBeTruthy();
    expect(screen.queryByText(/supplies notation/i)).toBeNull();
  });

  it('replaces the card stack with four tabs in one panel', async () => {
    renderAnalysis(`/analysis?pgn=${encodeURIComponent(PGN)}`);
    const tabs = await screen.findAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['Review', 'Engine', 'Import / Export', 'Board']);
    expect(await screen.findByTestId('game-report')).toBeTruthy();
    expect(screen.queryByText(/Game report/)).not.toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: 'Engine' }));
    expect(screen.getByTestId('engine-panel')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: 'Import / Export' }));
    expect(screen.getByLabelText('FEN position')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Copy PGN/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Starting position/i })).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: 'Board' }));
    expect(screen.getByText('Show coordinates')).toBeTruthy();
    expect(screen.getByText('Board theme')).toBeTruthy();
  });

  it('has no duplicate evaluation-history table any more', async () => {
    renderAnalysis(`/analysis?pgn=${encodeURIComponent(PGN)}`);
    await screen.findByTestId('game-report');
    expect(screen.queryByText('Evaluation history')).toBeNull();
    expect(screen.queryByText('Depth')).toBeNull();
  });

  it('steps plies with the arrow keys and jumps with Home and End', async () => {
    renderAnalysis(`/analysis?pgn=${encodeURIComponent(PGN)}`);
    const ply = () => screen.getByTestId('ply-indicator').textContent;
    expect(await screen.findByTestId('ply-indicator')).toHaveProperty('textContent', 'Ply 3 / 3');
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(ply()).toBe('Ply 2 / 3');
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(ply()).toBe('Ply 3 / 3');
    fireEvent.keyDown(window, { key: 'Home' });
    expect(ply()).toBe('Ply 0 / 3');
    fireEvent.keyDown(window, { key: 'End' });
    expect(ply()).toBe('Ply 3 / 3');
  });

  it('leaves arrow keys alone while a text field has focus', async () => {
    renderAnalysis(`/analysis?pgn=${encodeURIComponent(PGN)}`);
    await screen.findByTestId('ply-indicator');
    fireEvent.click(screen.getByRole('tab', { name: 'Import / Export' }));
    const pgnBox = screen.getByPlaceholderText('1. e4 e5 2. Nf3 Nc6');
    pgnBox.focus();
    fireEvent.keyDown(pgnBox, { key: 'ArrowLeft' });
    expect(screen.getByTestId('ply-indicator').textContent).toBe('Ply 3 / 3');
  });

  it('builds the retry loop only from rated mistakes with an engine best move', () => {
    const move = (ply: number, moverIsWhite: boolean, verdict: string, bestMove: string | null) => ({
      ply, san: 'x', moverIsWhite, verdict, bestMove,
      before: { cp: 0, mate: null }, after: { cp: 0, mate: null },
      playedBest: false, accuracy: 100, loss: 0, centipawnLoss: 0,
    });
    const moves = [
      move(1, true, 'best', 'e2e4'),
      move(2, true, 'blunder', 'd2d4'),
      move(3, false, 'mistake', 'e7e5'),
      move(4, true, 'inaccuracy', null),
    ] as unknown as GameReport['moves'];
    expect(mistakeTargets(moves, 'white').map((target) => target.ply)).toEqual([2]);
    expect(mistakeTargets(moves, 'black').map((target) => target.ply)).toEqual([3]);
  });
});
