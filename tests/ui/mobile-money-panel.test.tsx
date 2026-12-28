import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

/**
 * The payout rail is priced by the server, so these tests check the player is
 * shown the operator's numbers for the right wallet, the exact payout that will
 * leave the operator's phone, and the free-band tip that saves them the fee.
 */
const fullConfig = {
  ...enabledConfig,
  mode: 'real' as const,
  realMoneyAllowed: true,
  freeTierDailyCap: 3,
  providers: {
    ecocash: { operatorName: 'Tarisai Moyo', operatorNumber: '+263776544035' },
    innbucks: { operatorName: 'Bongani Tshuma', operatorNumber: '+263783291237' },
  },
  limits: { ecocash: { minCents: 100, maxCents: 50_000 }, innbucks: { minCents: 100, maxCents: 25_000 } },
};

const QUOTES: Record<string, Record<string, unknown>> = {
  'ecocash:200': { netSendCents: 200, feeCents: 0, providerFeeBps: 0, imttBps: 0, isFreeTier: true, freeTierExhausted: false, freeTierRemaining: 3 },
  'ecocash:2000': { netSendCents: 1936, feeCents: 64, providerFeeBps: 130, imttBps: 200, isFreeTier: false, freeTierExhausted: false, freeTierRemaining: null },
  'ecocash:501': { netSendCents: 484, feeCents: 17, providerFeeBps: 130, imttBps: 200, isFreeTier: false, freeTierExhausted: false, freeTierRemaining: null },
  'ecocash:550': { netSendCents: 532, feeCents: 18, providerFeeBps: 130, imttBps: 200, isFreeTier: false, freeTierExhausted: false, freeTierRemaining: null },
  'ecocash:500': { netSendCents: 500, feeCents: 0, providerFeeBps: 0, imttBps: 0, isFreeTier: true, freeTierExhausted: false, freeTierRemaining: 1 },
  'innbucks:2000': { netSendCents: 1904, feeCents: 96, providerFeeBps: 300, imttBps: 200, isFreeTier: false, freeTierExhausted: false, freeTierRemaining: null },
  'innbucks:550': { netSendCents: 523, feeCents: 27, providerFeeBps: 300, imttBps: 200, isFreeTier: false, freeTierExhausted: false, freeTierRemaining: null },
};

function stubPayoutRail(options: { availableCents?: number } = {}) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    const json = (body: unknown) => new Response(JSON.stringify(body), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
    if (url.includes('/payments/manual-mobile-money/config')) return json(fullConfig);
    if (url.includes('/payments/manual-mobile-money/payout-quote')) {
      const params = new URL(url, 'http://localhost').searchParams;
      const key = `${params.get('provider')}:${params.get('amountCents')}`;
      const quote = QUOTES[key];
      if (!quote) return new Response(JSON.stringify({ error: 'No payout band covers that amount.' }), { status: 400, headers: { 'content-type': 'application/json' } });
      return json({ provider: params.get('provider'), requestedCents: Number(params.get('amountCents')), bufferCents: 0, effectiveBps: 330, minCents: 100, maxCents: 50_000, ruleId: 'rule-1', ...quote });
    }
    if (url.includes('/me/mobile-money')) return json({ legal_name: 'Test Player', mobile_money_number: '+263771111222', mobile_money_provider: 'ecocash' });
    if (url.includes('/wallet/manual-requests')) return json({ deposits: [], withdrawals: [] });
    if (url.includes('/me/international')) return json({ moneyMatches: { allowed: true, blockers: [] } });
    if (url.includes('/wallet')) return json({ availableCents: options.availableCents ?? 2_500, reservedCents: 0 });
    return json({});
  }));
  return calls;
}

