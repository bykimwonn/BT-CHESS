import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { AdminPage } from '../../web/src/pages/AdminPage';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';

vi.mock('@simplewebauthn/browser', () => ({
  startRegistration: vi.fn(),
  startAuthentication: vi.fn(),
}));

function json(body: unknown, code = 200): Response {
  return new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json' } });
}

/**
 * What the operator reads off the screen when they open their own EcoCash app to
 * pay a player: the exact amount to send, the wallet it goes to, and the split so
 * the deduction is never a mystery. The figures come from the request snapshot.
 */
const WITHDRAWALS = {
  deposits: [],
  withdrawals: [
    {
      id: 'wd-1', user_id: 'player-1', username: 'sibongile', legal_name: 'Sibongile Moyo',
      mobile_money_number: '+263771234567', provider: 'ecocash', amount_cents: 2000,
      net_send_cents: 1936, fee_cents: 64, payout_reference: 'MMO-7F3A19C2B8D4E5F6',
      created_at: '2026-12-28T12:57:46.722Z',
    },
    {
      id: 'wd-2', user_id: 'player-2', username: 'tino', legal_name: 'Tino Banda',
      mobile_money_number: '+263779998888', provider: 'innbucks', amount_cents: 2000,
      net_send_cents: 1904, fee_cents: 96, payout_reference: 'MMO-1122334455667788',
      created_at: '2026-12-28T13:00:00.000Z',
    },
  ],
};

const SETTINGS = {
  operatorName: 'Tarisai Moyo', operatorNumber: '+263776544035',
  supportPhone: '+263783291237', supportEmail: 'op@example.com',
  depositNotice: 'Daily', withdrawalNotice: 'Daily',
  providers: {
    ecocash: { operatorName: 'Tarisai Moyo', operatorNumber: '+263776544035' },
    innbucks: { operatorName: 'Bongani Tshuma', operatorNumber: '+263783291237' },
  },
  freeTierDailyCap: 3,
};

const FEE_RULES = {
  freeTierDailyCap: 3,
  items: [
    { id: 'rule-1', provider: 'ecocash', minCents: 100, maxCents: 500, providerFeeBps: 0, imttBps: 0, bufferCents: 0, active: true },
    { id: 'rule-2', provider: 'ecocash', minCents: 501, maxCents: 50_000, providerFeeBps: 130, imttBps: 200, bufferCents: 0, active: true },
    { id: 'rule-3', provider: 'innbucks', minCents: 100, maxCents: 500, providerFeeBps: 100, imttBps: 0, bufferCents: 0, active: true },
    { id: 'rule-4', provider: 'innbucks', minCents: 501, maxCents: 25_000, providerFeeBps: 300, imttBps: 200, bufferCents: 0, active: true },
  ],
};

let calls: Array<{ url: string; method: string; body: unknown }>;
let clipboard: string[];

