import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.OPERATING_MODE = 'test';
process.env.TEST_OPERATING_MODE = 'test';
process.env.MOBILE_MONEY_MANUAL_ENABLED = 'true';
const { createHarness, createAdmin, createStakedGame, fundUser, makeUsers } = await import('../helpers.js');

/**
 * Fair play across the wire: telemetry from a live game, a player's report on a
 * finished one, and the payout hold that follows. None of it sanctions anybody —
 * the most a signal can do is put a staked win in front of an administrator.
 */

const telemetry = (client: any, gameId: string, events: unknown[]) =>
  client.post(`/api/games/${gameId}/fair-play/telemetry`, { events });

test('live staked telemetry is batched, attributed to the turn it happened on, and ignored once the game ends', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { whiteId, blackId, white } = await makeUsers(harness, 'Focus');
  const { gameId } = await createStakedGame(harness.ctx, whiteId, blackId, 1_000);

  // It is white's turn with no moves played.
  const accepted = await telemetry(white, gameId, [
    { type: 'visibility_hidden', atPly: 0 }, { type: 'visibility_visible', durationMs: 30_000 },
    { type: 'window_blur', atPly: 0 }, { type: 'window_focus', durationMs: 12_000 },
    { type: 'viewport_resize', detail: { significant: true, hasFocusedInput: false } },
    { type: 'viewport_resize', detail: { significant: true, hasFocusedInput: true } },
    { type: 'copy_attempt' },
  ]);
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  assert.equal(accepted.body.accepted, 6, 'the mobile-keyboard resize is not counted');

  const stored = await harness.ctx.db.query(
    "SELECT score, detail FROM fair_play_signals WHERE game_id=$1 AND user_id=$2 AND kind='focus_telemetry'",
    [gameId, whiteId],
  );
  assert.equal(stored.rows.length, 1, 'batches merge into a single signal row');
  assert.equal(Number(stored.rows[0].detail.awayEvents), 2);
  assert.equal(Number(stored.rows[0].detail.turnSyncedSwitches), 2, 'both away spans began on white\u2019s own turn');
  assert.equal(Number(stored.rows[0].detail.splitScreenFlags), 1);
  assert.equal(Number(stored.rows[0].detail.copyAttempts), 1);
  assert.equal(Number(stored.rows[0].detail.awayMs), 42_000, 'both spans carry the time the player was away');

  // A sub-second flicker is dropped by the client and cannot inflate the count.
  const flicker = await telemetry(white, gameId, []);
  assert.equal(flicker.body.ignored, 'empty');

  // A spectator's tab has nothing to do with the game.
  const spectator = harness.client();
  await spectator.register('FocusWatcher', 'focus-watcher@example.com');
  const ignored = await telemetry(spectator, gameId, [{ type: 'visibility_hidden' }]);
  assert.equal(ignored.body.accepted, 0);
  assert.equal(ignored.body.ignored, 'not-a-player');

  // A late batch from a buffered client is dropped, never scored.
  await harness.ctx.games.resign(blackId, gameId);
  const late = await telemetry(white, gameId, [{ type: 'visibility_hidden' }]);
  assert.equal(late.body.ignored, 'finished');
  assert.equal(Number((await harness.ctx.db.query(
    "SELECT detail FROM fair_play_signals WHERE game_id=$1 AND user_id=$2 AND kind='focus_telemetry'",
    [gameId, whiteId],
  )).rows[0].detail.awayEvents), 2, 'nothing is added after the result');
});

test('a report needs a finished game, is limited to the players, and is accepted once', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { whiteId, blackId, white, black } = await makeUsers(harness, 'Report');
  const { gameId } = await createStakedGame(harness.ctx, whiteId, blackId, 1_000);

  const early = await black.post(`/api/games/${gameId}/report`, { reason: 'engine-use' });
  assert.equal(early.status, 400, 'a live game cannot be reported');

  const outsider = harness.client();
  await outsider.register('ReportOutsider', 'report-outsider@example.com');
  await harness.ctx.games.resign(blackId, gameId);
  const notPlayer = await outsider.post(`/api/games/${gameId}/report`, { reason: 'abuse' });
  assert.equal(notPlayer.status, 403);

  const first = await white.post(`/api/games/${gameId}/report`, { reason: 'engine-use', note: 'clock never moved.' });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.ok(first.body.reviewId);

  // One report per player per game, and the second attempt says so plainly.
  const duplicate = await white.post(`/api/games/${gameId}/report`, { reason: 'other' });
  assert.equal(duplicate.status, 409, JSON.stringify(duplicate.body));
  assert.match(String(duplicate.body.error?.message ?? ''), /already reported/i);

  // The other player may still report, and it lands on the same open review.
  const second = await black.post(`/api/games/${gameId}/report`, { reason: 'other', note: 'slow play.' });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.equal(second.body.reviewId, first.body.reviewId, 'one review per game');
  const reviews = await harness.ctx.db.query('SELECT reason FROM match_reviews WHERE game_id=$1', [gameId]);
  assert.equal(reviews.rows.length, 1);
  assert.match(String(reviews.rows[0].reason), /engine use/i);
  assert.match(String(reviews.rows[0].reason), /Other/i);
  assert.match(String(reviews.rows[0].reason), /slow play/i);

  const state = await white.get(`/api/games/${gameId}/report`);
  assert.equal(state.status, 200);
  assert.equal(state.body.participant, true);
  assert.equal(state.body.reported, true);
  assert.equal(state.body.reviewOpen, true);
  const outsiderView = await outsider.get(`/api/games/${gameId}/report`);
  assert.equal(outsiderView.body.participant, false, 'nothing is exposed to a third party');
});

