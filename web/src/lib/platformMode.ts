import type { PlatformStatus } from '@shared/contracts';

/**
 * One reading of the server's platform mode for every screen that shows it.
 *
 * The banner on `/`, the wallet note and the compliance strip all resolve the
 * same three flags — `mode`, `realMoneyEnabled` and `testFundsEnabled` — from
 * `GET /status`, so no two pages can describe the same server differently.
 */
export type ModeKey = 'free' | 'test' | 'real';

export interface ModeSummary {
  key: ModeKey;
  label: string;
  tone: 'pill-teal' | 'pill-accent' | 'pill-danger';
  message: string;
  realMoney: boolean;
  testCredits: boolean;
}

export type ModeInput = Pick<PlatformStatus, 'mode' | 'realMoneyEnabled'> & Partial<Pick<PlatformStatus, 'testFundsEnabled'>>;

export function summarizeMode(status: ModeInput | null | undefined): ModeSummary {
  if (!status) {
    return { key: 'free', label: 'Free chess', tone: 'pill-teal', message: 'Reading the platform mode from the server…', realMoney: false, testCredits: false };
  }
  if (status.mode === 'test') {
    return {
      key: 'test', label: 'Internal test', tone: 'pill-accent',
      message: 'Internal test mode — test credits have no cash value.',
      realMoney: false, testCredits: status.testFundsEnabled === true,
    };
  }
  if (status.mode === 'real' && status.realMoneyEnabled) {
    return {
      key: 'real', label: 'Real money', tone: 'pill-danger',
      message: 'Authorised real-money mode — 18+ verified players only.',
      realMoney: true, testCredits: false,
    };
  }
  return {
    key: 'free', label: 'Free chess', tone: 'pill-teal',
    message: 'Free chess only. Paid competitions stay disabled until legal and payment approvals are verified.',
    realMoney: false, testCredits: false,
  };
}
