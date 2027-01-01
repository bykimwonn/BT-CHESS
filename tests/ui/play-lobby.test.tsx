import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PlayPage } from '../../web/src/pages/PlayPage';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';

/**
 * The lobby used to carry two marketing cards that repeated the stake maths with
 * frozen numbers ($5 → $10 → $9.50) right next to a live quote. It now has three
 * things: the shared create card, the live feed, and a compact quick-match panel
 * whose chip row stays short.
 */

const BLITZ = { category: 'blitz', baseMs: 180_000, incrementMs: 2_000 };

const challenge = {
  id: '55555555-5555-4555-8555-555555555555', kind: 'open',
  creator: { id: 'u2', username: 'sibongile', rating: 1610 }, opponent: null,
  timeControl: BLITZ, stakeCents: 0, terms: null, ratingMin: 1310, ratingMax: 1910,
  status: 'open', rated: true, creatorColor: 'random',
  expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(), createdAt: new Date().toISOString(),
  inviteUrl: null, gameId: null, requiresAcceptance: false,
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function renderLobby(status: Record<string, unknown> = {
  mode: 'real', realMoneyEnabled: true, competitionsEnabled: true, freeChessEnabled: true,
  ledgerBaseCurrency: 'USD', freePlayGlobal: true,
}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <AuthProvider>
          <MemoryRouter initialEntries={['/play']}>
            <PlayPage />
          </MemoryRouter>
        </AuthProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('play lobby', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/auth/session')) {
        return json({ user: { id: 'u1', username: 'tariro', rating: 1580, role: 'player' }, csrfToken: 'csrf', mfaEnabled: false });
      }
      if (url.includes('/api/status')) {
        return json({
          mode: 'real', realMoneyEnabled: true, competitionsEnabled: true, freeChessEnabled: true,
          ledgerBaseCurrency: 'USD', freePlayGlobal: true,
        });
      }
      if (url.includes('/api/wallet')) {
        return json({ availableCents: 2500, reservedCents: 0, totalCents: 2500, currency: 'USD', pendingDepositsCents: 0, pendingWithdrawalsCents: 0, source: 'ledger' });
      }
      if (url.includes('/api/challenges')) return json({ items: [challenge], total: 1 });
      return json({ items: [], unread: 0 });
    }));
  });
  afterEach(() => { vi.unstubAllGlobals(); window.localStorage.clear(); });

  it('drops the duplicate marketing cards and their hardcoded payouts', async () => {
    const { container } = renderLobby();
    await waitFor(() => expect(screen.getByTestId('open-challenges')).toBeTruthy());
    const text = container.textContent ?? '';
    expect(text).not.toMatch(/Play for Stakes/i);
    expect(text).not.toMatch(/Play Free/i);
    expect(text).not.toMatch(/\$9\.50/);
    expect(text).not.toMatch(/Open the pot calculator/i);
    expect(text).not.toMatch(/Preview only/);
    expect(screen.queryByTestId('mode-choice-cards')).toBeNull();
  });

  it('keeps exactly three jobs on the page: create, accept, quick match', async () => {
    const { container } = renderLobby();
    await waitFor(() => expect(screen.getByTestId('open-challenges')).toBeTruthy());
    expect(container.querySelectorAll('[data-testid="create-game"]').length).toBe(1);
    expect(container.querySelectorAll('[data-testid="open-challenges"]').length).toBe(1);
    expect(container.querySelectorAll('[data-testid="quick-match"]').length).toBe(1);
    expect(screen.getByTestId('quick-match')).toBeTruthy();
  });

  it('opens on Free with a 2×2 grid of time controls and keeps the stakes behind Money', async () => {
    renderLobby();
    const panel = await screen.findByTestId('quick-match');
    // Free is the default: four time controls, two by two, and no money on screen.
    expect(within(panel).getByRole('button', { name: 'Free' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(panel).getByRole('button', { name: /^Money/ })).toBeTruthy();
    const controls = within(panel).getAllByRole('button').filter((button) => /^\d+\+\d+/.test(button.textContent ?? ''));
    expect(controls.map((button) => button.textContent)).toEqual([
      '1+0bullet', '3+2blitz', '5+0blitz', '10+0rapid',
    ]);
    expect(panel.querySelectorAll('.qm-grid .qm-tile').length).toBe(4);
    expect(within(panel).queryByRole('button', { name: '$5' })).toBeNull();
    expect(panel.textContent).toMatch(/Tap any time to play now/);
  });

  it('Money reveals the four chips and a validated custom amount', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/auth/session')) {
        return json({ user: { id: 'u1', username: 'tariro', rating: 1580, role: 'player' }, csrfToken: 'csrf', mfaEnabled: false });
      }
      if (url.includes('/api/status')) {
        return json({ mode: 'test', realMoneyEnabled: true, competitionsEnabled: true, freeChessEnabled: true, ledgerBaseCurrency: 'USD', freePlayGlobal: true });
      }
      if (url.includes('/api/competitions/quote')) {
        return json({
          label: 'Staked 5+0', feeBps: 500, allowed: false, blockers: ['Sign in before staking'],
          disclosures: ['18+ only.', 'Two-player games of skill.'],
          terms: { stakeCents: 500, potCents: 1000, feeCents: 50, payoutCents: 950, termsHash: 'hash-1' },
          termsHash: 'hash-1',
        });
      }
      if (url.includes('/api/wallet')) {
        return json({ availableCents: 2500, reservedCents: 0, totalCents: 2500, currency: 'USD', pendingDepositsCents: 0, pendingWithdrawalsCents: 0, source: 'ledger' });
      }
      if (url.includes('/api/challenges')) return json({ items: [challenge], total: 1 });
      return json({ items: [], unread: 0 });
    }));
    renderLobby();
    const panel = await screen.findByTestId('quick-match');
    fireEvent.click(within(panel).getByRole('button', { name: /^Money/ }));
    await waitFor(() => expect(within(panel).getByRole('button', { name: '$5' })).toBeTruthy());
    for (const chip of ['$1', '$2', '$5', '$10']) {
      expect(within(panel).getByRole('button', { name: chip })).toBeTruthy();
    }
    const custom = within(panel).getByLabelText('Custom stake in dollars') as HTMLInputElement;
    // 75c is not on the server's list, so typing it changes nothing and says why.
    fireEvent.change(custom, { target: { value: '0.75' } });
    expect(within(panel).getByTestId('quick-match-stake-error')).toBeTruthy();
    // $2.50 is legal: it is in ALLOWED_STAKES_CENTS.
    fireEvent.change(custom, { target: { value: '2.5' } });
    expect(within(panel).queryByTestId('quick-match-stake-error')).toBeNull();
    expect(panel.textContent).toMatch(/\$2\.50/);
  });

  it('does not claim paid competitions are disabled when the server enables them', async () => {
    const { container } = renderLobby();
    await waitFor(() => expect(screen.getByTestId('play-mode')).toBeTruthy());
    expect(container.textContent).not.toMatch(/Paid competitions are disabled/i);
    expect(screen.getByTestId('play-mode').textContent).toMatch(/Authorised real-money mode/i);
  });

  it('uses the free-mode wording from the server when money is off', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/auth/session')) return json({ user: null, csrfToken: '', mfaEnabled: false });
      if (url.includes('/api/status')) {
        return json({ mode: 'free', realMoneyEnabled: false, competitionsEnabled: false, freeChessEnabled: true, ledgerBaseCurrency: 'USD', freePlayGlobal: true });
      }
      if (url.includes('/api/challenges')) return json({ items: [challenge], total: 1 });
      return json({ items: [], unread: 0 });
    }));
    const { container } = renderLobby();
    await waitFor(() => expect(screen.getByTestId('play-mode')).toBeTruthy());
    expect(screen.getByTestId('play-mode').textContent).toMatch(/Free chess only/i);
    // Signed out: the feed offers sign-in instead of a dead accept button.
    await waitFor(() => expect(screen.getAllByTestId('challenge-row').length).toBe(1));
    expect(screen.getByRole('link', { name: /Sign in to accept/i })).toBeTruthy();
    expect(container.textContent).not.toMatch(/\$9\.50/);
  });
});
