import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { AdminPage } from '../../web/src/pages/AdminPage';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';
import { startAuthentication } from '@simplewebauthn/browser';

vi.mock('@simplewebauthn/browser', () => ({
  startRegistration: vi.fn(),
  startAuthentication: vi.fn(),
}));

function json(body: unknown, code = 200): Response {
  return new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json' } });
}

const QUEUE = {
  deposits: [
    {
      id: 'dep-1', user_id: 'player-1', username: 'sibongile', legal_name: 'Sibongile Moyo',
      mobile_money_number: '+263771234567', provider: 'ecocash', amount_cents: 500,
      approval_code: 'ECO-123', created_at: '2026-12-28T12:57:46.722Z',
    },
    {
      id: 'dep-2', user_id: 'admin-1', username: 'operator', legal_name: 'Operator Account',
      mobile_money_number: '+263779999999', provider: 'innbucks', amount_cents: 1000,
      approval_code: 'INN-456', created_at: '2026-12-28T13:00:00.000Z',
    },
  ],
  withdrawals: [],
};

let calls: Array<{ url: string; method: string; approval: string | null }>;

function renderAdmin() {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    calls.push({ url, method, approval: headers.get('x-admin-approval') });
    if (url === '/api/auth/session') return json({ user: { id: 'admin-1', username: 'operator', role: 'admin', email: 'operator@example.com' }, csrfToken: 'csrf', mfaEnabled: false });
    if (url === '/api/status') return json({ mode: 'free', realMoneyEnabled: false, kycEnabled: false, competitionsEnabled: false, engine: { available: true } });
    if (url.startsWith('/api/admin/passkeys/approval/options')) return json({ challenge: 'challenge', rpId: 'localhost', allowCredentials: [] });
    if (url.startsWith('/api/admin/passkeys/approval/verify')) return json({ token: 'approval-token' });
    if (url === '/api/admin/passkeys') return json({ items: [{ id: 'cred-1', label: 'Pixel 8', fingerprint: '001234', createdAt: '2026-12-28T19:26:06Z', lastUsedAt: null, deviceType: 'multiDevice', backedUp: true }] });
    if (url.startsWith('/api/admin/mobile-money/queue')) return json(QUEUE);
    if (url === '/api/admin/mobile-money/settings') return json({ operatorName: 'Op', operatorNumber: '+263776544035', supportPhone: '+263783291237', supportEmail: 'op@example.com', depositNotice: 'Daily', withdrawalNotice: 'Daily' });
    if (url.startsWith('/api/admin/overview')) return json({ users: 4, activeGames: 3, finishedGames: 1, openDisputes: 0, pendingSettlements: 0, postedSettlements: 0, pendingDeposits: 2, pendingWithdrawals: 0, openChallenges: 0, reconciliation: { checkedAccounts: 11, currencies: ['USD'], discrepancies: [], unbalancedTransactions: [] } });
    if (url.startsWith('/api/admin/system-health')) return json({ status: 'healthy', operatingMode: 'free', database: { driver: 'postgres' }, engine: { available: true, name: 'Stockfish' }, email: { configured: true, provider: 'gmail' } });
    if (url.startsWith('/api/admin/deposits/dep-1/approve')) return json({ outcome: 'approved' });
    if (url.startsWith('/api/admin/')) return json({ items: [] });
    throw new Error(`Unexpected request: ${method} ${url}`);
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter initialEntries={['/admin']}>
      <QueryClientProvider client={client}>
        <AuthProvider>
          <ToastProvider><AdminPage /></ToastProvider>
        </AuthProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('admin deposit approvals', () => {
  it('explains the locked buttons, flags your own request and completes a passkey-approved approval', async () => {
    renderAdmin();
    fireEvent.click(await screen.findByRole('tab', { name: 'Deposits' }));
    expect(await screen.findByText('@sibongile')).toBeTruthy();

    // Nothing on this page is a button that silently does nothing: the reason
    // and confirmation are named, and the operator's own request is not offered.
    expect(screen.getByTestId('approval-lock-hint').textContent).toContain('Tick');
    const approve = screen.getAllByRole('button', { name: 'Approve' })[0] as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    expect(screen.getByTestId('own-request').textContent).toContain('second administrator');
    expect(screen.getAllByRole('button', { name: 'Approve' })).toHaveLength(1);

    fireEvent.change(screen.getByLabelText('Reason for sensitive changes'), { target: { value: 'Checked EcoCash receipt ECO-123 against the SMS' } });
    fireEvent.click(screen.getByLabelText(/I reviewed and confirm the action/));
    await waitFor(() => expect(screen.queryByTestId('approval-lock-hint')).toBeNull());
    expect((screen.getAllByRole('button', { name: 'Approve' })[0] as HTMLButtonElement).disabled).toBe(false);

    vi.mocked(startAuthentication).mockResolvedValueOnce({ id: 'cred-1' } as never);
    fireEvent.click(screen.getAllByRole('button', { name: 'Approve' })[0]);

    await waitFor(() => expect(screen.getByText('Action completed')).toBeTruthy());
    const approvalCall = calls.find((call) => call.url.endsWith('/deposits/dep-1/approve'));
    expect(approvalCall?.method).toBe('POST');
    // The WebAuthn approval token travels with the mutation and is not reused.
    expect(approvalCall?.approval).toBe('approval-token');
    const verify = calls.findIndex((call) => call.url.endsWith('/approval/verify'));
    const approveIndex = calls.findIndex((call) => call.url.endsWith('/deposits/dep-1/approve'));
    expect(verify).toBeGreaterThanOrEqual(0);
    expect(verify).toBeLessThan(approveIndex);
  });

  it('never puts two device cards on the same anchor id', async () => {
    renderAdmin();
    await screen.findByTestId('admin-devices-status');
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(await screen.findByTestId('admin-devices')).toBeTruthy();
    expect(document.querySelectorAll('#admin-devices')).toHaveLength(1);
    // Both cards are visible, and only the manager can be linked to.
    expect(screen.getByTestId('admin-devices-status')).toBeTruthy();
  });
});
