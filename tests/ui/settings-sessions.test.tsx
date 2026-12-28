import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SettingsPage } from '../../web/src/pages/SettingsPage';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';
import { ThemeProvider } from '../../web/src/app/ThemeProvider';

/**
 * Server security: the session list used to be 60 characters of raw user agent,
 * which tells a person nothing and makes "which one do I revoke?" a guess. It
 * now reads "Android · Chrome", marks the session making the request, and keeps
 * that session from being revoked out from under the user.
 */

const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const WINDOWS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const user = {
  id: 'user-1', username: 'Sibongile', displayName: 'Sibongile', role: 'player', status: 'active',
  emailVerified: true, ageVerified: false, country: 'ZW', countryShared: true,
  timezone: 'Africa/Harare', timezoneShared: false, accountCurrency: 'USD',
  createdAt: '2026-01-01T00:00:00.000Z', rating: 1500,
};

const sessions = [
  { id: 's-current', user_agent: WINDOWS_UA, created_at: '2026-12-27T08:00:00.000Z', last_seen_at: '2026-12-27T09:00:00.000Z', current: true },
  { id: 's-android', user_agent: ANDROID_UA, created_at: '2026-12-26T08:00:00.000Z', last_seen_at: '2026-12-26T09:00:00.000Z', current: false },
  { id: 's-iphone', user_agent: IPHONE_UA, created_at: '2026-12-25T08:00:00.000Z', last_seen_at: null, current: false },
];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('active sessions security panel', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/session') return json({ user, csrfToken: 'csrf', mfaEnabled: false });
      if (url === '/api/status') return json({ mode: 'free', realMoneyEnabled: false, competitionsEnabled: false, kycEnabled: false, kycProvider: 'disabled', realMoneyBlockers: [] });
      if (url === '/api/me') return json({ display_name: 'Sibongile', bio: '', avatar_url: null, birth_year: null });
      if (url === '/api/me/international') {
        return json({
          countryOfResidence: 'ZW', countryShared: true, timezone: 'Africa/Harare', timezoneShared: false, accountCurrency: 'USD', policy: {},
          freePlay: { allowed: true, reason: 'Free chess is available.' },
          moneyMatches: { allowed: false, blockers: [], permittedTypes: [], allowedProviders: [] },
          verification: { emailVerified: true, ageVerified: false, identityVerified: false, jurisdictionVerified: false, locationVerified: false, providerConfigured: false, pending: false, ageAttested: false, ageAttestedAt: null },
          platform: { mode: 'free', realMoneyEnabled: false, competitionsEnabled: false },
        });
      }
      if (url === '/api/payments/manual-mobile-money/config') return json({ enabled: false, mode: 'free' });
      if (url === '/api/me/mobile-money') return json({ legal_name: '', mobile_money_number: '', mobile_money_provider: 'ecocash' });
      if (url === '/api/auth/sessions') return json({ items: sessions });
      return json({ items: [] });
    }));
  });
  afterEach(() => { vi.unstubAllGlobals(); window.localStorage.clear(); });

  it('names each device in words a person recognises', async () => {
    render(
      <MemoryRouter initialEntries={['/settings#security']}>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <ToastProvider><ThemeProvider><AuthProvider><SettingsPage /></AuthProvider></ThemeProvider></ToastProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText('Windows · Chrome')).toBeTruthy());
    expect(screen.getByText('Android · Chrome')).toBeTruthy();
    expect(screen.getByText('iPhone · Safari')).toBeTruthy();
    // The raw agent never reaches the screen.
    expect(document.body.textContent).not.toMatch(/Mozilla\/5\.0/);
    expect(document.body.textContent).not.toMatch(/AppleWebKit/);
  });

  it('marks exactly the calling session and cannot revoke it', async () => {
    render(
      <MemoryRouter initialEntries={['/settings#sessions']}>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <ToastProvider><ThemeProvider><AuthProvider><SettingsPage /></AuthProvider></ThemeProvider></ToastProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getAllByTestId('current-session').length).toBe(1));
    const pill = screen.getByTestId('current-session');
    expect(pill.textContent).toBe('This device');

    const row = pill.closest('.session-row') as HTMLElement;
    const currentButton = within(row).getByRole('button');
    expect(currentButton.textContent).toBe('Current');
    expect((currentButton as HTMLButtonElement).disabled).toBe(true);

    const otherButtons = screen.getAllByRole('button', { name: 'Revoke' });
    expect(otherButtons.length).toBe(2);
    expect(otherButtons.every((button) => !(button as HTMLButtonElement).disabled)).toBe(true);
  });
});
