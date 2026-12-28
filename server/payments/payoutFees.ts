/**
 * Tiered payout (withdrawal) arithmetic for the manual mobile-money rail.
 *
 * The operator sends USD from their own EcoCash / InnBucks wallet. The provider
 * charges a percentage of the amount actually sent and ZIMRA adds IMTT on that
 * same amount, so the only way to make the player's request whole is to GROSS UP
 * the payout: solve `net + net*(rate) = requested` for `net`.
 *
 *   netSendCents = floor(usableCents * 10_000 / (10_000 + totalRateBps))
 *   feeCents     = requestedCents - netSendCents
 *
 * Every value is an integer number of USD cents. `Math.floor` is deliberate: a
 * rounded-up payout would make the operator's phone outflow exceed the wallet
 * deduction by a fraction of a cent per payout. Nothing here touches floating
 * point money, and `requested == net + fee` holds by construction.
 *
 * This module is pure: no database, no env, no clock, so the unit tests can pin
 * the tariff arithmetic exactly.
 */

export type PayoutProvider = 'ecocash' | 'innbucks';

export const PAYOUT_PROVIDERS: readonly PayoutProvider[] = ['ecocash', 'innbucks'];

export interface PayoutRates {
  /** Provider's own send fee, in basis points (100 = 1%). */
  providerFeeBps: number;
  /** Intermediated Money Transfer Tax, in basis points. */
  imttBps: number;
  /** Flat cents kept back before the percentage maths (provider minimums). */
  bufferCents: number;
}

export interface PayoutComputation extends PayoutRates {
  requestedCents: number;
  netSendCents: number;
  feeCents: number;
  /** providerFeeBps + imttBps, the rate applied to the amount sent. */
  effectiveBps: number;
  /** A band with no provider fee, no IMTT and no buffer costs the player nothing. */
  isFreeTier: boolean;
}

function assertBps(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 10_000) {
    throw new RangeError(`${label} must be a whole number of basis points between 0 and 10000.`);
  }
  return value;
}

function assertCents(value: number, label: string, allowZero: boolean): number {
  if (!Number.isSafeInteger(value) || value < (allowZero ? 0 : 1)) {
    throw new RangeError(`${label} must be a whole number of cents ${allowZero ? 'of at least 0' : 'of at least 1'}.`);
  }
  return value;
}

export function isFreeTierRates(rates: PayoutRates): boolean {
  return rates.providerFeeBps === 0 && rates.imttBps === 0 && rates.bufferCents === 0;
}

/**
 * Split a requested payout into "what the operator sends" and "what the fees
 * keep". `bufferCents` is treated as part of the fee.
 */
export function computePayout(input: PayoutRates & { requestedCents: number }): PayoutComputation {
  const requestedCents = assertCents(input.requestedCents, 'The requested amount', false);
  const providerFeeBps = assertBps(input.providerFeeBps, 'The provider fee');
  const imttBps = assertBps(input.imttBps, 'IMTT');
  const bufferCents = assertCents(input.bufferCents, 'The buffer', true);
  const effectiveBps = providerFeeBps + imttBps;
  const usableCents = Math.max(0, requestedCents - bufferCents);
  // 10_000 scale keeps the division exact in integers; the requested amount is
  // capped by the provider's own per-transaction limit, so this never leaves the
  // safe-integer range (10^7 cents * 10^4 = 10^11).
  const netSendCents = Math.floor((usableCents * 10_000) / (10_000 + effectiveBps));
  const feeCents = requestedCents - netSendCents;
  return {
    requestedCents,
    providerFeeBps,
    imttBps,
    bufferCents,
    effectiveBps,
    netSendCents,
    feeCents,
    isFreeTier: isFreeTierRates({ providerFeeBps, imttBps, bufferCents }),
  };
}

/** The active band that covers `amountCents`, narrowest first. */
export function ruleForAmount<T extends { minCents: number; maxCents: number; active?: boolean }>(
  rules: readonly T[],
  amountCents: number,
): T | null {
  const matches = rules
    .filter((rule) => rule.active !== false && rule.minCents <= amountCents && amountCents <= rule.maxCents)
    .sort((a, b) => (a.maxCents - a.minCents) - (b.maxCents - b.minCents));
  return matches[0] ?? null;
}

/**
 * When a player has spent the day's free-tier allowance, the free band must not
 * price the payout any more. The cheapest *paid* band of that provider becomes
 * the rate, so a $5 request still goes through — it simply carries the standard
 * charge. Returns null when the provider has no paid band (then nothing changes).
 */
export function paidFallbackRule<T extends { minCents: number; maxCents: number; providerFeeBps: number; imttBps: number; bufferCents: number; active?: boolean }>(
  rules: readonly T[],
): T | null {
  const paid = rules
    .filter((rule) => rule.active !== false && !isFreeTierRates(rule))
    .sort((a, b) => (a.providerFeeBps + a.imttBps) - (b.providerFeeBps + b.imttBps) || a.minCents - b.minCents);
  return paid[0] ?? null;
}

/** The widest band for a provider decides its per-transaction ceiling. */
export function providerCeilingCents<T extends { minCents: number; maxCents: number; active?: boolean }>(
  rules: readonly T[],
): { minCents: number; maxCents: number } | null {
  const active = rules.filter((rule) => rule.active !== false);
  if (!active.length) return null;
  return {
    minCents: Math.min(...active.map((rule) => rule.minCents)),
    maxCents: Math.max(...active.map((rule) => rule.maxCents)),
  };
}
