import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PlayerDashboard } from '../../web/src/components/PlayerDashboard';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';
import { ThemeProvider } from '../../web/src/app/ThemeProvider';

/**
 * The dashboard is the "above the fold" contract: one greeting line, one place
 * to create a game, the live lobby beside it, and nothing that prices a stake a
 * second time. The lapsed card that duplicated the stake ladder and the dead
 * "Create bet link" button must not come back.
 */

const BLITZ = { category: 'blitz', baseMs: 180_000, incrementMs: 2_000 };

const other = { id: 'u2', username: 'sibongile', rating: 1610 };
const freeChallenge = {
  id: '22222222-2222-4222-8222-222222222222', kind: 'open',
  creator: other, opponent: null, timeControl: BLITZ, stakeCents: 0, terms: null,
  ratingMin: 1310, ratingMax: 1910, status: 'open', rated: true,
  creatorColor: 'random', expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
  createdAt: new Date().toISOString(), inviteUrl: null, gameId: null, requiresAcceptance: false,
};
const casualChallenge = { ...freeChallenge, id: '33333333-3333-4333-8333-333333333333', rated: false };
const stakedChallenge = {
  ...freeChallenge, id: '44444444-4444-4444-8444-444444444444', stakeCents: 5000,
  terms: { stakeCents: 5000, potCents: 10_000, feeCents: 500, payoutCents: 9_500, feeBps: 500, currency: 'USD', drawPolicy: 'refund-both-no-fee', version: 1 },
  requiresAcceptance: true,
};

const NOW = Date.now();
const liveBoard = {
  timeControl: 'blitz',
  label: 'Blitz 3+2',
  gameId: '11111111-1111-4111-8111-111111111111',
  white: { name: 'Sipho', level: 4, avatar: '\u{1F981}', botId: 'bot-04' },
  black: { name: 'Rudo', level: 8, avatar: '\u{1F985}', botId: 'bot-08' },
  initialFen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
  fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
  // The timeline is what the client plays; the server only ever sends the facts.
  timeline: [
    { uci: 'e2e4', san: 'e4', ply: 1, atMs: NOW - 3_500, whiteClockMs: 176_000, blackClockMs: 180_000 },
    { uci: 'e7e5', san: 'e5', ply: 2, atMs: NOW + 3_000, whiteClockMs: 176_000, blackClockMs: 178_000 },
  ],
  moves: [{ uci: 'e2e4', at: 0 }],
  ply: 1,
  totalPly: 2,
  baseMs: 180_000,
  incrementMs: 0,
  turn: 'black',
  lastMove: { from: 'e2', to: 'e4' },
  clockWhiteMs: 176_000,
  clockBlackMs: 180_000,
  startedAt: NOW - 4_000,
  endsAt: NOW + 120_000,
  nextStartsAt: NOW + 128_000,
  phase: 'live',
  result: null,
  termination: null,
  opening: 'King\u2019s Pawn',
  serverNow: NOW,
  cyclePosition: 3,
  cycleSize: 100,
  cycleRemaining: 97,
  animationMs: 0,
};

/** What `/api/exhibitions/live` answers; a test can empty it to prove the retry state. */
let exhibitionBoards: unknown[] = [liveBoard];

