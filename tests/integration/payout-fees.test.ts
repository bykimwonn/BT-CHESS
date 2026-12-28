import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.OPERATING_MODE = 'test';
process.env.TEST_OPERATING_MODE = 'test';
process.env.MOBILE_MONEY_MANUAL_ENABLED = 'true';
const { createHarness, createAdmin, fundUser } = await import('../helpers.js');

/** A service wired to real-money eligibility, which is what prices a payout. */
async function realMoneyService(harness: any) {
  const { ManualMobileMoneyService } = await import('../../server/payments/manual.js');
  const { EligibilityService } = await import('../../server/eligibility/service.js');
  const real = { ...harness.ctx.compliance, realMoneyEnabled: true, competitionsEnabled: true, blockers: [] as string[], testMode: false };
  const eligibility = new EligibilityService(harness.db, real, harness.ctx.log);
  return { money: new ManualMobileMoneyService(harness.db, harness.ctx.ledger, real, eligibility, harness.ctx.auth), real };
}

async function realPlayer(harness: any, name: string, email: string, balanceCents: number) {
  const client = harness.client();
  const reg = await client.register(name, email);
  await client.post('/api/auth/verify-email', { token: reg.devVerificationToken });
  const attested = await client.post('/api/me/age-attestation', { birthDate: '1990-04-04', confirmed: true });
  assert.equal(attested.status, 201, JSON.stringify(attested.body));
  await fundUser(harness.ctx, reg.user.id, balanceCents);
  return { client, userId: reg.user.id };
}

const PLAYER = { legalName: 'Payout Player', mobileMoneyNumber: '+263771234567' };
const SETTINGS = {
  supportPhone: '+263783291237', supportEmail: 'support@example.com',
  depositNotice: 'Verified during active hours', withdrawalNotice: 'Processed daily at midday',
};

test('EcoCash and InnBucks each publish their own deposit account, editable independently', async (t) => {
  const harness = await createHarness(); t.after(() => harness.close());
  const anon = harness.client();

  const initial = await anon.get('/api/payments/manual-mobile-money/config');
  assert.equal(initial.status, 200, JSON.stringify(initial.body));
  assert.equal(initial.body.providers.ecocash.operatorNumber, '+263776544035', 'EcoCash keeps its published number');
  assert.equal(initial.body.providers.innbucks.operatorNumber, '+263783291237', 'InnBucks has its own wallet');
  assert.equal(initial.body.providers.innbucks.operatorName, 'Bongani Tshuma');
  // Older clients read the single pair, so it stays and mirrors EcoCash.
  assert.equal(initial.body.operatorNumber, initial.body.providers.ecocash.operatorNumber);
  assert.equal(initial.body.operatorName, initial.body.providers.ecocash.operatorName);
  assert.equal(initial.body.freeTierDailyCap, 3);
  assert.deepEqual(initial.body.limits.ecocash, { minCents: 100, maxCents: 50_000 });
  assert.deepEqual(initial.body.limits.innbucks, { minCents: 100, maxCents: 25_000 });

  const admin = await createAdmin(harness.ctx, 'RailAdmin', 'rail-admin@example.com');
  const adminClient = harness.client(); await adminClient.login(admin.email, admin.password);

  const both = await adminClient.put('/api/admin/mobile-money/settings', {
    ...SETTINGS, operatorName: 'Tarisai Moyo', operatorNumber: '+263771111111',
    providers: { ecocash: { operatorName: 'Tarisai Moyo', operatorNumber: '+263771111111' }, innbucks: { operatorName: 'Bongani Tshuma', operatorNumber: '+263783291237' } },
  });
  assert.equal(both.status, 200, JSON.stringify(both.body));
  assert.equal(both.body.providers.ecocash.operatorName, 'Tarisai Moyo');
  assert.equal(both.body.providers.innbucks.operatorNumber, '+263783291237');
  assert.equal(both.body.operatorName, 'Tarisai Moyo', 'the legacy mirror follows EcoCash');

  // An older admin client that only knows the single pair cannot wipe InnBucks.
  const legacy = await adminClient.put('/api/admin/mobile-money/settings', {
    ...SETTINGS, operatorName: 'Legacy Operator', operatorNumber: '+263776544035',
  });
  assert.equal(legacy.status, 200, JSON.stringify(legacy.body));
  assert.equal(legacy.body.providers.ecocash.operatorName, 'Legacy Operator');
  assert.equal(legacy.body.providers.innbucks.operatorName, 'Bongani Tshuma', 'InnBucks survives a legacy save');
  assert.equal(legacy.body.providers.innbucks.operatorNumber, '+263783291237');

  const broken = await adminClient.put('/api/admin/mobile-money/settings', {
    ...SETTINGS, operatorName: 'Tarisai Moyo', operatorNumber: '+263771111111',
    providers: { ecocash: { operatorName: 'Tarisai Moyo', operatorNumber: '+263771111111' }, innbucks: { operatorName: 'Bongani Tshuma', operatorNumber: '0783291237' } },
  });
  assert.equal(broken.status, 400, 'numbers are validated per provider, not just once');

  // Test mode accepts deposit requests on either provider and stores the chosen one.
  const player = harness.client();
  const reg = await player.register('InnBucksDepositor', 'innbucks-depositor@example.com');
  await player.post('/api/auth/verify-email', { token: reg.devVerificationToken });
  const deposit = await player.post('/api/wallet/deposits/manual', {
    legalName: 'Bongani Player', mobileMoneyNumber: '+263771234567', provider: 'innbucks', amountCents: 700, approvalCode: 'INN-700-1',
  });
  assert.equal(deposit.status, 201, JSON.stringify(deposit.body));
  assert.equal(deposit.body.provider, 'innbucks');
  const stored = await harness.ctx.db.query('SELECT provider FROM deposit_requests WHERE id=$1', [deposit.body.id]);
  assert.equal(stored.rows[0].provider, 'innbucks');
});

