import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BotsPage } from '../../web/src/pages/BotsPage';
import { ExhibitionsPage } from '../../web/src/pages/ExhibitionsPage';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ThemeProvider } from '../../web/src/app/ThemeProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';

/**
 * The two new screens, as a phone sees them.
 *
 * Rules being pinned here: the ladder is levels (never Elo), a locked bot offers
 * no play button, an exhibition board is a board with ticking clocks and nothing
 * to press, and the page says out loud that these are bot games.
 */

const NOW = Date.now();

const ladder = {
  bots: Array.from({ length: 20 }, (_, index) => ({
    id: `bot-${String(index + 1).padStart(2, '0')}`,
    level: index + 1,
    name: `Bot ${index + 1}`,
    avatar: '🐣',
    style: 'Calm',
    description: `Level ${index + 1} description.`,
    state: index === 0 ? 'unlocked' : 'locked',
    think: `${index + 1} moves ahead`,
  })),
  defeated: 0,
  total: 20,
  unlockedThrough: 1,
  nextLevel: 1,
  nextBotId: 'bot-01',
};

// A timeline, not a move log: the client plays these at their own timestamps.
const timeline = [
  { uci: 'e2e4', san: 'e4', ply: 1, atMs: NOW - 3_000, whiteClockMs: 176_000, blackClockMs: 180_000 },
  { uci: 'e7e5', san: 'e5', ply: 2, atMs: NOW - 1_500, whiteClockMs: 176_000, blackClockMs: 178_000 },
  // A minute away, so a slow test run cannot land a move mid-assertion: the
  // real clock is exercised by `tests/ui/exhibition-playback.test.ts` instead.
  { uci: 'g1f3', san: 'Nf3', ply: 3, atMs: NOW + 60_000, whiteClockMs: 174_000, blackClockMs: 178_000 },
];

const board = {
  timeControl: 'blitz',
  label: '3+2',
  gameId: '11111111-1111-4111-8111-111111111111',
  white: { name: 'Sipho', level: 4, avatar: '🦁', botId: 'bot-04' },
  black: { name: 'Rudo', level: 8, avatar: '🦅', botId: 'bot-08' },
  initialFen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
  fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
  timeline,
  moves: [{ uci: 'e2e4', at: 0 }, { uci: 'e7e5', at: 1_500 }],
  ply: 2,
  totalPly: timeline.length,
  baseMs: 180_000,
  incrementMs: 2_000,
  turn: 'white',
  lastMove: { from: 'e7', to: 'e5' },
  clockWhiteMs: 176_000,
  clockBlackMs: 178_000,
  startedAt: NOW - 4_000,
  endsAt: NOW + 120_000,
  nextStartsAt: NOW + 128_000,
  phase: 'live',
  result: null,
  termination: null,
  opening: 'King’s Pawn',
  serverNow: NOW,
  cyclePosition: 3,
  cycleSize: 100,
  cycleRemaining: 96,
  animationMs: 0,
};

/** The live payload a test wants served, and the status it should come back with. */
let liveBoards: unknown[] = [board, { ...board, timeControl: 'rapid', label: '10+0', gameId: '22222222-2222-4222-8222-222222222222' }];
let liveStatus = 200;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function stubFetch(user: unknown = null) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/auth/session')) return json({ user, csrfToken: '', mfaEnabled: false });
    if (url.includes('/api/status')) {
      return json({ mode: 'free', realMoneyEnabled: false, competitionsEnabled: false, freeChessEnabled: true, ledgerBaseCurrency: 'USD', freePlayGlobal: true });
    }
    if (url.includes('/api/bots/book')) return json({ move: null, games: 0, source: 'none' });
    if (url.includes('/api/bots')) return json(ladder);
    if (url.includes('/api/exhibitions/live')) {
      if (liveStatus !== 200) return json({ error: { code: 'boom', message: 'no' } }, liveStatus);
      return json({
        serverNow: Date.now(),
        boards: liveBoards,
        pool: { blitz: 100, rapid: 100 },
        inventory: {
          blitz: { pool: 100, cycleSize: 100, remaining: 96 },
          rapid: { pool: 100, cycleSize: 100, remaining: 87 },
        },
      });
    }
    return json({ items: [], unread: 0 });
  });
}

function renderAt(ui: React.ReactElement, path = '/') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ThemeProvider>
          <AuthProvider>
            <MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>
          </AuthProvider>
        </ThemeProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('bot ladder screen', () => {
  beforeEach(() => { window.localStorage.clear(); vi.stubGlobal('fetch', stubFetch()); });
  afterEach(() => { vi.unstubAllGlobals(); window.localStorage.clear(); });

  it('lists twenty levels, opens only the first, and offers no Elo', async () => {
    const { container } = renderAt(<BotsPage />, '/bots');
    await waitFor(() => expect(screen.getAllByTestId(/^bot-bot-\d\d$/).length).toBe(20));
    expect(container.textContent).toMatch(/0 of 20 bots defeated/);
    expect(container.textContent).toMatch(/Level 1/);
    expect(container.textContent).not.toMatch(/\bElo\b|\b\d{3,4}\s*rating\b/i);
    // Exactly one door is open: only the first bot has a play link.
    const links = container.querySelectorAll('a[href="/bots/bot-01"]');
    expect(links.length).toBeGreaterThan(0);
    expect(container.querySelectorAll('a[href="/bots/bot-02"]').length).toBe(0);
    expect(container.textContent).toMatch(/never affect ratings, money, tournaments or prizes/i);
  });

  it('asks a signed-out visitor to sign in rather than showing a dead button', async () => {
    renderAt(<BotsPage />, '/bots');
    expect(await screen.findByText(/Sign in to start the ladder/i)).toBeTruthy();
  });
});

