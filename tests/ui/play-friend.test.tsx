import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PlayAFriend } from '../../web/src/components/PlayAFriend';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';

/**
 * One-tap invites: creating a link must not require a modal, and the link has to
 * arrive ready to send (short URL, WhatsApp prefilled, QR on demand).
 */

const challenge = {
  id: '11111111-1111-4111-8111-111111111111',
  kind: 'private',
  creator: { id: 'u1', username: 'tariro', rating: 1580 },
  timeControl: { category: 'blitz', baseMs: 180000, incrementMs: 2000 },
  stakeCents: 0,
  ratingMin: 1280,
  ratingMax: 1880,
  creatorColor: 'white',
  expiresAt: new Date(Date.now() + 20 * 60_000).toISOString(),
  createdAt: new Date().toISOString(),
  status: 'open',
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

async function renderCard() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <AuthProvider>
          <MemoryRouter initialEntries={['/play']}>
            <PlayAFriend />
          </MemoryRouter>
        </AuthProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  // The session fetch resolves after mount; creating an invite before the user
  // lands would (correctly) send the visitor to sign in instead.
  await waitFor(() => expect(view.container.querySelector('[data-signed-in="true"]')).not.toBeNull());
  return view;
}

describe('play a friend card', () => {
  let created = 0;
  let lastBody: Record<string, any> = {};
  beforeEach(() => {
    created = 0;
    lastBody = {};
    window.localStorage.clear();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/auth/session')) {
        return json({ user: { id: 'u1', username: 'tariro', rating: 1580, role: 'player' }, csrfToken: 'csrf', mfaEnabled: false });
      }
      if (url.includes('/api/challenges') && (init?.method ?? 'GET') === 'POST') {
        created += 1;
        lastBody = JSON.parse(String(init?.body ?? '{}'));
        return json({ challenge, inviteUrl: 'https://rookstone.example/c/abcdefghijklmnopqrstuvwx' }, 201);
      }
      return json({ items: [], unread: 0 });
    }));
  });
  afterEach(() => { vi.unstubAllGlobals(); window.localStorage.clear(); });

  it('offers four time controls and three colour choices up front', async () => {
    await renderCard();
    for (const label of ['1+0', '3+2', '5+0', '10+0']) {
      expect(screen.getByRole('button', { name: label })).toBeTruthy();
    }
    for (const colour of ['Random', 'White', 'Black']) {
      expect(screen.getByRole('button', { name: colour })).toBeTruthy();
    }
  });

  it('creates a short link that is ready to send', async () => {
    await renderCard();
    fireEvent.click(screen.getByRole('button', { name: 'White' }));
    fireEvent.click(screen.getByRole('button', { name: /Create invite link/i }));

    await waitFor(() => expect(created).toBe(1));
    // The colour preference and the free stake must survive the round trip.
    expect(lastBody.creatorColor).toBe('white');
    expect(lastBody.stakeCents).toBe(0);
    expect(lastBody.kind).toBe('private');
    const link = await screen.findByLabelText('Invitation link') as HTMLInputElement;
    expect(link.value).toBe('https://rookstone.example/c/abcdefghijklmnopqrstuvwx');
    expect(link.value).not.toMatch(/\/challenge\//);

    const whatsapp = screen.getByRole('link', { name: /Share on WhatsApp/i }) as HTMLAnchorElement;
    expect(whatsapp.href.startsWith('https://wa.me/?text=')).toBe(true);
    expect(decodeURIComponent(whatsapp.href)).toContain(link.value);

    // The countdown comes from the server's expiry, not a client guess.
    expect(screen.getByText(/Expires in/i)).toBeTruthy();
    expect(screen.getByText(/white for you/i)).toBeTruthy();
  });

  it('cancels an unused invite so the link dies', async () => {
    const fetchMock = vi.mocked(fetch);
    await renderCard();
    fireEvent.click(screen.getByRole('button', { name: /Create invite link/i }));
    await screen.findByLabelText('Invitation link');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) =>
      String(url).includes('/api/challenges/11111111') && init?.method === 'DELETE')).toBe(true));
    await waitFor(() => expect(screen.queryByLabelText('Invitation link')).toBeNull());
  });
});
