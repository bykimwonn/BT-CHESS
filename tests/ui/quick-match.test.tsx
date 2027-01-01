import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PlayPage } from '../../web/src/pages/PlayPage';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ThemeProvider } from '../../web/src/app/ThemeProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';
import { QUICK_MATCH_BOT_AFTER_MS } from '@shared/matchmaking';

/**
 * The lobby's one-tap queue, from the browser's side.
 *
 * What is pinned here is the behaviour a phone actually has: the tap *is* the
 * request, a double tap is still one entry, the bot offer appears while the queue
 * keeps running, and a human who arrives at that exact moment wins — the bot is
 * never started on top of a real game.
 */

interface Call { method: string; url: string; body: unknown }
let calls: Call[] = [];
let queueResponses: Array<{ status: string; gameId?: string }> = [];
let cancelResponse: { status: 'cancelled' } | { status: 'matched'; gameId: string } = { status: 'cancelled' };

const session = {
  user: {
    id: '11111111-1111-4111-8111-111111111111',
    username: 'LobbyTester',
    displayName: 'Lobby Tester',
    role: 'player',
    status: 'active',
    emailVerified: true,
    ageVerified: true,
    mfaEnabled: false,
    mustChangePassword: false,
    needsUsername: false,
  },
  csrfToken: 'csrf-token',
  mfaEnabled: false,
};

const platformStatus = {
  mode: 'free', freeChessEnabled: true, competitionsEnabled: false, realMoneyEnabled: false,
  realMoneyBlockers: [], feeBps: 500,
};

function json(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function stubFetch() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : String(input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    const path = url.replace(/^https?:\/\/[^/]+/, '');

    if (path === '/api/auth/session') return json(session);
    if (path === '/api/status') return json(platformStatus);
    if (path === '/api/me') return json({ rating: 1280 });
    if (path === '/api/wallet') return json({ availableCents: 0, currency: 'USD' });
    if (path === '/api/notifications') return json({ items: [], unread: 0 });
    if (path.startsWith('/api/challenges/incoming')) return json({ items: [], count: 0 });
    if (path.startsWith('/api/challenges?')) return json({ items: [], total: 0, limit: 20, offset: 0 });
    if (path.startsWith('/api/exhibitions/live')) {
      return json({ serverNow: Date.now(), boards: [], pool: { blitz: 0, rapid: 0 }, inventory: {} });
    }
    if (path === '/api/matchmaking' && method === 'POST') {
      return json({ status: 'queued', ticketId: 'ticket-1' }, 202);
    }
    if (path === '/api/matchmaking' && method === 'GET') {
      const next = queueResponses.shift() ?? { status: 'queued' };
      return json(next);
    }
    if (path === '/api/matchmaking' && method === 'DELETE') return json(cancelResponse);
    if (path === '/api/bots/games' && method === 'POST') return json({ gameId: 'bot-game-1', source: 'quick_fallback' }, 201);
    return json({ items: [], total: 0 }, 200);
  });
}

function renderLobby() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ThemeProvider>
          <AuthProvider>
            <MemoryRouter initialEntries={['/play']}>
              <Routes>
                <Route path="/play" element={<PlayPage />} />
                <Route path="/game/:id" element={<div data-testid="game-opened">game</div>} />
                <Route path="/bots/:botId" element={<div data-testid="bot-opened">bot</div>} />
              </Routes>
            </MemoryRouter>
          </AuthProvider>
        </ThemeProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

/** Let the session lookup and the page's queries settle. */
async function settle() {
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
}

const matchmakingCalls = () => calls.filter((call) => call.url.endsWith('/api/matchmaking'));
/** The time controls exist twice on this page; the queue's own copy is the one under test. */
const quick = () => within(screen.getByTestId('quick-match'));