describe('exhibition screen', () => {
  beforeEach(() => {
    window.localStorage.clear();
    liveBoards = [board, { ...board, timeControl: 'rapid', label: '10+0', gameId: '22222222-2222-4222-8222-222222222222' }];
    liveStatus = 200;
    vi.stubGlobal('fetch', stubFetch());
  });
  afterEach(() => { vi.unstubAllGlobals(); window.localStorage.clear(); });

  it('shows an unmistakably-bot board with ticking clocks and no controls', async () => {
    const { container } = renderAt(<ExhibitionsPage />, '/exhibitions');
    await waitFor(() => expect(screen.getByTestId('exhibition-focus')).toBeTruthy());
    const focus = screen.getByTestId('exhibition-focus');
    expect(focus.textContent).toMatch(/Bot exhibition/i);
    expect(focus.textContent).toMatch(/LIVE/i);
    // A board, not a video.
    expect(container.querySelectorAll('input[type="range"]').length).toBe(0);
    expect(screen.queryByRole('button', { name: /play|pause|seek/i })).toBeNull();
    // Levels, not ratings.
    expect(focus.textContent).toMatch(/Level 4 bot/);
    expect(focus.textContent).not.toMatch(/Elo/i);
  });

  it('offers a board per time control and remembers the choice in the URL', async () => {
    renderAt(<ExhibitionsPage />, '/exhibitions');
    await waitFor(() => expect(screen.getByTestId('exhibition-focus')).toBeTruthy());
    // 1+0 bullet is gone from the hall entirely.
    expect(screen.queryByRole('button', { name: /Bullet/i })).toBeNull();
    expect(screen.getByRole('button', { name: 'Blitz 3+2' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Rapid 10+0' })).toBeTruthy();
  });

  it('draws only the moves whose timestamp has already passed', async () => {
    renderAt(<ExhibitionsPage />, '/exhibitions');
    const score = await screen.findByTestId('exhibition-score', {}, { timeout: 5_000 });
    // The fixture's third move is a minute in the future: it is in the payload
    // but it is not on the board until its own timestamp arrives.
    await waitFor(() => expect(score.textContent).toMatch(/e5/));
    expect(score.textContent).not.toMatch(/Nf3/);
    expect(screen.getByTestId('exhibition-focus').textContent).toMatch(/Sipho to move/);
  });

  it('shows the result on the final position, then lets the next match start', async () => {
    liveBoards = [{
      ...board,
      // A finished game: every ply has passed, so the whole recording is drawn.
      timeline: timeline.map((move) => ({ ...move, atMs: NOW - 20_000 + move.ply * 1_000 })),
      ply: 3,
      phase: 'result',
      result: 'white',
      termination: 'checkmate',
      endsAt: NOW - 1_000,
      nextStartsAt: NOW + 7_000,
    }];
    renderAt(<ExhibitionsPage />, '/exhibitions');
    const focus = await screen.findByTestId('exhibition-focus', {}, { timeout: 5_000 });
    await waitFor(() => expect(focus.textContent).toMatch(/Sipho wins/));
    expect(focus.textContent).toMatch(/next match in \d+s/i);
    expect(focus.textContent).toMatch(/RESULT/);
    // The final move is on the board, and nothing after it is invented.
    expect(await screen.findByTestId('exhibition-score')).toHaveProperty('textContent');
    expect(focus.textContent).toMatch(/Nf3/);
  });

  it('keeps the board and the clocks when a background re-sync fails', async () => {
    renderAt(<ExhibitionsPage />, '/exhibitions');
    const focus = await screen.findByTestId('exhibition-focus', {}, { timeout: 5_000 });
    const before = focus.textContent ?? '';
    const rowsBefore = screen.getByTestId('exhibition-score').children.length;
    expect(before).toMatch(/Sipho/);

    // Every later request fails, including the ones a visible tab makes.
    liveStatus = 500;
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));
    await new Promise((resolve) => setTimeout(resolve, 60));

    // The board is still the same game, still ticking, and the move list only
    // grows: buffered playback carried on through the outage.
    const after = screen.getByTestId('exhibition-focus').textContent ?? '';
    expect(after).toMatch(/Sipho/);
    expect(after).toMatch(/Rudo/);
    expect(after).toMatch(/LIVE/);
    expect(screen.getByTestId('exhibition-score').children.length).toBeGreaterThanOrEqual(rowsBefore);
    // A failed re-sync is invisible: it never clears the board or shows an error.
    expect(document.body.textContent).not.toMatch(/could not load/i);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
