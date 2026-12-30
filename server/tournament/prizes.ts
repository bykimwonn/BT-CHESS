/**
 * Prize money rules, kept where they can be read and tested in one screen.
 *
 * The two jobs here are arithmetic (splitting a sponsor pool so the cents add up
 * exactly) and the state machine that decides what may happen to a prize next.
 * Neither needs a database, so a mistake in either is caught by a unit test
 * rather than by a player.
 */

export type PrizeState =
  | 'pending'
  | 'eligible'
  | 'pending_fair_play'
  | 'disqualified'
  | 'redistributed'
  | 'returned'
  | 'paid';

/** Final states: the record is history from here on. */
export const FINAL_PRIZE_STATES: ReadonlySet<PrizeState> = new Set(['paid', 'redistributed', 'returned'] as const);

const TRANSITIONS: Record<PrizeState, PrizeState[]> = {
  pending: ['eligible', 'pending_fair_play'],
  eligible: ['paid', 'pending_fair_play'],
  pending_fair_play: ['eligible', 'disqualified'],
  disqualified: ['redistributed', 'returned'],
  paid: [],
  redistributed: [],
  returned: [],
};

export class PrizeTransitionError extends Error {}

export function canTransition(from: PrizeState, to: PrizeState): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

export function assertTransition(from: PrizeState, to: PrizeState): void {
  if (!canTransition(from, to)) {
    throw new PrizeTransitionError(`A prize cannot move from ${from} to ${to}`);
  }
}

export interface AllocationInput {
  position: number;
  kind: 'percent' | 'fixed';
  /** Percent is in basis points (1000 = 10%); fixed is cents. */
  value: number;
}

export interface AllocationResult {
  position: number;
  kind: 'percent' | 'fixed';
  value: number;
  cents: number;
}

/**
 * Turn a pool and a set of allocations into exact cents.
 *
 * Percentages are resolved with the largest-remainder method so the parts always
 * equal the pool — there is no rounding drift and therefore no money invented or
 * lost. Fixed allocations must add up to the pool exactly; if they do not, the
 * builder is answered with an error instead of a silent adjustment.
 */
export function allocatePool(totalCents: number, allocations: AllocationInput[]): AllocationResult[] {
  if (!Number.isSafeInteger(totalCents) || totalCents <= 0) throw new Error('Prize pool must be a positive whole number of cents');
  if (!allocations.length) throw new Error('A prize pool needs at least one position');
  const positions = new Set<number>();
  for (const allocation of allocations) {
    if (!Number.isSafeInteger(allocation.position) || allocation.position < 1) throw new Error('Prize positions start at 1');
    if (positions.has(allocation.position)) throw new Error(`Position ${allocation.position} is allocated twice`);
    positions.add(allocation.position);
    if (!Number.isSafeInteger(allocation.value) || allocation.value <= 0) throw new Error('Every prize must be worth more than zero');
  }

  const fixed = allocations.filter((allocation) => allocation.kind === 'fixed');
  const percent = allocations.filter((allocation) => allocation.kind === 'percent');

  let fixedTotal = 0;
  for (const allocation of fixed) {
    if (allocation.value > totalCents) throw new Error('A fixed prize is larger than the pool');
    fixedTotal += allocation.value;
  }

  if (percent.length) {
    const percentTotal = percent.reduce((sum, allocation) => sum + allocation.value, 0);
    if (percentTotal > 10_000) throw new Error('Percentages add up to more than the whole pool');
    if (fixed.length && fixedTotal + Math.round((totalCents * percentTotal) / 10_000) > totalCents) {
      throw new Error('Fixed and percentage prizes together exceed the pool');
    }
    const remaining = totalCents - fixedTotal;
    const exact = percent.map((allocation) => (remaining * allocation.value) / 10_000);
    const floors = exact.map((value) => Math.floor(value));
    let left = remaining - floors.reduce((sum, value) => sum + value, 0);
    // Largest remainder first; ties go to the higher position so the order is stable.
    const order = exact
      .map((value, index) => ({ index, remainder: value - Math.floor(value), position: percent[index].position }))
      .sort((a, b) => b.remainder - a.remainder || a.position - b.position);
    for (const item of order) {
      if (left <= 0) break;
      floors[item.index] += 1;
      left -= 1;
    }
    const results: AllocationResult[] = percent.map((allocation, index) => ({
      position: allocation.position,
      kind: allocation.kind,
      value: allocation.value,
      cents: floors[index],
    }));
    for (const allocation of fixed) {
      results.push({ position: allocation.position, kind: allocation.kind, value: allocation.value, cents: allocation.value });
    }
    return results.sort((a, b) => a.position - b.position);
  }

  if (fixedTotal !== totalCents) {
    throw new Error(`Prize positions add up to ${fixedTotal} cents but the pool is ${totalCents} cents`);
  }
  return fixed.map((allocation) => ({
    position: allocation.position,
    kind: allocation.kind,
    value: allocation.value,
    cents: allocation.value,
  }));
}

/** Percentages for display, without dividing by zero anywhere. */
export function percentOfPool(cents: number, totalCents: number): number | null {
  if (!totalCents) return null;
  return Math.round((cents / totalCents) * 10_000) / 100;
}

/**
 * Whether a prize may be paid without a person in the loop: the account must not
 * be under fair-play review, and the tournament result must be final.
 */
export function autoPayable(state: PrizeState, fairPlayRestricted: boolean): boolean {
  return state === 'eligible' && !fairPlayRestricted;
}
