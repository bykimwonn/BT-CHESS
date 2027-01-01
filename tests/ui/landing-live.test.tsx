import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { LandingPage } from '../../web/src/pages/LandingPage';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';
import { ThemeProvider } from '../../web/src/app/ThemeProvider';

/**
 * Signed out, the landing page is a sales page — but the first thing a visitor
 * should see is that chess is actually being played here. The exhibition strip
 * is the proof, so it must render from the public endpoint with no session and
 * must say something honest when the feed is empty.
 */

const NOW = Date.now();
const liveBoard = {
  timeControl: 'rapid',
  label: 'Rapid 10+0',
  gameId: '11111111-1111-4111-8111-111111111111',
  white: { name: 'Nomsa', level: 12, avatar: '\u{1F985}', botId: 'bot-12' },
  black: { name: 'Tendai', level: 16, avatar: '\u{1F42F}', botId: 'bot-16' },
  initialFen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
  fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
  // The timeline is what the client plays; the server only ever sends the facts.
  timeline: [
    { uci: 'e2e4', san: 'e4', ply: 1, atMs: NOW - 5_500, whiteClockMs: 594_000, blackClockMs: 600_000 },
    { uci: 'e7e5', san: 'e5', ply: 2, atMs: NOW + 4_000, whiteClockMs: 594_000, blackClockMs: 596_000 },
  ],
  moves: [{ uci: 'e2e4', at: 0 }],
  ply: 1,
  totalPly: 2,
  baseMs: 600_000,
  incrementMs: 0,
  turn: 'black',
  lastMove: { from: 'e2', to: 'e4' },
  clockWhiteMs: 594_000,
  clockBlackMs: 600_000,
  startedAt: NOW - 6_000,
  endsAt: NOW + 590_000,
  nextStartsAt: NOW + 596_000,
  phase: 'live',
  result: null,
  termination: null,
  opening: 'King\u2019s Pawn',
  serverNow: NOW,
  cyclePosition: 7,
  cycleSize: 100,
  cycleRemaining: 92,
  animationMs: 0,
};

let boards: unknown[] = [liveBoard];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function renderLanding() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ThemeProvider>
          <AuthProvider>
            <MemoryRouter initialEntries={['/']}><LandingPage /></MemoryRouter>
          </AuthProvider>
        </ThemeProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('landing page live strip', () => {
  beforeEach(() => {
    boards = [liveBoard];
    window.localStorage.clear();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/auth/session')) return json({ user: null, csrfToken: '', mfaEnabled: false });
      if (url.includes('/api/status')) {
        return json({
          mode: 'free', realMoneyEnabled: false, competitionsEnabled: false,
          freeChessEnabled: true, ledgerBaseCurrency: 'USD', freePlayGlobal: true,
        });
      }
      if (url.includes('/api/eligibility')) {
        return json({
          moneyMatches: { allowed: false, blockers: ['Not authorised in your region'] },
          countryOfResidence: 'ZZ', verifiedEligibilityJurisdiction: null,
          ageVerified: false, kycStatus: 'none',
        });
      }
      if (url.includes('/api/exhibitions/live')) {
        return json({ serverNow: Date.now(), boards, pool: { blitz: 100, rapid: 100 } });
      }
      return json({ items: [], unread: 0 });
    }));
  });
  afterEach(() => { vi.unstubAllGlobals(); window.localStorage.clear(); });

  it('shows a running bot board to a visitor with no account', async () => {
    renderLanding();
    const strip = await screen.findByTestId('landing-live');
    await waitFor(() => expect(within(strip).getByTestId('exhibition-rapid')).toBeTruthy());
    expect(within(strip).getByText(/Nomsa/)).toBeTruthy();
    expect(within(strip).getByText(/Tendai/)).toBeTruthy();
    expect(within(strip).getByRole('link', { name: /All boards/ }).getAttribute('href')).toBe('/exhibitions');
  });

  it('keeps the hero when nothing is running, and offers a retry', async () => {
    boards = [];
    renderLanding();
    const strip = await screen.findByTestId('landing-live');
    await waitFor(() => expect(within(strip).getByText(/No live games right now/)).toBeTruthy());
    expect(within(strip).getByRole('button', { name: 'Refresh' })).toBeTruthy();
  });
});
