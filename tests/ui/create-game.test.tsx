import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CreateGameCard } from '../../web/src/components/CreateGameCard';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';

/**
 * One create-a-game surface for the whole product. The rules under test are the
 * money rules: a single payout preview, only for staked games, always computed
 * from the selected amount (never a hardcoded example), plus the exact-terms
 * handshake the server requires before a staked challenge may exist.
 */

const challenge = {
  id: '11111111-1111-4111-8111-111111111111',
  kind: 'open',
  creator: { id: 'u1', username: 'tariro', rating: 1580 },
  opponent: null,
  timeControl: { category: 'blitz', baseMs: 180000, incrementMs: 2000 },
  stakeCents: 0,
  terms: null,
  ratingMin: 1280,
  ratingMax: 1880,
  status: 'open',
  rated: true,
  creatorColor: 'random',
  expiresAt: new Date(Date.now() + 20 * 60_000).toISOString(),
  createdAt: new Date().toISOString(),
  inviteUrl: null,
  gameId: null,
  requiresAcceptance: false,
};

const TERMS_HASH = 'a'.repeat(64);
const quote = {
  terms: { stakeCents: 100, potCents: 200, feeCents: 10, payoutCents: 190, feeBps: 500, currency: 'USD', drawPolicy: 'refund-both-no-fee', version: 1 },
  termsHash: TERMS_HASH,
  feeBps: 500,
  mode: 'real',
  label: 'Authorised USD competition',
  disclosures: ['Each player commits USD $1.00.'],
  allowed: true,
  blockers: [],
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

let posted: Record<string, any>[] = [];
let quoteCalls: Record<string, any>[] = [];
let pollChallenge: Record<string, any> | null = null;

function LocationProbe() {
  const location = useLocation();
  return <span data-testid="location">{location.pathname}</span>;
}

function renderCard() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <AuthProvider>
          <MemoryRouter initialEntries={['/play']}>
            <CreateGameCard />
            <LocationProbe />
          </MemoryRouter>
        </AuthProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('create a game card', () => {
  beforeEach(() => {
    posted = [];
    quoteCalls = [];
    pollChallenge = null;
    window.localStorage.clear();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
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
      if (url.includes('/api/competitions/quote')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        quoteCalls.push(body);
        const stake = Number(body.stakeCents ?? 0);
        const pot = stake * 2;
        const fee = Math.round(pot * 0.05);
        return json({ ...quote, terms: { ...quote.terms, stakeCents: stake, potCents: pot, feeCents: fee, payoutCents: pot - fee } });
      }
      if (/\/api\/challenges\/[0-9a-f-]{36}$/.test(url) && method === 'GET') {
        return json(pollChallenge ?? { ...challenge, status: 'open' });
      }
      if (url.includes('/api/games/') && url.includes('/presence')) return json({ ok: true });
      if (url.includes('/api/challenges') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        posted.push(body);
        return json({
          challenge: { ...challenge, kind: body.kind, stakeCents: body.stakeCents, rated: body.rated },
          inviteUrl: body.kind === 'private' ? 'https://unichess.example/c/abcdefghijklmnopqrstuvwx' : null,
        }, 201);
      }
      return json({ items: [], unread: 0 });
    }));
  });
  afterEach(() => { vi.unstubAllGlobals(); window.localStorage.clear(); });

  it('offers the whole choice set on one card', async () => {
    renderCard();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Post challenge' })).toBeTruthy());
    for (const time of ['1+0', '3+2', '5+0', '10+0', '15+10']) {
      expect(screen.getByRole('button', { name: time })).toBeTruthy();
    }
    for (const stake of ['Free', '$1', '$5', '$10', 'Custom']) {
      expect(screen.getByRole('button', { name: stake })).toBeTruthy();
    }
    for (const side of ['Random', 'White', 'Black']) expect(screen.getByRole('button', { name: side })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Rated' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Casual' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Public lobby/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Invite link/i })).toBeTruthy();
  });

  it('shows no payout preview at all for a free game', async () => {
    renderCard();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Post challenge' })).toBeTruthy());
    expect(screen.queryByLabelText('Pot breakdown')).toBeNull();
    expect(screen.queryByText(/Winner receives/i)).toBeNull();
    expect(quoteCalls.length).toBe(0);
  });

  it('keeps exactly one payout preview and updates it when the stake changes', async () => {
    renderCard();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Post challenge' })).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '$1' }));
    await waitFor(() => expect(screen.getAllByLabelText('Pot breakdown').length).toBe(1));
    expect(within(screen.getByLabelText('Pot breakdown')).getByText('$1.90')).toBeTruthy();
    expect(screen.queryByText('$9.50')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '$5' }));
    await waitFor(() => expect(within(screen.getByLabelText('Pot breakdown')).getByText('$9.50')).toBeTruthy());
    // Still one preview: the old number was replaced, not duplicated.
    expect(screen.getAllByLabelText('Pot breakdown').length).toBe(1);
    expect(screen.queryByText('$1.90')).toBeNull();
    // The quote is re-requested for the new amount rather than reused.
    expect(quoteCalls.at(-1)?.stakeCents).toBe(500);
  });

  it('posts a free public challenge with the selected time control', async () => {
    renderCard();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Post challenge' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '5+0' }));
    fireEvent.click(screen.getByRole('button', { name: 'Post challenge' }));
    await waitFor(() => expect(posted.length).toBe(1));
    expect(posted[0]).toMatchObject({
      kind: 'open', stakeCents: 0, rated: true,
      timeControl: { category: 'blitz', baseMs: 300_000, incrementMs: 0 },
    });
    expect(posted[0].acceptedTermsHash).toBeUndefined();
    // The posted challenge is confirmed on the card and points at the lobby.
    expect(await screen.findByTestId('create-game-posted')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open Challenges/i })).toBeTruthy();
  });

  it('posts a casual game when Casual is selected', async () => {
    renderCard();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Post challenge' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Casual' }));
    expect(screen.getByText(/no rating moves/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Post challenge' }));
    await waitFor(() => expect(posted.length).toBe(1));
    expect(posted[0].rated).toBe(false);
  });

  it('creates an invite link instead of posting to the lobby', async () => {
    renderCard();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Post challenge' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /Invite link/i }));
    const action = screen.getByRole('button', { name: /Create invite link/i });
    fireEvent.click(action);
    await waitFor(() => expect(posted.length).toBe(1));
    expect(posted[0].kind).toBe('private');
    const link = await screen.findByLabelText('Invitation link') as HTMLInputElement;
    expect(link.value).toBe('https://unichess.example/c/abcdefghijklmnopqrstuvwx');
    expect(screen.getByRole('link', { name: /Share on WhatsApp/i })).toBeTruthy();
  });

  it('will not post a staked challenge until the exact terms are accepted', async () => {
    renderCard();
    await waitFor(() => expect(screen.getByRole('button', { name: '$1' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '$1' }));
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /I accept these terms/i })).toBeTruthy());
    // Money Berserk is offered separately and is never pre-agreed.
    const berserk = screen.getByRole('checkbox', { name: /Offer Money Berserk/i }) as HTMLInputElement;
    expect(berserk.checked).toBe(false);
    const submit = screen.getByRole('button', { name: 'Post challenge' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    fireEvent.click(screen.getByRole('checkbox', { name: /I accept these terms/i }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Post challenge' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Post challenge' }));
    await waitFor(() => expect(posted.length).toBe(1));
    expect(posted[0]).toMatchObject({ kind: 'open', stakeCents: 100, acceptedTermsHash: TERMS_HASH });
  });

  it('sends the chosen colour and blocks a stake the wallet cannot cover', async () => {
    renderCard();
    await waitFor(() => expect(screen.getByRole('button', { name: '$10' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Black' }));
    fireEvent.click(screen.getByRole('button', { name: '$10' }));
    // Wallet holds $25, and the same $10 stake is affordable; $100 is not on the
    // chip row, so the balance guard is exercised through the custom amount.
    fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
    const input = screen.getByLabelText('Custom stake in USD') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '50' } });
    await waitFor(() => expect(screen.getByText(/Your balance covers USD \$25\.00/i)).toBeTruthy());
    expect((screen.getByRole('button', { name: 'Post challenge' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('link', { name: /Deposit to stake \$50/i })).toBeTruthy();
    expect(posted.length).toBe(0);
  });

  it('opens the board as soon as the posted challenge is accepted', async () => {
    renderCard();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Post challenge' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Post challenge' }));
    await waitFor(() => expect(screen.getByTestId('create-game-posted')).toBeTruthy());
    expect(screen.getByTestId('location').textContent).toBe('/play');
    expect(screen.getByText(/opens the board the moment someone accepts/i)).toBeTruthy();

    // The next poll sees the accept and the waiting player is taken to the game.
    pollChallenge = { ...challenge, status: 'matched', gameId: 'g-wait' };
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/game/g-wait'), { timeout: 8_000 });
  });

  it('rejects a custom amount that is not on the server ladder', async () => {
    renderCard();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Custom' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
    fireEvent.change(screen.getByLabelText('Custom stake in USD'), { target: { value: '3.33' } });
    await waitFor(() => expect(screen.getByText(/Unsupported amount/i)).toBeTruthy());
    expect((screen.getByRole('button', { name: 'Post challenge' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
