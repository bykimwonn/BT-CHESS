import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CompetitionsPage } from '../../web/src/pages/CompetitionsPage';
import { AboutPage } from '../../web/src/pages/AboutPage';
import { AuthProvider } from '../../web/src/app/AuthProvider';

/**
 * The competition page explains money in a player's terms. The activation
 * checklist is an operator's to-do list, so a player never sees it — and the
 * disabled state is still stated plainly, not buried.
 */

function json(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

function mock(role: 'player' | 'admin') {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/auth/session') {
      return json({ user: { id: 'u1', username: 'tariro', displayName: 'Tariro', role, rating: 1500 }, csrfToken: 'csrf', mfaEnabled: false });
    }
    if (url.includes('/api/status')) {
      return json({ mode: 'free', realMoneyEnabled: false, competitionsEnabled: false, freeChessEnabled: true, feeBps: 500, kycEnabled: false, realMoneyBlockers: ['Authorisation pending.'], legalNotice: 'Free chess is available.' });
    }
    if (url.includes('/api/challenges')) return json({ items: [], total: 0 });
    if (url.includes('/api/wallet')) return json({ availableCents: 0, reservedCents: 0, totalCents: 0, currency: 'USD' });
    return json({ items: [], unread: 0 });
  }));
}

function renderPage(node: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <AuthProvider><MemoryRouter>{node}</MemoryRouter></AuthProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('competition copy', () => {
  it('tells a player cash matches are disabled without showing the operator checklist', async () => {
    mock('player');
    const { container } = renderPage(<CompetitionsPage />);
    await waitFor(() => expect(screen.getByText(/Real money is disabled/)).toBeTruthy());
    const text = container.textContent ?? '';
    expect(text).not.toMatch(/Legal authorisation for the exact competition format/);
    expect(text).not.toMatch(/payment provider for competition entries/);
    expect(text).not.toMatch(/compliance officer/);
    // No internal plumbing words either.
    for (const jargon of [/ledger/i, /HMAC/i, /manifest/i, /webhook/i, /sandbox/i]) expect(text).not.toMatch(jargon);
  });

  it('still gives an operator the checklist, because they are the ones who act on it', async () => {
    mock('admin');
    const { container } = renderPage(<CompetitionsPage />);
    await waitFor(() => expect(screen.getByText(/Real money is disabled/)).toBeTruthy());
    expect(container.textContent ?? '').toMatch(/operator licence/i);
  });

  it('keeps the about page free of the same plumbing words', () => {
    const { container } = render(<MemoryRouter><AboutPage /></MemoryRouter>);
    const text = container.textContent ?? '';
    for (const jargon of [/ledger/i, /HMAC/i, /manifest/i, /webhook/i, /sandbox/i, /SQL/i]) expect(text).not.toMatch(jargon);
  });
});