function LocationProbe() {
  const location = useLocation();
  return <span data-testid="location">{location.pathname}</span>;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

let accepted: string[] = [];

function renderDashboard() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ThemeProvider>
          <AuthProvider>
            <MemoryRouter initialEntries={['/']}>
              <Routes>
                <Route path="/" element={<><PlayerDashboard /><LocationProbe /></>} />
                <Route path="/game/:id" element={<LocationProbe />} />
                <Route path="/wallet" element={<LocationProbe />} />
              </Routes>
            </MemoryRouter>
          </AuthProvider>
        </ThemeProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('signed-in dashboard', () => {
  beforeEach(() => {
    accepted = [];
    exhibitionBoards = [liveBoard];
    window.localStorage.clear();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/api/auth/session')) {
        return json({ user: { id: 'u1', username: 'tariro', displayName: 'Tariro', rating: 1580, role: 'player' }, csrfToken: 'csrf', mfaEnabled: false });
      }
      if (url.includes('/api/status')) {
        return json({ mode: 'real', realMoneyEnabled: true, competitionsEnabled: true, freeChessEnabled: true, ledgerBaseCurrency: 'USD', freePlayGlobal: true });
      }
      if (url.includes('/api/wallet')) {
        return json({ availableCents: 2500, reservedCents: 0, totalCents: 2500, currency: 'USD', pendingDepositsCents: 0, pendingWithdrawalsCents: 0, source: 'ledger' });
      }
      if (url.includes('/profile')) return json({ rating: 1580, rating_history: [] });
      if (url.includes('/api/games')) {
        return json({ items: [
          { id: 'g1', status: 'active', result: null, outcome: 'ongoing', time_control: BLITZ, white_name: 'tariro', black_name: 'sibongile', played_white: true, started_at: new Date().toISOString() },
          { id: 'g2', status: 'finished', result: 'white', outcome: 'win', time_control: BLITZ, white_name: 'tariro', black_name: 'kuda', played_white: true, started_at: new Date().toISOString() },
          { id: 'g3', status: 'finished', result: 'black', outcome: 'loss', time_control: BLITZ, white_name: 'anna', black_name: 'tariro', played_white: false, started_at: new Date().toISOString() },
          { id: 'g4', status: 'finished', result: 'draw', outcome: 'draw', time_control: BLITZ, white_name: 'tariro', black_name: 'joe', played_white: true, started_at: new Date().toISOString() },
          { id: 'g5', status: 'finished', result: 'white', outcome: 'win', time_control: BLITZ, white_name: 'tariro', black_name: 'zoe', played_white: true, started_at: new Date().toISOString() },
        ] });
      }
      if (url.includes('/api/puzzles/next')) {
        return json({
          item: {
            id: 'p1', fen: 'r1bqkb1r/pppp1ppp/2n2n2/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4',
            rating: 1420, theme: 'fork', solverMoves: 2, difficulty: { key: 'intermediate', label: 'Intermediate' },
          },
          resumed: false, exhausted: false, remaining: 42,
        });
      }
      if (url.includes('/api/puzzles')) {
        return json({ items: [{ id: 'p1', fen: 'r1bqkb1r/pppp1ppp/2n2n2/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4', rating: 1420, theme: 'fork' }] });
      }
      if (url.includes('/api/exhibitions/live')) {
        return json({ serverNow: Date.now(), boards: exhibitionBoards, pool: { blitz: 100, rapid: 100 } });
      }
      if (url.includes('/api/challenges') && method === 'POST' && url.includes('/accept')) {
        accepted.push(url);
        return json({ gameId: 'g-new' }, 201);
      }
      if (url.includes('/api/challenges')) {
        return json({ items: [freeChallenge, casualChallenge, stakedChallenge], total: 3 });
      }
      if (url.includes('/api/games/') && url.includes('/presence')) return json({ ok: true });
      return json({ items: [], unread: 0 });
    }));
  });
  afterEach(() => { vi.unstubAllGlobals(); window.localStorage.clear(); });

  it('keeps the greeting to one strip with rating, balance and a resume link', async () => {
    renderDashboard();
    await waitFor(() => expect(screen.getByTestId('dashboard-greeting')).toBeTruthy());
    const greeting = screen.getByTestId('dashboard-greeting');
    expect(within(greeting).getByText(/Welcome back, Tariro/)).toBeTruthy();
    expect(within(greeting).getByText(/Rating 1580/)).toBeTruthy();
    await waitFor(() => expect(within(greeting).getByText(/\$25\.00 available/)).toBeTruthy());
    expect(within(greeting).getByRole('link', { name: /\$25\.00 available/ }).getAttribute('href')).toBe('/wallet');
    expect(within(greeting).getByTestId('resume-game')).toBeTruthy();
  });

  it('renders exactly one create card and one live lobby', async () => {
    const { container } = renderDashboard();
    await waitFor(() => expect(screen.getByTestId('open-challenges')).toBeTruthy());
    expect(container.querySelectorAll('[data-testid="create-game"]').length).toBe(1);
    expect(container.querySelectorAll('[data-testid="open-challenges"]').length).toBe(1);
  });

  it('shows the exhibition board on the dashboard, not just on the lobby', async () => {
    renderDashboard();
    const strip = await screen.findByTestId('dashboard-live');
    await waitFor(() => expect(within(strip).getByTestId('exhibition-blitz')).toBeTruthy());
    expect(within(strip).getByText(/Sipho/)).toBeTruthy();
    expect(within(strip).getByText(/Rudo/)).toBeTruthy();
    // The strip and the board each carry the pill.
    expect(within(strip).getAllByText(/LIVE/).length).toBeGreaterThan(1);
    expect(within(strip).getByRole('link', { name: /All boards/ }).getAttribute('href')).toBe('/exhibitions');
  });

  it('offers a retry instead of an empty strip when no board is running', async () => {
    exhibitionBoards = [];
    renderDashboard();
    const strip = await screen.findByTestId('dashboard-live');
    await waitFor(() => expect(within(strip).getByText(/No live games right now/)).toBeTruthy());
    expect(within(strip).getByRole('button', { name: 'Refresh' })).toBeTruthy();
  });

  it('drops the duplicate stake cards and dead buttons', async () => {
    const { container } = renderDashboard();
    await waitFor(() => expect(screen.getByTestId('open-challenges')).toBeTruthy());
    const text = container.textContent ?? '';
    expect(text).not.toMatch(/Staked matches/i);
    expect(text).not.toMatch(/Create bet link/i);
    expect(text).not.toMatch(/Pick a stake/i);
    expect(text).not.toMatch(/Play for stakes/i);
    expect(text).not.toMatch(/Play free/i);
    // No hardcoded example payout anywhere on the dashboard.
    expect(text).not.toMatch(/\$9\.50/);
    expect(container.querySelectorAll('[aria-label="Pot breakdown"]').length).toBe(0);
  });

  it('shows the live feed with payout, rating mode and one-tap accept', async () => {
    renderDashboard();
    await waitFor(() => expect(screen.getByTestId('open-challenges')).toBeTruthy());
    await waitFor(() => expect(screen.getAllByTestId('challenge-row').length).toBe(3));
    const lobby = screen.getByTestId('open-challenges');
    expect(within(lobby).getAllByText('@sibongile').length).toBeGreaterThan(0);
    expect(within(lobby).getAllByText(/Rated/).length).toBeGreaterThan(0);
    expect(within(lobby).getAllByText(/Casual/).length).toBeGreaterThan(0);
    // $50 each is priced from the server's terms, not from a local example.
    expect(within(lobby).getByText(/\$50 each · winner \$95\.00/)).toBeTruthy();
    expect(within(lobby).getAllByRole('button', { name: 'Accept' }).length).toBeGreaterThan(0);
  });

  it('offers a deposit instead of a broken accept when the balance is short', async () => {
    renderDashboard();
    await waitFor(() => expect(screen.getAllByTestId('challenge-row').length).toBe(3));
    const stakedRow = screen.getAllByTestId('challenge-row').find((row) => row.textContent?.includes('$50'))!;
    // The wallet balance resolves after the lobby, so this is a wait, not a race.
    await waitFor(() => expect(within(stakedRow).queryByRole('button', { name: 'Accept' })).toBeNull());
    const deposit = within(stakedRow).getByRole('link', { name: /Deposit to join/i });
    expect(deposit.getAttribute('href')).toBe('/wallet');
  });

  it('accepts a free challenge in one tap and opens the board', async () => {
    renderDashboard();
    await waitFor(() => expect(screen.getAllByTestId('challenge-row').length).toBe(3));
    const freeRow = screen.getAllByTestId('challenge-row').find((row) => row.textContent?.includes('Free'))!;
    fireEvent.click(within(freeRow).getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(accepted.length).toBe(1));
    expect(accepted[0]).toContain('/api/challenges/22222222-2222-4222-8222-222222222222/accept');
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/game/g-new'));
  });

  it('lists the last three finished games with an analyze link and a history link', async () => {
    renderDashboard();
    await waitFor(() => expect(screen.getByTestId('recent-games')).toBeTruthy());
    const panel = screen.getByTestId('recent-games');
    await waitFor(() => expect(within(panel).getAllByRole('link', { name: 'Analyze' }).length).toBe(3));
    expect(within(panel).getByRole('link', { name: /History/ }).getAttribute('href')).toBe('/history');
    expect(within(panel).queryByText('zoe')).toBeNull();
    // The review page reads the query string as `gameId`; `game` opened a blank board.
    expect(within(panel).getAllByRole('link', { name: 'Analyze' })[0].getAttribute('href'))
      .toBe('/analysis?gameId=g2');
  });

  it('keeps the daily puzzle compact with a solve link', async () => {
    renderDashboard();
    await waitFor(() => expect(screen.getByTestId('daily-puzzle')).toBeTruthy());
    const panel = screen.getByTestId('daily-puzzle');
    await waitFor(() => expect(within(panel).getByRole('link', { name: /Solve now/i })).toBeTruthy());
    // The dashboard card shows the puzzle the trainer will serve — difficulty,
    // rating and the number of moves to find, not a raw theme key.
    expect(within(panel).getByText(/Intermediate · rated 1420 · 2 moves/)).toBeTruthy();
    expect(within(panel).getByText('Your next puzzle')).toBeTruthy();
  });
});
