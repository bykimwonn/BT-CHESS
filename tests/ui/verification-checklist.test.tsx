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
      providerConfigured: false,
      pending: false,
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
    expect(screen.getAllByText('Age check (18+)').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Not yet recorded').length).toBe(5);
    expect(screen.getAllByText('Email address').length).toBeGreaterThan(0);
    // Both the "next step" shortcut and the email row itself send the mail.
    expect(screen.getAllByRole('button', { name: /Send verification email/i }).length).toBeGreaterThanOrEqual(1);
    // The platform-mode line must never imply that finishing checks charges money.
    expect(screen.getByText(/running in free mode/i)).toBeTruthy();
    expect(screen.getByText(/Outstanding checks \(3\)/i)).toBeTruthy();
  });

  it('offers the automatic provider check when one is connected', async () => {
    renderVerification(eligibility({ providerConfigured: true }, false, ['Provider-verified 18+ age check is required.']));
    expect(await screen.findByRole('button', { name: /Verify age and identity now/i })).toBeTruthy();
    expect(screen.getByText(/checked automatically by our verification provider/i)).toBeTruthy();
    expect(screen.queryByText(/Automatic verification is not connected/i)).toBeNull();
  });

  it('says the provider is unavailable instead of implying the user can self-verify', async () => {
    renderVerification(eligibility({ providerConfigured: false }, false, ['Provider-verified 18+ age check is required.']));
    expect(await screen.findByText(/Automatic verification is not connected/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Verify age and identity now/i })).toBeNull();
  });

  it('shows a disabled in-progress button while a provider session is open', async () => {
    renderVerification(eligibility({ providerConfigured: true, pending: true }, false, ['Provider-verified 18+ age check is required.']));
    const button = await screen.findByRole('button', { name: /Verification in progress/i });
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });

  it('makes every unmet check clickable and explains what to do when no provider is connected', async () => {
    renderVerification(eligibility({ providerConfigured: false }, false, ['Provider-verified 18+ age check is required.']));
    const ageRow = await screen.findByRole('button', { name: /Age check \(18\+\)/i });
    expect(ageRow.getAttribute('data-check')).toBe('age');
    ageRow.click();
    // Pressing the row must reveal concrete instructions, not leave it inert.
    expect(await screen.findByRole('region', { name: /Age check \(18\+\) instructions/i })).toBeTruthy();
    expect(screen.getByText(/no identity provider connected yet/i)).toBeTruthy();
    const request = screen.getAllByRole('link', { name: /verification request/i })[0];
    expect(request.getAttribute('href')).toContain('/support?topic=verification');
  });

  it('starts the provider session when a connected provider makes the row actionable', async () => {
    const view = eligibility({ providerConfigured: true }, false, ['Provider-verified 18+ age check is required.']);
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url === '/api/auth/session') return json({ user, csrfToken: 'csrf', mfaEnabled: false });
      if (url === '/api/status') return json({});
      if (url === '/api/me/international') return json(view);
      if (url === '/api/auth/kyc/session') return json({ url: 'https://verify.example/session' }, 201);
      throw new Error(`Unexpected request: ${url}`);
    }));
    render(
      <MemoryRouter initialEntries={['/settings#verification']}>
        <QueryClientProvider client={queryClient}>
          <ToastProvider><ThemeProvider><AuthProvider><SettingsPage /></AuthProvider></ThemeProvider></ToastProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    const idRow = await screen.findByRole('button', { name: /Government ID/i });
    idRow.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toContain('/api/auth/kyc/session');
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