function renderAdmin() {
  calls = [];
  clipboard = [];
  vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn(async (value: string) => { clipboard.push(value); }) } });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    let body: unknown = null;
    if (typeof init?.body === 'string') { try { body = JSON.parse(init.body); } catch { body = init.body; } }
    calls.push({ url, method, body });
    if (url === '/api/auth/session') return json({ user: { id: 'admin-1', username: 'operator', role: 'admin', email: 'operator@example.com' }, csrfToken: 'csrf', mfaEnabled: false });
    if (url === '/api/status') return json({ mode: 'free', realMoneyEnabled: false, kycEnabled: false, competitionsEnabled: false, engine: { available: true } });
    if (url.startsWith('/api/admin/passkeys')) return json({ items: [] });
    if (url.startsWith('/api/admin/mobile-money/queue')) return json(WITHDRAWALS);
    if (url === '/api/admin/mobile-money/settings') return json(SETTINGS);
    if (url === '/api/admin/payout-fee-rules') return json(FEE_RULES);
    if (url.startsWith('/api/admin/payout-fee-rules/')) {
      return json({ ...FEE_RULES.items.find((rule) => url.endsWith(rule.id))!, ...(body as object) });
    }
    if (url.startsWith('/api/admin/overview')) return json({ users: 4, activeGames: 3, finishedGames: 1, openDisputes: 0, pendingSettlements: 0, postedSettlements: 0, pendingDeposits: 0, pendingWithdrawals: 2, openChallenges: 0, reconciliation: { checkedAccounts: 11, currencies: ['USD'], discrepancies: [], unbalancedTransactions: [] } });
    if (url.startsWith('/api/admin/system-health')) return json({ status: 'healthy', operatingMode: 'free', database: { driver: 'postgres' }, engine: { available: true, name: 'Stockfish' }, email: { configured: true, provider: 'gmail' } });
    if (url.startsWith('/api/admin/')) return json({ items: [] });
    throw new Error(`Unexpected request: ${method} ${url}`);
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <AuthProvider>
          <ToastProvider><AdminPage /></ToastProvider>
        </AuthProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('admin payout instructions', () => {
  it('shows the exact amount to send, the wallet and the fee split for each pending payout', async () => {
    renderAdmin();
    fireEvent.click(await screen.findByRole('tab', { name: 'Withdrawals' }));

    const cards = await screen.findAllByTestId('pending-payout');
    expect(cards).toHaveLength(2);

    const eco = cards[0];
    expect(within(eco).getByText('SEND EXACTLY')).toBeInTheDocument();
    expect(within(eco).getByText('$19.36')).toBeInTheDocument();
    expect(within(eco).getByText('TO')).toBeInTheDocument();
    expect(within(eco).getByText('+263 771234567')).toBeInTheDocument();
    expect(within(eco).getByText(/EcoCash — Sibongile Moyo/)).toBeInTheDocument();
    expect(within(eco).getByText(/Wallet deducted \$20\.00 · Est\. fee \$0\.64 · Total leaving your phone \$20\.00/)).toBeInTheDocument();

    const inn = cards[1];
    expect(within(inn).getByText('$19.04')).toBeInTheDocument();
    expect(within(inn).getByText(/InnBucks — Tino Banda/)).toBeInTheDocument();
    expect(within(inn).getByText(/Est\. fee \$0\.96/)).toBeInTheDocument();

    fireEvent.click(within(eco).getByRole('button', { name: 'Copy amount' }));
    await waitFor(() => expect(clipboard).toContain('19.36'));
    fireEvent.click(within(eco).getByRole('button', { name: 'Copy number' }));
    await waitFor(() => expect(clipboard).toContain('+263771234567'));
  });

  it('keeps Mark paid disabled until the operator records the provider code', async () => {
    renderAdmin();
    fireEvent.click(await screen.findByRole('tab', { name: 'Withdrawals' }));
    const card = (await screen.findAllByTestId('pending-payout'))[0];
    const markPaid = within(card).getByRole('button', { name: 'Mark paid' });
    expect(markPaid).toBeDisabled();
    fireEvent.change(screen.getAllByLabelText(/Payout confirmation code/)[0], { target: { value: 'PP261228.C48219' } });
    // The approval lock is independent of the code: both must be satisfied.
    expect(markPaid).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Reason for sensitive changes'), { target: { value: 'Sent $19.36 from the EcoCash app, code PP261228.C48219' } });
    fireEvent.click(screen.getByLabelText(/I reviewed and confirm the action/));
    await waitFor(() => expect(markPaid).toBeEnabled());
  });

  it('edits each operator wallet separately', async () => {
    renderAdmin();
    fireEvent.click(await screen.findByRole('tab', { name: 'Settings' }));
    // Each wallet keeps its own identity; the form fills from the server, not defaults.
    await waitFor(() => expect(screen.getByLabelText('EcoCash operator name')).toHaveValue('Tarisai Moyo'));
    expect(screen.getByLabelText('InnBucks operator name')).toHaveValue('Bongani Tshuma');
    expect(screen.getByLabelText('EcoCash operator number')).toHaveValue('+263776544035');
    expect(screen.getByLabelText('InnBucks operator number')).toHaveValue('+263783291237');

    fireEvent.change(screen.getByLabelText('InnBucks operator number'), { target: { value: '+263771234500' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save operator details' }));
    await waitFor(() => expect(calls.some((call) => call.method === 'PUT' && call.url === '/api/admin/mobile-money/settings')).toBe(true));
    const save = calls.find((call) => call.method === 'PUT' && call.url === '/api/admin/mobile-money/settings')!;
    expect(save.body).toMatchObject({
      providers: {
        ecocash: { operatorName: 'Tarisai Moyo', operatorNumber: '+263776544035' },
        innbucks: { operatorName: 'Bongani Tshuma', operatorNumber: '+263771234500' },
      },
    });
  });

  it('reprices a fee band from the settings page without a redeploy', async () => {
    renderAdmin();
    fireEvent.click(await screen.findByRole('tab', { name: 'Settings' }));
    const editor = await screen.findByTestId('payout-fee-editor');
    // Four published bands, each with its own provider fee, IMTT and buffer.
    expect(await within(editor).findAllByRole('button', { name: 'Save' })).toHaveLength(4);
    expect(within(editor).getByText(/130 = 1\.30%/)).toBeInTheDocument();

    const imtt = screen.getByLabelText('ecocash imttBps for USD $5.01 band') as HTMLInputElement;
    await waitFor(() => expect(imtt).toHaveValue(200));
    fireEvent.change(imtt, { target: { value: '175' } });
    // The effective rate column follows the edit: 1.30% + 1.75% = 3.05%.
    expect(within(editor).getByText('3.05%')).toBeInTheDocument();

    const row = imtt.closest('tr')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.some((call) => call.method === 'PUT' && call.url === '/api/admin/payout-fee-rules/rule-2')).toBe(true));
    expect(calls.find((call) => call.url === '/api/admin/payout-fee-rules/rule-2')!.body)
      .toEqual({ providerFeeBps: 130, imttBps: 175, bufferCents: 0 });
    expect(await screen.findByText('Fee band saved')).toBeInTheDocument();
  });
});
