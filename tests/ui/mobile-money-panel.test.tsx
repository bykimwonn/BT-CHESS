import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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

const enabledConfig = {
  ...disabledConfig, enabled: true, operatorNumber: '+263771111222', operatorName: 'Operator',
  mode: 'test' as const,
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
  let activeConfig: typeof disabledConfig = disabledConfig;
  beforeEach(() => {
    activeConfig = disabledConfig;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const json = (body: unknown) => new Response(JSON.stringify(body), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
      if (url.includes('/payments/manual-mobile-money/config')) return json(activeConfig);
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

  it('explains why the rail is closed instead of showing a deposit form', async () => {
    renderPanel();
    expect(await screen.findByText(/Manual mobile-money deposits and payouts are unavailable/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Submit deposit for approval/i })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Withdraw' })).toBeNull();
  });

  it('asks for the shared contact details above both directions', async () => {
    activeConfig = enabledConfig;
    renderPanel();
    const legend = await screen.findByText(/Your mobile-money details/i);
    const depositHeading = screen.getByRole('heading', { name: 'Deposit' });
    const contactFieldset = legend.closest('fieldset');
    expect(contactFieldset).not.toBeNull();
    // The shared contact row precedes the Deposit/Withdraw columns in the DOM,
    // so the deposit button is not blocked by fields hidden further down.
    expect(contactFieldset!.compareDocumentPosition(depositHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('ends the deposit notice with a full stop', async () => {
    activeConfig = enabledConfig;
    renderPanel();
    const notice = await screen.findByText(/Wallet funds are credited after manual verification/);
    expect(notice.textContent?.trim().endsWith('.')).toBe(true);
  });
});

describe('manual mobile-money amounts', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const json = (body: unknown) => new Response(JSON.stringify(body), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
      if (url.includes('/payments/manual-mobile-money/config')) return json(enabledConfig);
      if (url.includes('/me/mobile-money')) return json({ legal_name: 'Test Player', mobile_money_number: '+263771111222', mobile_money_provider: 'ecocash' });
      if (url.includes('/wallet/manual-requests')) return json({ deposits: [], withdrawals: [] });
      if (url.includes('/me/international')) return json({ moneyMatches: { allowed: true, blockers: [] } });
      return json({});
    }));
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('rejects a zero or non-numeric amount before it reaches the API', async () => {
    renderPanel();
    const [amount] = await screen.findAllByPlaceholderText('10.00');
    fireEvent.change(amount, { target: { value: '0' } });
    expect(await screen.findByText(/between \$1\.00 and \$100,000\.00/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Submit deposit for approval/i })).toBeDisabled();
  });
});
