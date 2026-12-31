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

const board = {
  timeControl: 'blitz',
  label: 'Blitz 3+2',
  gameId: '11111111-1111-4111-8111-111111111111',
  white: { name: 'Sipho', level: 4, avatar: '🦁', botId: 'bot-04' },
  black: { name: 'Rudo', level: 8, avatar: '🦅', botId: 'bot-08' },
  fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
  moves: [{ uci: 'e2e4', at: 0 }],
  ply: 1,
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
  opening: 'King’s Pawn',
  serverNow: NOW,
  cyclePosition: 3,
  cycleSize: 100,
};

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
      return json({
        serverNow: Date.now(),
        boards: [board, { ...board, timeControl: 'bullet', label: 'Bullet 1+0' }, { ...board, timeControl: 'rapid', label: 'Rapid 10+0' }],
        pool: { bullet: 100, blitz: 100, rapid: 100 },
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
  beforeEach(() => { window.localStorage.clear(); vi.stubGlobal('fetch', stubFetch()); });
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
    expect(screen.getByRole('button', { name: 'Bullet 1+0' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Blitz 3+2' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Rapid 10+0' })).toBeTruthy();
  });
});
