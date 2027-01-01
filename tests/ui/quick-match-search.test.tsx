import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PlayerSearch } from '../../web/src/features/match/PlayerSearch';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ThemeProvider } from '../../web/src/app/ThemeProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';

/**
 * The player search box, as typed into.
 *
 * Two rules are the point of this file: a reply that answers an older query can
 * never overwrite a newer one, and what a player sees about another is presence
 * *words* — never a timestamp, never a wallet.
 */

const session = {
  user: {
    id: '11111111-1111-4111-8111-111111111111',
    username: 'Searcher',
    displayName: 'Searcher',
    role: 'player',
    status: 'active',
    emailVerified: true,
    ageVerified: true,
    mfaEnabled: false,
    mustChangePassword: false,
    needsUsername: false,
  },
  csrfToken: 'csrf',
  mfaEnabled: false,
};

interface SearchAnswer { query: string; items: unknown[] }
/** Answers are held until the test releases them, so arrival order is ours. */
let pending: Array<{ query: string; release: (answer: SearchAnswer) => void }> = [];
let searched: string[] = [];

function json(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function stubFetch(signedIn = true) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : String(input);
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    if (path === '/api/auth/session') return json(signedIn ? session : { user: null, csrfToken: '', mfaEnabled: false });
    if (path.startsWith('/api/users/search')) {
      const query = new URL(url, 'http://x').searchParams.get('q') ?? '';
      searched.push(query);
      return new Promise<Response>((resolve) => {
        pending.push({ query, release: (answer) => resolve(json(answer)) });
      });
    }
    return json({ items: [], total: 0, count: 0 });
  });
}

function renderSearch() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ThemeProvider>
          <AuthProvider>
            <MemoryRouter>
              <PlayerSearch />
            </MemoryRouter>
          </AuthProvider>
        </ThemeProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

const type = (value: string) => {
  fireEvent.change(screen.getByLabelText(/Find a player by username/i), { target: { value } });
};

const player = (username: string, presence: 'online' | 'recent' | 'hidden' = 'online') => ({
  username, displayName: username.toUpperCase(), rating: 1500, presence,
});

describe('player search', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    pending = [];
    searched = [];
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('waits for two characters, then debounces to one request', async () => {
    vi.stubGlobal('fetch', stubFetch());
    renderSearch();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    type('r');
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(searched).toEqual([]);
    expect(screen.getByText(/Type one more character/i)).toBeTruthy();

    type('ru');
    type('rud');
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(searched).toEqual(['rud']);
  });

  it('drops a slow reply for an older query instead of replacing newer results', async () => {
    vi.stubGlobal('fetch', stubFetch());
    renderSearch();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    type('an');
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(pending.map((entry) => entry.query)).toEqual(['an']);

    type('anna');
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(pending.map((entry) => entry.query)).toEqual(['an', 'anna']);

    // The newer answer lands first...
    await act(async () => {
      pending[1].release({ query: 'anna', items: [player('annax')] });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText('@annax · 1500')).toBeTruthy();

    // ...and the stale one arrives afterwards and is ignored.
    await act(async () => {
      pending[0].release({ query: 'an', items: [player('annotated')] });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.queryByText(/annotated/)).toBeNull();
    expect(screen.getByText('@annax · 1500')).toBeTruthy();
  });

  it('also drops a reply that answers different text than the newest query', async () => {
    vi.stubGlobal('fetch', stubFetch());
    renderSearch();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    type('ru');
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    // A server that answers a trimmed/altered query must not paint the list.
    await act(async () => {
      pending[0].release({ query: 'someone-else', items: [player('wrong-person')] });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.queryByText(/wrong-person/)).toBeNull();
    expect(screen.getByText(/No players match that name/i)).toBeTruthy();
  });

  it('shows presence words, four fields, and an invite with no stake', async () => {
    vi.stubGlobal('fetch', stubFetch());
    const { container } = renderSearch();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    type('rud');
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    await act(async () => {
      pending[0].release({
        query: 'rud', items: [player('rudo', 'online'), player('rudo2', 'recent'), player('rudo3', 'hidden')],
      });
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.getByText('Online')).toBeTruthy();
    expect(screen.getByText('Recently active')).toBeTruthy();
    expect(screen.getByText('Hidden')).toBeTruthy();
    // No clock times anywhere: "recently active" is a word, not a timestamp.
    expect(container.textContent).not.toMatch(/\d{1,2}:\d{2}/);
    expect(container.textContent).not.toMatch(/email|phone|wallet|balance/i);

    fireEvent.click(screen.getByRole('button', { name: 'Challenge rudo' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const form = screen.getByRole('group', { name: 'Invite rudo' });
    expect(form.querySelectorAll('input[type="number"]').length).toBe(0);
    expect(form.textContent).not.toMatch(/\$|stake/i);
    expect(form.querySelectorAll('input[type="checkbox"]').length).toBe(1);
  });

  it('shows no search box to a signed-out visitor', async () => {
    vi.stubGlobal('fetch', stubFetch(false));
    const { container } = renderSearch();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(container.querySelector('input[type="search"]')).toBeNull();
  });
});
