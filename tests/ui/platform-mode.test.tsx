import { describe, expect, it } from 'vitest';
import type { PlatformStatus } from '@shared/contracts';
import { summarizeMode } from '../../web/src/lib/platformMode';
import { ledgerLabel } from '../../web/src/pages/WalletPage';
import { openingFromPgn } from '../../web/src/components/GameHistoryTable';

const base: PlatformStatus = {
  mode: 'free', freeChessEnabled: true, competitionsEnabled: false, realMoneyEnabled: false,
  realMoneyBlockers: [], feeBps: 500, testFundsEnabled: false, providerHealth: [],
  engine: { available: true, name: 'Stockfish', version: '19', license: 'GPL-3.0' },
  legalNotice: '', ledgerBaseCurrency: 'USD', freePlayGlobal: true, kycEnabled: false, kycProvider: 'disabled',
};

describe('platform mode copy', () => {
  it('reads the same three flags on every screen', () => {
    expect(summarizeMode({ ...base, mode: 'free' })).toMatchObject({ key: 'free', label: 'Free chess', realMoney: false, testCredits: false });
    expect(summarizeMode({ ...base, mode: 'test', testFundsEnabled: true })).toMatchObject({ key: 'test', label: 'Internal test', testCredits: true, realMoney: false });
    expect(summarizeMode({ ...base, mode: 'real', realMoneyEnabled: true })).toMatchObject({ key: 'real', label: 'Real money', realMoney: true });
  });

  it('never claims real money when the server says the flag is off', () => {
    // A `mode: 'real'` row without the enforcement flag is still free chess.
    expect(summarizeMode({ ...base, mode: 'real', realMoneyEnabled: false }).key).toBe('free');
  });
});

describe('ledger labels', () => {
  it('uses plain English and falls back to a humanised type', () => {
    expect(ledgerLabel('deposit_credit')).toBe('Deposit');
    expect(ledgerLabel('stake_reservation')).toBe('Match stake');
    expect(ledgerLabel('competition_settlement')).toBe('Match payout');
    expect(ledgerLabel('settlement_correction')).toBe('Adjustment');
    expect(ledgerLabel('withdrawal_hold')).toBe('Withdrawal pending');
    expect(ledgerLabel('withdrawal_complete')).toBe('Withdrawal paid');
    expect(ledgerLabel('test_deposit_credit')).toBe('Test credit');
    expect(ledgerLabel('test_credit_grant')).toBe('Test credit');
    expect(ledgerLabel('something_new')).toBe('Something new');
  });
});

describe('opening header', () => {
  it('reads only a real PGN Opening header', () => {
    expect(openingFromPgn('[Opening "Sicilian Defence"]\n\n1. e4 c5')).toBe('Sicilian Defence');
    expect(openingFromPgn('[Event "Casual"]\n\n1. e4')).toBeNull();
    expect(openingFromPgn('')).toBeNull();
  });
});