test('the payout-quote endpoint returns the tariff in exact integer cents', async (t) => {
  const harness = await createHarness(); t.after(() => harness.close());
  const anon = harness.client();
  const quote = async (provider: string, amountCents: number) =>
    anon.get(`/api/payments/manual-mobile-money/payout-quote?provider=${provider}&amountCents=${amountCents}`);

  const ecoTwo = await quote('ecocash', 200);
  assert.equal(ecoTwo.status, 200, JSON.stringify(ecoTwo.body));
  assert.equal(ecoTwo.body.requestedCents, 200);
  assert.equal(ecoTwo.body.netSendCents, 200);
  assert.equal(ecoTwo.body.feeCents, 0);
  assert.equal(ecoTwo.body.isFreeTier, true);
  assert.equal(ecoTwo.body.providerFeeBps, 0);
  assert.equal(ecoTwo.body.imttBps, 0);

  const ecoFive = await quote('ecocash', 500);
  assert.deepEqual([ecoFive.body.netSendCents, ecoFive.body.feeCents], [500, 0], '$5.00 is the last free amount');
  const ecoJustOver = await quote('ecocash', 501);
  assert.deepEqual([ecoJustOver.body.netSendCents, ecoJustOver.body.feeCents], [484, 17]);
  assert.equal(ecoJustOver.body.isFreeTier, false);

  const ecoTwenty = await quote('ecocash', 2000);
  assert.deepEqual(
    [ecoTwenty.body.requestedCents, ecoTwenty.body.netSendCents, ecoTwenty.body.feeCents, ecoTwenty.body.providerFeeBps, ecoTwenty.body.imttBps, ecoTwenty.body.bufferCents],
    [2000, 1936, 64, 130, 200, 0],
  );

  const innTwo = await quote('innbucks', 200);
  assert.deepEqual([innTwo.body.netSendCents, innTwo.body.feeCents, innTwo.body.providerFeeBps], [198, 2, 100]);
  const innTwenty = await quote('innbucks', 2000);
  assert.deepEqual([innTwenty.body.netSendCents, innTwenty.body.feeCents, innTwenty.body.providerFeeBps], [1904, 96, 300]);

  // Bounds are the provider's published limits, not a single shared ceiling.
  assert.equal((await quote('ecocash', 50_000)).status, 200);
  assert.equal((await quote('ecocash', 50_001)).status, 400);
  assert.equal((await quote('innbucks', 25_000)).status, 200);
  assert.equal((await quote('innbucks', 25_001)).status, 400);
  assert.equal((await quote('ecocash', 99)).status, 400, 'below the $1.00 floor');
  assert.equal((await quote('ecocash', 0)).status, 400);
  assert.equal((await quote('mukuru', 2000)).status, 400, 'unknown providers are refused, not defaulted');
  const anonymous = await quote('ecocash', 200);
  assert.equal(anonymous.body.freeTierRemaining, 3, 'an anonymous quote still states the allowance');
  assert.equal(anonymous.body.minCents, 100);
  assert.equal(anonymous.body.maxCents, 50_000);
});

