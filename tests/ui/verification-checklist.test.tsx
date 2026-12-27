import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import type { EligibilityView, PublicUser } from '@shared/contracts';
import { SettingsPage } from '../../web/src/pages/SettingsPage';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';
import { ThemeProvider } from '../../web/src/app/ThemeProvider';

const user: PublicUser = {
  id: 'user-1', username: 'Sibongile', displayName: 'Sibongile', role: 'player', status: 'active',
  emailVerified: true, ageVerified: false, country: 'ZW', countryShared: true,
  timezone: 'Africa/Harare', timezoneShared: false, accountCurrency: 'USD',
  createdAt: '2026-01-01T00:00:00.000Z', rating: 1500,
};

function eligibility(overrides: Partial<EligibilityView['verification']>, realMoneyEnabled: boolean, blockers: string[]): EligibilityView {
  return {
    countryOfResidence: 'ZW',
    countryShared: true,
    timezone: 'Africa/Harare',
    timezoneShared: false,
    accountCurrency: 'USD',
    policy: {} as EligibilityView['policy'],
    freePlay: { allowed: true, reason: 'Free chess is available.' },
    moneyMatches: { allowed: blockers.length === 0, blockers, permittedTypes: [], allowedProviders: [] },
    verification: {
      emailVerified: true,
      ageVerified: false,
      identityVerified: false,
      jurisdictionVerified: false,
      locationVerified: false,
      ...overrides,
    },
    platform: { mode: realMoneyEnabled ? 'real' : 'free', realMoneyEnabled, competitionsEnabled: false },
  } as EligibilityView;
}

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function renderVerification(view: EligibilityView) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/auth/session') return json({ user, csrfToken: 'csrf', mfaEnabled: false });
    if (url === '/api/status') return json({});
    if (url === '/api/me/international') return json(view);
    throw new Error(`Unexpected request: ${url}`);
  }));
  render(
    <MemoryRouter initialEntries={['/settings#verification']}>
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <ThemeProvider>
            <AuthProvider>
              <SettingsPage />
            </AuthProvider>
          </ThemeProvider>
        </ToastProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

afterEach(() => { vi.unstubAllGlobals(); queryClient.clear(); });

describe('verification checklist', () => {
  it('turns blockers into per-step status and names the single next step', async () => {
    renderVerification(eligibility({ emailVerified: false }, false, [
      'Paid competitions are disabled until legal and provider approval is verified.',
      'Provider-verified 18+ age check is required.',
      'Identity verification is required.',
    ]));
    expect(await screen.findByText(/Next step/i)).toBeTruthy();
    expect(screen.getAllByText('Age 18+').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Not yet recorded').length).toBe(5);
    expect(screen.getAllByText('Email address').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: /Send verification email/i })).toBeTruthy();
    // The platform-mode line must never imply that finishing checks charges money.
    expect(screen.getByText(/running in free mode/i)).toBeTruthy();
    expect(screen.getByText(/Outstanding checks \(3\)/i)).toBeTruthy();
  });

  it('congratulates complete account checks without promising real money', async () => {
    renderVerification(eligibility(
      { ageVerified: true, identityVerified: true, jurisdictionVerified: true, locationVerified: true },
      false,
      ['Paid competitions are disabled until legal and provider approval is verified.'],
    ));
    expect(await screen.findByText(/All account checks recorded/i)).toBeTruthy();
    expect(screen.getAllByText('Verified').length).toBeGreaterThanOrEqual(5);
  });
});
