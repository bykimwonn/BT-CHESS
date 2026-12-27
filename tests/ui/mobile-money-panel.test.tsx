import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { MobileMoneyPanel } from '../../web/src/components/MobileMoneyPanel';
import { ToastProvider } from '../../web/src/app/ToastProvider';

/**
 * Audit finding: the wallet claimed the manual rail was Unavailable while still
 * showing a hardcoded EcoCash number and a Copy button, inviting real transfers.
 * Those details must only appear when the backend actually supplies them.
 */

const disabledConfig = {
  enabled: false, operatorName: '', operatorNumber: '', supportPhone: '', supportEmail: '',
  depositNotice: '', withdrawalNotice: '', approvalWindowHours: 24, payoutWindowHours: 24,
  mode: 'free', realMoneyAllowed: false,
};

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter>
          <MobileMoneyPanel />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('manual mobile-money panel', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const json = (body: unknown) => new Response(JSON.stringify(body), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
      if (url.includes('/payments/manual-mobile-money/config')) return json(disabledConfig);
      if (url.includes('/me/mobile-money')) return json({ legal_name: '', mobile_money_number: '', mobile_money_provider: 'ecocash' });
      if (url.includes('/wallet/manual-requests')) return json({ deposits: [], withdrawals: [] });
      if (url.includes('/me/international')) return json({ moneyMatches: { allowed: false, blockers: [] } });
      return json({});
    }));
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('never shows an operator number while the rail is unavailable', async () => {
    renderPanel();
    await waitFor(() => expect(screen.getByText('Unavailable')).toBeInTheDocument());
    expect(screen.queryByText('+263776544035')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Copy number' })).toBeNull();
    expect(screen.getByText(/No operator number is published/i)).toBeInTheDocument();
  });

  it('asks for the shared contact details above both directions', async () => {
    renderPanel();
    const legalName = await screen.findByText('Legal name');
    const depositHeading = screen.getByRole('heading', { name: 'Deposit' });
    const contactFieldset = legalName.closest('fieldset');
    expect(contactFieldset).not.toBeNull();
    // The shared contact row precedes the Deposit/Withdraw columns in the DOM,
    // so the deposit button is not blocked by fields hidden further down.
    expect(contactFieldset!.compareDocumentPosition(depositHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('ends the deposit notice with a full stop', async () => {
    renderPanel();
    const notice = await screen.findByText(/Wallet funds are credited after manual verification/);
    expect(notice.textContent?.trim().endsWith('.')).toBe(true);
  });
});