test('a queued payout keeps the tariff it was quoted even after the band changes', async (t) => {
  const harness = await createHarness(); t.after(() => harness.close());
  const { money } = await realMoneyService(harness);
  const player = await realPlayer(harness, 'FrozenPayout', 'frozen-payout@example.com', 10_000);

  const created = await money.requestWithdrawal(player.userId, { ...PLAYER, provider: 'ecocash', amountCents: 2000, confirmed: true });
  const snapshot = await harness.ctx.db.query(
    'SELECT net_send_cents,fee_cents,provider_fee_bps,imtt_bps,buffer_cents,is_free_tier FROM withdrawal_requests WHERE id=$1', [created.id]);
  assert.equal(Number(snapshot.rows[0].net_send_cents), 1936);
  assert.equal(Number(snapshot.rows[0].fee_cents), 64);

  const admin = await createAdmin(harness.ctx, 'TariffAdmin', 'tariff-admin@example.com');
  const adminClient = harness.client(); await adminClient.login(admin.email, admin.password);
  const rules = await adminClient.get('/api/admin/payout-fee-rules');
  assert.equal(rules.status, 200, JSON.stringify(rules.body));
  assert.equal(rules.body.items.length, 4);
  assert.equal(rules.body.freeTierDailyCap, 3);
  const standard = rules.body.items.find((rule: any) => rule.provider === 'ecocash' && rule.minCents === 501);
  assert.ok(standard, 'the EcoCash standard band is seeded');

  // Simulate the 1 January 2027 IMTT cut: 200bps -> 175bps, edited from /admin.
  const updated = await adminClient.put(`/api/admin/payout-fee-rules/${standard.id}`, { providerFeeBps: 130, imttBps: 175, bufferCents: 0 });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.equal(updated.body.imttBps, 175);
  const audit = await harness.ctx.db.query("SELECT event,payload FROM audit_events WHERE event='payout_fee_rule.updated' ORDER BY created_at DESC LIMIT 1");
  assert.equal(audit.rows.length, 1, 'the rate change is audited');
  assert.deepEqual(audit.rows[0].payload.after, { providerFeeBps: 130, imttBps: 175, bufferCents: 0 });

  const repriced = await money.payoutQuote('ecocash', 2000);
  assert.equal(repriced.netSendCents, 1940, 'floor(2000 * 10000 / 10305)');
  assert.equal(repriced.feeCents, 60);
  const untouched = await harness.ctx.db.query('SELECT net_send_cents,fee_cents FROM withdrawal_requests WHERE id=$1', [created.id]);
  assert.deepEqual([Number(untouched.rows[0].net_send_cents), Number(untouched.rows[0].fee_cents)], [1936, 64], 'history never moves');

  // Only administrators may reprice, and a buffer can never swallow the payout.
  const noAdmin = await player.client.put(`/api/admin/payout-fee-rules/${standard.id}`, { providerFeeBps: 0, imttBps: 0, bufferCents: 0 });
  assert.equal(noAdmin.status, 403);
  const greedy = await adminClient.put(`/api/admin/payout-fee-rules/${standard.id}`, { providerFeeBps: 0, imttBps: 0, bufferCents: 501 });
  assert.equal(greedy.status, 400);
  const nan = await adminClient.put(`/api/admin/payout-fee-rules/${standard.id}`, { providerFeeBps: 1.5, imttBps: 0, bufferCents: 0 });
  assert.equal(nan.status, 400, 'fractional basis points are refused');
});

