import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computePayout, isFreeTierRates, paidFallbackRule, providerCeilingCents, ruleForAmount,
} from '../../server/payments/payoutFees.js';

/**
 * Payout fees are the only place the platform charges a player for something the
 * operator's phone then pays out, so the arithmetic is pinned exactly:
 *
 *   net = floor(requested * 10_000 / (10_000 + providerBps + imttBps))
 *   fee = requested - net
 *
 * The floor always favours the operator (never the player) by at most one cent,
 * and `requested === net + fee` holds for every input.
 */

const ECOCASH_FREE = { providerFeeBps: 0, imttBps: 0, bufferCents: 0 };
const ECOCASH_STANDARD = { providerFeeBps: 130, imttBps: 200, bufferCents: 0 };
const INNBUCKS_SMALL = { providerFeeBps: 100, imttBps: 0, bufferCents: 0 };
const INNBUCKS_STANDARD = { providerFeeBps: 300, imttBps: 200, bufferCents: 0 };

const quote = (requestedCents: number, rates: typeof ECOCASH_FREE) => computePayout({ requestedCents, ...rates });

test('the tariff table from the brief comes out exactly', () => {
  const ecocashTwo = quote(200, ECOCASH_FREE);
  assert.equal(ecocashTwo.netSendCents, 200, 'EcoCash $2 is free: the whole amount is sent');
  assert.equal(ecocashTwo.feeCents, 0);
  assert.equal(ecocashTwo.isFreeTier, true);

  const innbucksTwo = quote(200, INNBUCKS_SMALL);
  assert.equal(innbucksTwo.netSendCents, 198, 'InnBucks $2 carries its 1% fee');
  assert.equal(innbucksTwo.feeCents, 2);
  assert.equal(innbucksTwo.isFreeTier, false);

  const ecocashTwenty = quote(2000, ECOCASH_STANDARD);
  assert.equal(ecocashTwenty.netSendCents, 1936);
  assert.equal(ecocashTwenty.feeCents, 64);
  assert.equal(ecocashTwenty.effectiveBps, 330);

  const innbucksTwenty = quote(2000, INNBUCKS_STANDARD);
  assert.equal(innbucksTwenty.netSendCents, 1904);
  assert.equal(innbucksTwenty.feeCents, 96);
  assert.equal(innbucksTwenty.effectiveBps, 500);
});

test('band edges: $5 stays free on EcoCash, $5.01 starts the 3.3% band', () => {
  assert.deepEqual(
    [quote(500, ECOCASH_FREE).netSendCents, quote(500, ECOCASH_FREE).feeCents],
    [500, 0],
  );
  const justOver = quote(501, ECOCASH_STANDARD);
  assert.equal(justOver.netSendCents, 484);
  assert.equal(justOver.feeCents, 17, 'EcoCash publishes $0.17 on a $5.01 send');
});

test('the fee always equals the provider charge on the amount actually sent', () => {
  // Whatever the operator's phone takes (fee% of the net send) must land at or
  // under the wallet deduction, never above it.
  for (const rates of [ECOCASH_STANDARD, INNBUCKS_SMALL, INNBUCKS_STANDARD]) {
    for (const requested of [100, 101, 199, 200, 501, 999, 1000, 2000, 25000, 50000]) {
      const result = computePayout({ requestedCents: requested, ...rates });
      assert.equal(result.netSendCents + result.feeCents, requested, 'the split is exact');
      const charged = (result.netSendCents * result.effectiveBps) / 10_000;
      assert.ok(charged <= result.feeCents + 1e-9,
        `provider charge ${charged} exceeds the fee ${result.feeCents} for ${requested}¢ at ${result.effectiveBps}bps`);
      // The floor can leave up to one cent of the fee above the provider's own
      // charge (never below it) — in the operator's favour, never the player's.
      assert.ok(result.feeCents - charged >= 0, 'the fee is never below the provider charge');
      assert.ok(result.feeCents - charged < 2, 'the fee is the provider charge, to within a cent');
    }
  }
});

test('rounding never sends more than the player paid', () => {
  // 1¢ at 3.3% would round to nothing if the maths divided first.
  const dust = quote(4, ECOCASH_STANDARD);
  assert.equal(dust.netSendCents, 3);
  assert.equal(dust.feeCents, 1);
  assert.equal(computePayout({ requestedCents: 1, ...ECOCASH_STANDARD }).netSendCents, 0,
    'a single cent is entirely consumed by the fee; the service refuses to send nothing');
});

