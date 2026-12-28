import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { LegalPage } from '../../web/src/pages/LegalPage';

/**
 * /legal is a public page. It must not carry the developer's onboarding
 * checklist ("Before public deployment: replace the operator identity…") and it
 * must not name a KYC provider when KYC is switched off — that is how a stale
 * "configured (didit)" line ended up on a live policy page.
 */

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function renderLegal(status: Record<string, unknown>) {
  vi.stubGlobal('fetch', vi.fn(async () => json(status)));
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={['/legal']}>
        <LegalPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('legal page', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('never shows the developer deployment checklist', async () => {
    const { container } = renderLegal({ mode: 'free', realMoneyEnabled: false, competitionsEnabled: false, kycEnabled: false, kycProvider: 'disabled' });
    await waitFor(() => expect(screen.getByTestId('legal-mode')).toBeTruthy());
    const text = container.textContent ?? '';
    expect(text).not.toMatch(/Before public deployment/i);
    expect(text).not.toMatch(/replace the operator identity/i);
    expect(text).not.toMatch(/operator identity/i);
  });

  it('does not name a KYC provider while verification is switched off', async () => {
    const { container } = renderLegal({ mode: 'free', realMoneyEnabled: false, competitionsEnabled: false, kycEnabled: false, kycProvider: 'disabled' });
    await waitFor(() => expect(screen.getByTestId('legal-mode')).toBeTruthy());
    const text = (container.textContent ?? '').toLowerCase();
    expect(text).not.toMatch(/didit/);
    expect(text).not.toMatch(/identity provider: configured/);
  });

  it('reports the mode the server is actually in', async () => {
    renderLegal({ mode: 'real', realMoneyEnabled: true, competitionsEnabled: true, kycEnabled: true, kycProvider: 'didit' });
    await waitFor(() => expect(screen.getByTestId('legal-mode').textContent).toMatch(/Authorised real-money mode/i));
    expect(screen.getByTestId('legal-mode').textContent).not.toMatch(/Free chess only/i);
  });
});