describe('manual mobile-money providers', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('switches the deposit account, instructions and copy button with the provider', async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    stubPayoutRail();
    renderPanel();

    const group = await screen.findByRole('group', { name: 'Deposit provider' });
    expect(await screen.findByText('Tarisai Moyo')).toBeInTheDocument();
    expect(screen.getByText('+263776544035')).toBeInTheDocument();
    expect(screen.getByText(/\*153#/)).toBeInTheDocument();

    fireEvent.click(within(group).getByRole('button', { name: 'InnBucks' }));
    expect(await screen.findByText('Bongani Tshuma')).toBeInTheDocument();
    expect(screen.getByText('+263783291237')).toBeInTheDocument();
    expect(screen.queryByText('+263776544035')).toBeNull();
    // InnBucks has its own dial string, and a PIN is never part of paying in.
    expect(screen.getByText(/\*569#/)).toBeInTheDocument();
    expect(screen.getByText(/Do not enter your PIN/i)).toBeInTheDocument();

    fireEvent.click(within(screen.getByTestId('deposit-account')).getByRole('button', { name: 'Copy number' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('+263783291237'));

    fireEvent.click(within(group).getByRole('button', { name: 'EcoCash' }));
    expect(await screen.findByText('+263776544035')).toBeInTheDocument();
  });

  it('shows the exact payout and a $0.00 free-tier badge for small EcoCash sends', async () => {
    stubPayoutRail();
    renderPanel();
    const [, withdraw] = await screen.findAllByPlaceholderText('10.00');

    fireEvent.change(withdraw, { target: { value: '20' } });
    expect(await screen.findByText('$19.36')).toBeInTheDocument();
    expect(screen.getByText('−$0.64')).toBeInTheDocument();
    expect(screen.getByText('Withdraw $20.00 (get $19.36)')).toBeInTheDocument();

    fireEvent.change(withdraw, { target: { value: '2' } });
    expect(await screen.findByTestId('free-tier-badge')).toHaveTextContent('$0.00 · Free tier');
    expect(screen.getByText('Withdraw $2.00 (get $2.00)')).toBeInTheDocument();
    expect(screen.queryByText('−$0.00')).toBeNull();
  });

  it('prices the same request differently on InnBucks', async () => {
    stubPayoutRail();
    renderPanel();
    const [, withdraw] = await screen.findAllByPlaceholderText('10.00');
    fireEvent.click(within(screen.getByRole('group', { name: 'Withdrawal provider' })).getByRole('button', { name: 'InnBucks' }));
    fireEvent.change(withdraw, { target: { value: '20' } });
    expect(await screen.findByText('$19.04')).toBeInTheDocument();
    expect(screen.getByText('−$0.96')).toBeInTheDocument();
    expect(screen.getByText('Withdraw $20.00 (get $19.04)')).toBeInTheDocument();
    // The free band is an EcoCash feature; InnBucks never shows the badge or tip.
    expect(screen.queryByTestId('free-tier-badge')).toBeNull();
    expect(screen.queryByText(/pay \$0 transfer fee/)).toBeNull();
  });

  it('tips the player back into the free band between $5.01 and $6.00', async () => {
    stubPayoutRail();
    renderPanel();
    const [, withdraw] = await screen.findAllByPlaceholderText('10.00');

    fireEvent.change(withdraw, { target: { value: '5.50' } });
    expect(await screen.findByText(/Withdraw \$5\.00 on EcoCash to pay \$0 transfer fee/i)).toBeInTheDocument();

    fireEvent.change(withdraw, { target: { value: '5' } });
    await waitFor(() => expect(screen.queryByText(/to pay \$0 transfer fee/i)).toBeNull());

    fireEvent.change(withdraw, { target: { value: '5.50' } });
    await screen.findByText(/to pay \$0 transfer fee/i);
    fireEvent.click(within(screen.getByRole('group', { name: 'Withdrawal provider' })).getByRole('button', { name: 'InnBucks' }));
    await waitFor(() => expect(screen.queryByText(/to pay \$0 transfer fee/i)).toBeNull());
  });

  it('fills the amount from the quick chips, including Max capped by the wallet', async () => {
    const calls = stubPayoutRail({ availableCents: 2_500 });
    renderPanel();
    const [, withdraw] = await screen.findAllByPlaceholderText('10.00');

    fireEvent.click(within(await screen.findByRole('group', { name: 'Quick withdrawal amounts' })).getByRole('button', { name: '$20' }));
    expect(withdraw).toHaveValue(20);
    await waitFor(() => expect(calls.some((url) => url.includes('amountCents=2000'))).toBe(true));

    fireEvent.click(within(screen.getByRole('group', { name: 'Quick withdrawal amounts' })).getByRole('button', { name: 'Max' }));
    expect(withdraw).toHaveValue(25);
    await waitFor(() => expect(calls.some((url) => url.includes('amountCents=2500'))).toBe(true));
  });

  it('will not submit until the player accepts the breakdown', async () => {
    stubPayoutRail();
    renderPanel();
    const [, withdraw] = await screen.findAllByPlaceholderText('10.00');
    fireEvent.change(withdraw, { target: { value: '20' } });
    await screen.findByText('$19.36');
    const submit = screen.getByRole('button', { name: /Withdraw \$20\.00/ });
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/I have read this breakdown/));
    expect(submit).toBeEnabled();
  });
});
