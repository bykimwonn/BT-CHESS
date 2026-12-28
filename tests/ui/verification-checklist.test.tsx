import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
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
      ageAttested: false,
      ageAttestedAt: null,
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
  /**
   * The panel was reduced to what this deployment can actually do: confirm an
   * email address, and ask for a date of birth as a *declaration*. Document,
   * jurisdiction and location checks are gone from the UI because every attempt
   * to run them dead-ended in a provider error — and money stays blocked
   * server-side regardless, so nothing is lost.
   */
  it('shows exactly two checks and names email as the next step while it is unconfirmed', async () => {
    renderVerification(eligibility({ emailVerified: false }, false, [
      'Paid competitions are disabled until legal and provider approval is verified.',
      'Provider-verified 18+ age check is required.',
    ]));
    expect(await screen.findByText(/Next step/i)).toBeTruthy();
    expect(screen.getAllByText('Email address').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Age (18+)').length).toBeGreaterThan(0);
    // Two rows only: no identity, no jurisdiction, no location.
    expect(document.querySelectorAll('[data-check]')).toHaveLength(2);
    expect(screen.getByText(/Not verified/)).toBeTruthy();
    expect(screen.getByText(/Not declared/)).toBeTruthy();
  });

  it('never offers a provider session or a document check', async () => {
    renderVerification(eligibility({}, false, ['Provider-verified 18+ age check is required.']));
    await screen.findByText(/Next step/i);
    expect(screen.queryByRole('button', { name: /Verify age and identity now/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Start age check/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Start ID check/i })).toBeNull();
    expect(screen.queryByText(/Government ID/i)).toBeNull();
    expect(screen.queryByText(/Eligibility jurisdiction/i)).toBeNull();
    expect(screen.queryByText(/^Location$/)).toBeNull();
    // And it says why they are absent, rather than hiding them silently.
    expect(screen.getByText(/Not collected on this deployment/i)).toBeTruthy();
  });

  it('labels a declared age "Declared", never "Verified"', async () => {
    renderVerification(eligibility({ ageAttested: true, ageAttestedAt: '2026-12-01T00:00:00.000Z' }, false, [
      'Provider-verified 18+ age check is required.',
    ]));
    const ageRow = (await screen.findByRole('button', { name: /Age \(18\+\)/i })) as HTMLElement;
    expect(ageRow.textContent).toMatch(/Declared/);
    expect(ageRow.textContent).not.toMatch(/Verified/);
    // The copy must not imply the declaration is an identity check.
    expect(screen.getByText(/declaration, not an identity check/i)).toBeTruthy();
  });

  it('an operator-verified age is shown as Verified', async () => {
    renderVerification(eligibility({ ageVerified: true }, false, []));
    const ageRow = (await screen.findByRole('button', { name: /Age \(18\+\)/i })) as HTMLElement;
    expect(ageRow.textContent).toMatch(/Verified/);
    expect(ageRow.textContent).not.toMatch(/Declared/);
  });

  it('declaring a date of birth posts it and promises nothing more than a record', async () => {
    const calls: Array<{ url: string; body?: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url === '/api/auth/session') return json({ user, csrfToken: 'csrf', mfaEnabled: false });
      if (url === '/api/status') return json({});
      if (url === '/api/me/international') return json(eligibility({}, false, ['Provider-verified 18+ age check is required.']));
      if (url === '/api/me/age-attestation') return json({ ok: true });
      throw new Error(`Unexpected request: ${url}`);
    }));
    render(
      <MemoryRouter initialEntries={['/settings#verification']}>
        <QueryClientProvider client={queryClient}>
          <ToastProvider><ThemeProvider><AuthProvider><SettingsPage /></AuthProvider></ThemeProvider></ToastProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const ageRow = await screen.findByRole('button', { name: /Age \(18\+\)/i });
    ageRow.click();
    const region = await screen.findByRole('region', { name: /declare your date of birth/i });
    expect(region.textContent).toMatch(/attestation/i);
    expect(region.textContent).toMatch(/never counts as identity verification/i);

    const input = region.querySelector('input[type="date"]') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '2000-05-04' } });
    const save = Array.from(region.querySelectorAll('button')).find((button) => /Save declaration/i.test(button.textContent ?? ''))!;
    fireEvent.click(save);

    await vi.waitFor(() => {
      const post = calls.find((call) => call.url === '/api/me/age-attestation');
      expect(post).toBeTruthy();
      expect(post!.body).toEqual({ birthDate: '2000-05-04', confirmed: true });
    });
  });

  it('says the money switch belongs to the platform, not to an approver', async () => {
    renderVerification(eligibility({ ageAttested: true, ageAttestedAt: '2026-12-01T00:00:00.000Z' }, false, [
      'Paid competitions are disabled until legal and provider approval is verified.',
    ]));
    // With both checks done the pill stops talking about missing checks entirely.
    expect(await screen.findByText(/Waiting on the platform money switch/i)).toBeTruthy();
    expect(screen.getByText(/Money matches are off platform-wide/i)).toBeTruthy();
    expect(screen.getByText(/belongs to the operator, not to your account/i)).toBeTruthy();
    // The panel says outright that no operator has to approve the account.
    expect(screen.getByText(/no operator has to approve your account/i)).toBeTruthy();
  });
});