test('an open review on a staked win holds the payout until an administrator confirms it', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { ManualMobileMoneyService } = await import('../../server/payments/manual.js');
  const { EligibilityService } = await import('../../server/eligibility/service.js');
  const real = {
    ...harness.ctx.compliance, realMoneyEnabled: true, competitionsEnabled: true,
    blockers: [] as string[], testMode: false,
  };
  const eligibility = new EligibilityService(harness.db, real, harness.ctx.log);
  const money = new ManualMobileMoneyService(
    harness.db, harness.ctx.ledger, real, eligibility, harness.ctx.auth, harness.ctx.fairPlay,
  );

  // A withdrawal needs a verified adult, so these players are registered properly.
  const white = harness.client();
  const whiteReg = await white.register('HoldWhite', 'hold-white@example.com');
  await white.post('/api/auth/verify-email', { token: whiteReg.devVerificationToken });
  await white.post('/api/me/age-attestation', { birthDate: '1990-04-04', confirmed: true });
  const black = harness.client();
  const blackReg = await black.register('HoldBlack', 'hold-black@example.com');
  const whiteId = whiteReg.user.id;
  const blackId = blackReg.user.id;
  const { gameId } = await createStakedGame(harness.ctx, whiteId, blackId, 1_000);
  await harness.ctx.games.resign(blackId, gameId); // white wins the stake

  const details = { legalName: 'Hold Player', mobileMoneyNumber: '+263771234567', provider: 'ecocash' as const };
  const patched = await white.patch('/api/me/mobile-money', details);
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  await fundUser(harness.ctx, whiteId, 5_000);

  const withdrawal = await money.requestWithdrawal(whiteId, { ...details, amountCents: 1_000, confirmed: true });
  const admin = await createAdmin(harness.ctx, 'HoldAdmin', 'hold-admin@example.com');

  // No review yet: nothing stands in the way of a payout.
  let queued = await money.queue();
  assert.equal(Number(queued.withdrawals.find((row: any) => String(row.id) === String(withdrawal.id))?.fair_play_holds), 0);

  const reported = await white.post(`/api/games/${gameId}/report`, { reason: 'engine-use' });
  assert.equal(reported.status, 201, JSON.stringify(reported.body));

  queued = await money.queue();
  assert.equal(Number(queued.withdrawals.find((row: any) => String(row.id) === String(withdrawal.id))?.fair_play_holds), 1,
    'the queue carries the hold count so the operator sees it inline');

  await assert.rejects(
    () => money.markWithdrawalPaid(admin.id, String(withdrawal.id), 'sent and recorded', 'PP261228.C48219'),
    /fair-play review/i,
  );
  assert.equal((await harness.ctx.db.query('SELECT status FROM withdrawal_requests WHERE id=$1', [withdrawal.id])).rows[0].status, 'pending');

  // The administrator looks at it and deliberately releases the hold.
  await money.markWithdrawalPaid(admin.id, String(withdrawal.id), 'reviewed: opening theory', 'PP261228.C48219', { confirmFairPlay: true });
  const paid = await harness.ctx.db.query('SELECT status FROM withdrawal_requests WHERE id=$1', [withdrawal.id]);
  assert.equal(paid.rows[0].status, 'paid');
  const review = await harness.ctx.db.query(
    "SELECT status FROM match_reviews WHERE game_id=$1 AND status IN ('open','reviewing')", [gameId],
  );
  assert.equal(review.rows.length, 1, 'paying never closes the review on its own');
  const audit = await harness.ctx.db.query(
    "SELECT payload FROM audit_events WHERE event='manual_withdrawal.paid' ORDER BY created_at DESC LIMIT 1",
  );
  assert.equal(Number(audit.rows[0].payload.fairPlayHolds), 1);
  assert.equal(audit.rows[0].payload.fairPlayOverride, true);
});

test('a free game with a review never blocks anything', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { whiteId, blackId, white, black } = await makeUsers(harness, 'FreePlay');
  const { gameId } = await harness.ctx.games.createGame({
    whiteId, blackId, mode: 'free',
    timeControl: { category: 'blitz', baseMs: 180_000, incrementMs: 0 },
  });
  await harness.ctx.games.resign(blackId, gameId);
  await white.post(`/api/games/${gameId}/report`, { reason: 'abuse' });
  const holds = await harness.ctx.fairPlay.openStakedWinReviews(blackId);
  assert.equal(holds.length, 0, 'a free game is never a payout hold');
  assert.equal((await harness.ctx.fairPlay.openStakedWinReviews(whiteId)).length, 0, 'nor is the loser of a staked game held');
});
