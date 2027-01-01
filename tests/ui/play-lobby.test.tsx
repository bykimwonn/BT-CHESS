import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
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

  it('one tap on 5+0 starts free matchmaking and shows the elapsed search state', async()=>{
    const fetchMock=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
      const url=String(input);
      if(url.includes('/api/auth/session'))return json({user:{id:'u1',username:'tariro',rating:1580,role:'player'},csrfToken:'csrf',mfaEnabled:false});
      if(url.includes('/api/status'))return json({mode:'free',realMoneyEnabled:false,competitionsEnabled:false,freeChessEnabled:true});
      if(url.includes('/api/matchmaking')&&init?.method==='POST')return json({status:'queued',ticketId:'ticket-1'},202);
      if(url.includes('/api/matchmaking'))return json({status:'queued',ticketId:'ticket-1'});
      if(url.includes('/api/challenges'))return json({items:[],total:0});
      return json({items:[],unread:0});
    });
    vi.stubGlobal('fetch',fetchMock);
    renderLobby();
    const panel=within(await screen.findByTestId('quick-match'));const button=panel.getByRole('button',{name:'5+0'});button.click();
    await waitFor(()=>expect(fetchMock.mock.calls.some(([url,init])=>String(url).includes('/api/matchmaking')&&init?.method==='POST')).toBe(true));
    const call=fetchMock.mock.calls.find(([url,init])=>String(url).includes('/api/matchmaking')&&init?.method==='POST');
    expect(JSON.parse(String(call?.[1]?.body)).timeControl.baseMs).toBe(300000);
    expect(await screen.findByText(/Searching for a player \(5\+0\)/)).toBeTruthy();
  });

  it('limits quick match to a compact chip row', async () => {
    renderLobby();
    const panel = await screen.findByTestId('quick-match');
    const chips = within(panel).getAllByRole('button').filter((button) => /^(Free|\$[\d.]+)$/.test(button.textContent ?? ''));
    expect(chips.length).toBeLessThanOrEqual(5);
    expect(within(panel).getByRole('button', { name: 'Free' })).toBeTruthy();
    expect(within(panel).getByRole('button', { name: '$5' })).toBeTruthy();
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