describe('one-tap quick match', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    calls = [];
    queueResponses = [];
    cancelResponse = { status: 'cancelled' };
    vi.stubGlobal('fetch', stubFetch());
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('taps 5+0 straight into the queue and shows the timer', async () => {
    renderLobby();
    await settle();

    const fiveZero = quick().getByRole('button', { name: /^5\+0/ });
    fireEvent.click(fiveZero);
    await settle();

    const posted = calls.filter((call) => call.method === 'POST' && call.url.endsWith('/api/matchmaking'));
    expect(posted).toHaveLength(1);
    expect((posted[0].body as { timeControl: { baseMs: number } }).timeControl.baseMs).toBe(300_000);

    const searching = screen.getByTestId('quick-match-searching');
    expect(searching.textContent).toMatch(/Looking for an opponent \(5\+0\)/);

    // The elapsed clock is real, not decorative: three seconds in, it says 0:03.
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(screen.getByTestId('quick-match-searching').textContent).toMatch(/0:03/);

    // And the queue is being polled, which is what keeps the ticket alive.
    expect(matchmakingCalls().some((call) => call.method === 'GET')).toBe(true);
  });

  it('a double tap leaves exactly one queue entry', async () => {
    renderLobby();
    await settle();
    const fiveZero = quick().getByRole('button', { name: /^5\+0/ });
    fireEvent.click(fiveZero);
    fireEvent.click(fiveZero);
    await settle();
    const posted = calls.filter((call) => call.method === 'POST' && call.url.endsWith('/api/matchmaking'));
    expect(posted).toHaveLength(1);
  });

  it('offers a bot after twelve seconds and keeps searching', async () => {
    renderLobby();
    await settle();
    fireEvent.click(quick().getByRole('button', { name: /^5\+0/ }));
    await settle();

    await act(async () => { await vi.advanceTimersByTimeAsync(QUICK_MATCH_BOT_AFTER_MS - 1_000); });
    expect(screen.queryByTestId('quick-match-bot-offer')).toBeNull();
    const pollsBeforeOffer = calls.filter((call) => call.method === 'GET' && call.url.endsWith('/api/matchmaking')).length;

    await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
    const offer = screen.getByTestId('quick-match-bot-offer');
    expect(offer.textContent).toMatch(/No player available right now/);
    expect(offer.textContent).toMatch(/\[BOT\]/);
    expect(offer.textContent).toMatch(/5\+0/);
    // Nothing was started automatically, and the queue is still running.
    expect(calls.some((call) => call.method === 'POST' && call.url.endsWith('/api/bots/games'))).toBe(false);
    expect(screen.getByTestId('quick-match-searching')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    const pollsAfterOffer = calls.filter((call) => call.method === 'GET' && call.url.endsWith('/api/matchmaking')).length;
    expect(pollsAfterOffer).toBeGreaterThan(pollsBeforeOffer);
  });

  it('a human matched just as the bot is tapped produces one game, and it is the human one', async () => {
    renderLobby();
    await settle();
    fireEvent.click(quick().getByRole('button', { name: /^5\+0/ }));
    await settle();
    await act(async () => { await vi.advanceTimersByTimeAsync(QUICK_MATCH_BOT_AFTER_MS + 1_000); });

    // The cancel answers "too late, you are matched": the game opens and the bot
    // is never created.
    cancelResponse = { status: 'matched', gameId: 'human-game-9' };
    const offer = screen.getByTestId('quick-match-bot-offer');
    const playBot = offer.querySelector('button') as HTMLButtonElement;
    fireEvent.click(playBot);
    await settle();

    expect(screen.getByTestId('game-opened')).toBeTruthy();
    expect(calls.some((call) => call.method === 'POST' && call.url.endsWith('/api/bots/games'))).toBe(false);
    expect(calls.filter((call) => call.method === 'DELETE' && call.url.endsWith('/api/matchmaking'))).toHaveLength(1);
  });

  it('starts the bot only after a real cancellation, and labels it as a bot game', async () => {
    renderLobby();
    await settle();
    fireEvent.click(quick().getByRole('button', { name: /^3\+2/ }));
    await settle();
    await act(async () => { await vi.advanceTimersByTimeAsync(QUICK_MATCH_BOT_AFTER_MS + 1_000); });

    cancelResponse = { status: 'cancelled' };
    const offer = screen.getByTestId('quick-match-bot-offer');
    fireEvent.click(offer.querySelector('button') as HTMLButtonElement);
    await settle();

    const created = calls.filter((call) => call.method === 'POST' && call.url.endsWith('/api/bots/games'));
    expect(created).toHaveLength(1);
    const body = created[0].body as { source: string; timeControl: { baseMs: number } };
    expect(body.source).toBe('quick_fallback');
    expect(body.timeControl.baseMs).toBe(180_000);
    expect(screen.getByTestId('bot-opened')).toBeTruthy();
  });

  it('a signed-out visitor is offered sign-in or a bot, never a queue they cannot join', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input);
      const path = url.replace(/^https?:\/\/[^/]+/, '');
      calls.push({ method: (init?.method ?? 'GET').toUpperCase(), url, body: undefined });
      if (path === '/api/auth/session') return json({ user: null, csrfToken: '', mfaEnabled: false });
      if (path === '/api/status') return json(platformStatus);
      if (path.startsWith('/api/exhibitions/live')) return json({ serverNow: Date.now(), boards: [], pool: {}, inventory: {} });
      return json({ items: [], total: 0, count: 0 });
    }));
    renderLobby();
    await settle();

    fireEvent.click(quick().getByRole('button', { name: /^10\+0/ }));
    await settle();

    expect(calls.some((call) => call.method === 'POST' && call.url.endsWith('/api/matchmaking'))).toBe(false);
    const guest = screen.getByTestId('quick-match-guest');
    expect(guest.textContent).toMatch(/Sign in to play a real opponent/);
    expect(guest.textContent).toMatch(/Guest games are never rated/);
    expect(guest.querySelector('a[href="/auth?next=/play"]')).toBeTruthy();
    expect(guest.querySelector('a[href*="local=1"]')).toBeTruthy();
  });
});
