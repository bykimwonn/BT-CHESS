import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation } from 'react-router-dom';
import type { EligibilityView, PlatformStatus, PublicUser } from '@shared/contracts';
import { SettingsPage } from '../../web/src/pages/SettingsPage';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';
import { ThemeProvider } from '../../web/src/app/ThemeProvider';
import { WallpaperProvider } from '../../web/src/app/WallpaperProvider';

const baseUser: PublicUser = {
  id: 'user-1', username: 'Sibongile', displayName: 'Sibongile', role: 'player', status: 'active',
  emailVerified: true, ageVerified: false, country: 'ZW', countryShared: true,
  timezone: 'Africa/Harare', timezoneShared: false, accountCurrency: 'USD',
  createdAt: '2026-01-01T00:00:00.000Z', rating: 1500,
};

function eligibility(): EligibilityView {
  return {
    countryOfResidence: 'ZW', countryShared: true, timezone: 'Africa/Harare', timezoneShared: false, accountCurrency: 'USD',
    policy: {} as EligibilityView['policy'],
    freePlay: { allowed: true, reason: 'Free chess is available.' },
    moneyMatches: { allowed: false, blockers: ['Paid competitions are disabled.'], permittedTypes: [], allowedProviders: [] },
    verification: {
      emailVerified: true, ageVerified: false, identityVerified: false, jurisdictionVerified: false, locationVerified: false,
      providerConfigured: false, pending: false, ageAttested: false, ageAttestedAt: null,
    },
    platform: { mode: 'free', realMoneyEnabled: false, competitionsEnabled: false },
  } as EligibilityView;
}

function status(kycEnabled = false): Partial<PlatformStatus> {
  return { mode: 'free', realMoneyEnabled: false, kycEnabled, kycProvider: kycEnabled ? 'didit' : 'disabled', realMoneyBlockers: [] };
}

function json(body: unknown, code = 200): Response {
  return new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json' } });
}

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function LocationSpy() {
  const location = useLocation();
  return <span data-testid="location">{location.pathname}{location.hash}</span>;
}

function renderSettings(options: { entry?: string; user?: PublicUser; railEnabled?: boolean; kycEnabled?: boolean } = {}) {
  const user = options.user ?? baseUser;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/auth/session') return json({ user, csrfToken: 'csrf', mfaEnabled: false });
    if (url === '/api/status') return json(status(options.kycEnabled));
    if (url === '/api/me') return json({ display_name: user.displayName, bio: '', avatar_url: null, birth_year: null });
    if (url === '/api/me/international') return json(eligibility());
    if (url === '/api/payments/manual-mobile-money/config') return json({ enabled: options.railEnabled ?? false, mode: 'free' });
    if (url === '/api/me/mobile-money') return json({ legal_name: '', mobile_money_number: '', mobile_money_provider: 'ecocash' });
    throw new Error(`Unexpected request: ${url}`);
  }));
  render(
    <MemoryRouter initialEntries={[options.entry ?? '/settings']}>
      <QueryClientProvider client={queryClient}>
        <ToastProvider><ThemeProvider><WallpaperProvider><AuthProvider><SettingsPage /><LocationSpy /></AuthProvider></WallpaperProvider></ThemeProvider></ToastProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

afterEach(() => { vi.unstubAllGlobals(); queryClient.clear(); });

describe('settings page shape', () => {
  it('shows exactly four tabs and never a verification tab', async () => {
    renderSettings();
    const tabs = await screen.findAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['Account', 'Security', 'Board & Play', 'Limits & Safety']);
    expect(screen.queryByRole('tab', { name: /verification/i })).toBeNull();
    expect(screen.queryByText(/How this works/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /Start age check/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Verify age and identity now/i })).toBeNull();
  });

  it('redirects every retired hash to the tab that now owns the content', async () => {
    renderSettings({ entry: '/settings#verification' });
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/settings#account'));
    expect(screen.getByRole('tab', { name: 'Account' })).toHaveProperty('ariaSelected', 'true');

    fireEvent.click(screen.getByRole('tab', { name: 'Board & Play' }));
    expect(screen.getByRole('tab', { name: 'Board & Play' })).toHaveProperty('ariaSelected', 'true');

    fireEvent.click(screen.getByRole('tab', { name: 'Limits & Safety' }));
    expect((await screen.findAllByText(/Self-exclusion/i)).length).toBeGreaterThan(0);
    expect(screen.getByText(/Legal & compliance/i)).toBeTruthy();
  });

  it('maps #responsible and #international instead of leaving a dead anchor', async () => {
    renderSettings({ entry: '/settings#responsible' });
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/settings#limits'));
    expect(screen.getByRole('tab', { name: 'Limits & Safety' })).toHaveProperty('ariaSelected', 'true');
  });

  it('shows one compact email line and hides the resend button once verified', async () => {
    renderSettings();
    expect(await screen.findByTestId('email-status')).toHaveProperty('textContent', 'Email: verified');
    expect(screen.queryByRole('button', { name: /resend verification email/i })).toBeNull();
  });

  it('offers a resend button only while the email is unverified', async () => {
    renderSettings({ user: { ...baseUser, emailVerified: false } });
    expect(await screen.findByTestId('email-status')).toHaveProperty('textContent', 'Email: unverified');
    expect(screen.getByRole('button', { name: /resend verification email/i })).toBeTruthy();
  });

  it('hides mobile-money details entirely while no rail is enabled', async () => {
    renderSettings({ railEnabled: false });
    await screen.findByTestId('email-status');
    expect(screen.queryByText(/Mobile-money details/i)).toBeNull();
  });

  it('keeps mobile-money details behind a disclosure once a rail exists', async () => {
    renderSettings({ railEnabled: true });
    expect((await screen.findAllByText(/Mobile-money details/i)).length).toBeGreaterThan(0);
    expect(screen.getByText(/Legal name/i)).toBeTruthy();
  });
});
