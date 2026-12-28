import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CommissionCard, ReconciliationCard, SystemHealthCard } from '../../web/src/components/AdminSystemCards';

const RECONCILABLE = {
  checkedAccounts: 11,
  currencies: ['USD'],
  discrepancies: [],
  unbalancedTransactions: [],
};

describe('administrator health cards', () => {
  it('states reconciliation as a verdict, not a JSON dump', () => {
    const { container } = render(<ReconciliationCard data={RECONCILABLE} />);
    expect(screen.getByTestId('reconciliation-verdict').textContent).toBe('Balanced');
    expect(screen.getByText('11')).toBeTruthy();
    expect(screen.getByText('USD')).toBeTruthy();
    expect(container.querySelector('pre')).toBeNull();
    expect(container.textContent).not.toContain('"checkedAccounts"');
  });

  it('lists the accounts that disagree with the journal and the transactions that do not net to zero', () => {
    render(<ReconciliationCard data={{
      checkedAccounts: 3,
      currencies: ['USD', 'ZAR'],
      discrepancies: [
        { id: 'acct-1', owner_type: 'player', purpose: 'general', currency: 'USD', available_cents: 1200, reserved_cents: 0, ledger_cents: 1000 },
      ],
      unbalancedTransactions: [{ id: 'tx-9', currency: 'USD', reference: 'REF-9', total: 500 }],
    }} />);
    expect(screen.getByTestId('reconciliation-verdict').textContent).toBe('Needs attention');
    expect(screen.getByText('player · general · USD')).toBeTruthy();
    expect(screen.getByText(/balance USD \$12\.00/)).toBeTruthy();
    expect(screen.getByText(/journal USD \$10\.00/)).toBeTruthy();
    expect(screen.getByText('REF-9')).toBeTruthy();
    expect(screen.getByText(/USD \$5\.00 · USD/)).toBeTruthy();
  });

  it('reads runtime health as labelled rows and surfaces mail problems', () => {
    const { container } = render(<SystemHealthCard data={{
      status: 'healthy',
      operatingMode: 'free',
      uptimeSeconds: 600,
      memoryMb: 128,
      database: { driver: 'postgres', time: '2026-12-28T19:25:43.645Z', version: 'PostgreSQL 17.12 on aarch64-unknown-linux-gnu, compiled by gcc' },
      engine: { available: true, name: 'Stockfish 19 Lite WASM', version: '19' },
      email: { configured: true, provider: 'gmail', host: 'smtp.gmail.com', port: 465, from: 'bttechbt@gmail.com', problems: [], lastError: null, lastSuccessAt: null },
    }} />);
    expect(screen.getByTestId('system-health-verdict').textContent).toBe('Healthy');
    expect(screen.getByText(/PostgreSQL 17\.12/)).toBeTruthy();
    expect(screen.getByText('Available')).toBeTruthy();
    expect(screen.getByText(/smtp\.gmail\.com:465/)).toBeTruthy();
    expect(screen.getByText('10 min')).toBeTruthy();
    expect(container.querySelector('pre')).toBeNull();
  });

  it('marks degraded health and lists why mail is not working', () => {
    render(<SystemHealthCard data={{
      status: 'degraded',
      operatingMode: 'test',
      database: { driver: 'pglite' },
      engine: { available: false, name: 'Stockfish' },
      email: { configured: false, provider: 'none', problems: ['Email delivery is not configured (EMAIL_PROVIDER=none)'] },
    }} />);
    expect(screen.getByTestId('system-health-verdict').textContent).toBe('Degraded');
    expect(screen.getByText('Unavailable')).toBeTruthy();
    expect(screen.getByText('Not configured')).toBeTruthy();
    expect(screen.getByText(/EMAIL_PROVIDER=none/)).toBeTruthy();
  });

  it('states commission in dollars from the recorded cents', () => {
    render(<CommissionCard data={{ fee_account_cents: 4_250, posted_fee_cents: 2_500, total_pot_cents: 50_000, settled_competitions: 3, ledger_fee_cents: 2_500 }} />);
    expect(screen.getByText('USD $42.50')).toBeTruthy();
    // Posted fees and journal movement are separate figures that currently agree.
    expect(screen.getAllByText('USD $25.00')).toHaveLength(2);
    expect(screen.getByText('USD $500.00')).toBeTruthy();
    expect(screen.getByText('3 settled')).toBeTruthy();
  });
});