test('the free tier is a per-player daily allowance, not a per-request loophole', async (t) => {
  const harness = await createHarness(); t.after(() => harness.close());
  const { money } = await realMoneyService(harness);
  const player = await realPlayer(harness, 'SplitTest', 'split-test@example.com', 5_000);

  const rows: any[] = [];
  for (let index = 0; index < 4; index += 1) {
    const row = await money.requestWithdrawal(player.userId, { ...PLAYER, provider: 'ecocash', amountCents: 200, confirmed: true });
    assert.equal(row.status, 'pending');
    rows.push({ net: row.net_send_cents, fee: row.fee_cents, free: row.is_free_tier });
  }
  // Three free sends, then the standard 3.3% band: $20 split into four $2 sends
  // still nets $19.93, not the $20.00 the free band would have paid.
  assert.deepEqual(rows.slice(0, 3).map((row) => [row.net, row.fee, row.free]), [[200, 0, true], [200, 0, true], [200, 0, true]]);
  assert.deepEqual([rows[3].net, rows[3].fee, rows[3].free], [193, 7, false]);

  const spent = await money.payoutQuote('ecocash', 200, { userId: player.userId });
  assert.equal(spent.isFreeTier, false);
  assert.equal(spent.freeTierExhausted, true);
  assert.equal(spent.freeTierRemaining, 0);
  assert.equal(spent.netSendCents, 193);

  // Another player still has the full allowance, and InnBucks has no free band
  // at all so the guarantee is EcoCash-only by design.
  const other = await realPlayer(harness, 'OtherPlayer', 'other-player@example.com', 1_000);
  const fresh = await money.payoutQuote('ecocash', 200, { userId: other.userId });
  assert.equal(fresh.freeTierRemaining, 3);
  assert.equal(fresh.isFreeTier, true);
  const innbucks = await money.payoutQuote('innbucks', 200, { userId: other.userId });
  assert.equal(innbucks.isFreeTier, false);
  assert.equal(innbucks.freeTierExhausted, false, 'InnBucks has no allowance to exhaust');

  const history = await money.history(player.userId);
  assert.equal(history.withdrawals.length, 4);
  assert.deepEqual(history.withdrawals.map((row: any) => Number(row.net_send_cents)).sort(), [193, 200, 200, 200]);
});

test('the free-tier allowance can be switched off for an operator who would rather charge every send', async (t) => {
  const { env } = await import('../../server/config/env.js');
  const harness = await createHarness(); t.after(() => harness.close());
  const { money } = await realMoneyService(harness);
  const original = env.mobileMoneyFreeTierDailyCap;
  env.mobileMoneyFreeTierDailyCap = 0;
  t.after(() => { env.mobileMoneyFreeTierDailyCap = original; });
  const player = await realPlayer(harness, 'NoAllowance', 'no-allowance@example.com', 1_000);
  const quote = await money.payoutQuote('ecocash', 200, { userId: player.userId });
  assert.equal(quote.isFreeTier, true, '0 disables the counter, leaving the published band alone');
  assert.equal(quote.freeTierRemaining, null);
  assert.equal(quote.netSendCents, 200);
});