test('a buffer is taken out first and still lands inside the fee', () => {
  const buffered = computePayout({ requestedCents: 200, providerFeeBps: 0, imttBps: 0, bufferCents: 50 });
  assert.equal(buffered.netSendCents, 150);
  assert.equal(buffered.feeCents, 50);
  assert.equal(buffered.isFreeTier, false, 'a band with a buffer is not a free band');

  const overBuffered = computePayout({ requestedCents: 40, providerFeeBps: 0, imttBps: 0, bufferCents: 50 });
  assert.equal(overBuffered.netSendCents, 0, 'the buffer can never make the send negative');
  assert.equal(overBuffered.feeCents, 40);
});

test('invalid rates and amounts are rejected instead of quietly mispricing', () => {
  assert.throws(() => computePayout({ requestedCents: 0, ...ECOCASH_FREE }), RangeError);
  assert.throws(() => computePayout({ requestedCents: 10.5, ...ECOCASH_FREE }), RangeError);
  assert.throws(() => computePayout({ requestedCents: 100, providerFeeBps: -1, imttBps: 0, bufferCents: 0 }), RangeError);
  assert.throws(() => computePayout({ requestedCents: 100, providerFeeBps: 0, imttBps: 10_001, bufferCents: 0 }), RangeError);
  assert.throws(() => computePayout({ requestedCents: 100, providerFeeBps: 0, imttBps: 0, bufferCents: -5 }), RangeError);
});

test('the free tier is exactly the zero-rate band', () => {
  assert.equal(isFreeTierRates(ECOCASH_FREE), true);
  assert.equal(isFreeTierRates({ ...ECOCASH_FREE, bufferCents: 1 }), false);
  assert.equal(isFreeTierRates(INNBUCKS_SMALL), false);
});

const RULES = [
  { id: 'eco-free', provider: 'ecocash' as const, minCents: 100, maxCents: 500, ...ECOCASH_FREE, active: true },
  { id: 'eco-standard', provider: 'ecocash' as const, minCents: 501, maxCents: 50000, ...ECOCASH_STANDARD, active: true },
  { id: 'inn-small', provider: 'innbucks' as const, minCents: 100, maxCents: 500, ...INNBUCKS_SMALL, active: true },
  { id: 'inn-standard', provider: 'innbucks' as const, minCents: 501, maxCents: 25000, ...INNBUCKS_STANDARD, active: true },
];

test('band selection is inclusive at both ends and skips inactive bands', () => {
  const ecocash = RULES.filter((rule) => rule.provider === 'ecocash');
  assert.equal(ruleForAmount(ecocash, 100)?.id, 'eco-free');
  assert.equal(ruleForAmount(ecocash, 500)?.id, 'eco-free');
  assert.equal(ruleForAmount(ecocash, 501)?.id, 'eco-standard');
  assert.equal(ruleForAmount(ecocash, 50000)?.id, 'eco-standard');
  assert.equal(ruleForAmount(ecocash, 50001), null, 'outside the published EcoCash cap');
  const inactive = ecocash.map((rule) => rule.id === 'eco-standard' ? { ...rule, active: false } : rule);
  assert.equal(ruleForAmount(inactive, 2000), null);
  assert.equal(ruleForAmount(RULES.filter((rule) => rule.provider === 'innbucks'), 30000), null,
    'InnBucks stops at $250 per transfer');
});

test('a spent free tier falls back to the cheapest paid band of that provider', () => {
  const fallback = paidFallbackRule(RULES.filter((rule) => rule.provider === 'ecocash'));
  assert.equal(fallback?.id, 'eco-standard');
  const priced = computePayout({ requestedCents: 200, ...fallback! });
  assert.equal(priced.netSendCents, 193, 'a $2 send at the standard band nets $1.93');
  assert.equal(priced.feeCents, 7);
  // InnBucks has no free band at all, so there is nothing to fall back from.
  assert.equal(paidFallbackRule(RULES.filter((rule) => rule.provider === 'innbucks' && rule.minCents === 100))?.id, 'inn-small');
});

test('the provider ceiling comes from its widest active band', () => {
  assert.deepEqual(providerCeilingCents(RULES.filter((rule) => rule.provider === 'ecocash')), { minCents: 100, maxCents: 50000 });
  assert.deepEqual(providerCeilingCents(RULES.filter((rule) => rule.provider === 'innbucks')), { minCents: 100, maxCents: 25000 });
  assert.equal(providerCeilingCents([]), null);
});
