import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { WalletPage } from '../../web/src/pages/WalletPage';
import { ToastProvider } from '../../web/src/app/ToastProvider';

interface Row { id: string; reference: string; type: string; description: string; status: string; created_at: string; amount_cents: number }

const ROWS: Row[] = [
  { id: 'tx-1', reference: 'DEP-0001', type: 'deposit_credit', description: 'Verified manual deposit', status: 'posted', created_at: '2026-12-01T10:00:00.000Z', amount_cents: 5000 },
  { id: 'tx-2', reference: 'STK-0002', type: 'stake_reservation', description: 'Blitz match stake', status: 'posted', created_at: '2026-12-02T10:00:00.000Z', amount_cents: -100 },
  { id: 'tx-3', reference: 'SET-0003', type: 'competition_settlement', description: 'Match payout', status: 'posted', created_at: '2026-12-02T10:05:00.000Z', amount_cents: 190 },
];

function json(body: unknown, code = 200): Response {
  return new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json' } });
}

function renderWallet(options: { rows?: Row[]; railEnabled?: boolean } = {}) {
  const rows = options.rows ?? ROWS;
  const wallet = { availableCents: 12_345, reservedCents: 500, totalCents: 12_845, currency: 'USD', pendingDepositsCents: 0, pendingWithdrawalsCents: 0, source: 'ledger' };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('/api/status')) return json({ mode: 'free', realMoneyEnabled: false, kycEnabled: false, realMoneyBlockers: ['Paid competitions require authorisation.'], engine: { available: false } });
    if (url === '/api/wallet' || url.startsWith('/api/wallet?')) return json(wallet);
    if (url.startsWith('/api/payments/manual-mobile-money/config')) return json({ enabled: options.railEnabled ?? false, mode: 'free' });
    if (url.startsWith('/api/wallet/transactions')) return json({ items: rows });
    if (url.startsWith('/api/wallet/receipt/tx-2')) return json({
      transaction: rows.find((row) => row.id === 'tx-2'),
      entries: [
        { line_no: 1, amount_cents: -100, owner_type: 'player', purpose: 'general' },
        { line_no: 2, amount_cents: 100, owner_type: 'platform_escrow', purpose: 'stake' },
      ],
    });
    throw new Error(`Unexpected request: ${url}`);
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter initialEntries={['/wallet']}>
      <QueryClientProvider client={client}><ToastProvider><WalletPage /></ToastProvider></QueryClientProvider>
    </MemoryRouter>,
  );
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('wallet page', () => {
  it('leads with one available balance and only the non-zero muted pills', async () => {
    renderWallet();
    expect(await screen.findByText('Available balance')).toBeTruthy();
    expect(await screen.findByText('USD $123.45')).toBeTruthy();
    expect(screen.getByText('USD $5.00 reserved')).toBeTruthy();
    expect(screen.queryByText(/USD \$0\.00 reserved/)).toBeNull();
    expect(screen.queryByText(/pending in/i)).toBeNull();
    // The old four-card grid is gone: no separate Total/Pending primary cards.
    expect(screen.queryByText('Total')).toBeNull();
  });

  it('offers Deposit, Withdraw and History and lands on history', async () => {
    renderWallet();
    const buttons = await screen.findAllByRole('button', { pressed: undefined });
    const labels = buttons.map((button) => button.textContent);
    expect(labels).toEqual(expect.arrayContaining(['Deposit', 'Withdraw', 'History']));
    expect(screen.getByRole('button', { name: 'History' })).toHaveProperty('ariaPressed', 'true');
  });

  it('translates ledger types into plain-English labels', async () => {
    renderWallet();
    expect((await screen.findAllByText(/Match stake/)).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Match payout/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Deposit/).length).toBeGreaterThan(0);
    expect(screen.queryByText('stake_reservation')).toBeNull();
    expect(screen.queryByText('competition settlement')).toBeNull();
  });

  it('keeps the filter bar behind a toggle while the list is short', async () => {
    renderWallet();
    await screen.findAllByText(/Match stake/);
    expect(screen.queryByLabelText('Transaction type')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /filter/i }));
    expect(screen.getByLabelText('Transaction type')).toBeTruthy();
  });

  it('opens the immutable double-entry receipt from a row', async () => {
    renderWallet();
    await screen.findAllByText(/Match stake/);
    fireEvent.click(screen.getByRole('button', { name: /view receipt STK-0002/i }));
    expect(await screen.findByText('Ledger receipt')).toBeTruthy();
    expect(screen.getByText('platform_escrow')).toBeTruthy();
    expect(screen.getByText(/Ledger type:/)).toBeTruthy();
  });

  it('hides a disabled deposit rail instead of showing a dead form', async () => {
    renderWallet({ railEnabled: false });
    fireEvent.click(await screen.findByRole('button', { name: 'Deposit' }));
    expect(await screen.findByText(/No deposit rail is enabled/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /submit deposit/i })).toBeNull();
  });

  it('hides a disabled withdrawal rail the same way', async () => {
    renderWallet({ railEnabled: false });
    fireEvent.click(await screen.findByRole('button', { name: 'Withdraw' }));
    expect(await screen.findByText(/No withdrawal rail is enabled/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /request withdrawal/i })).toBeNull();
  });
});
