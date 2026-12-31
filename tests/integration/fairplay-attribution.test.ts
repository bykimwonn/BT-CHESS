import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.OPERATING_MODE = 'test';
process.env.TEST_OPERATING_MODE = 'test';

const { createHarness, createStakedGame, makeUsers, createAdmin, fundUser } = await import('../helpers.js');

/**
 * Two fair-play bugs that both ended in the wrong answer about a person:
 *
 * 1. An away span was attributed to the turn the batch arrived on, not the turn
 *    it happened on. A player who left on their own move and moved immediately
 *    on return looked innocent, because by the time the batch landed it was the
 *    opponent's turn.
 * 2. A payout hold depended on the player's most recent *win*. A player on a
 *    losing run could be under review and still be paid.
 */

const telemetry = (client: any, gameId: string, events: unknown[]) =>
  client.post(`/api/games/${gameId}/fair-play/telemetry`, { events });

const stored = async (harness: any, gameId: string, userId: string) => {
  const result = await harness.db.query(
    "SELECT detail FROM fair_play_signals WHERE game_id=$1 AND user_id=$2 AND kind='focus_telemetry'",
    [gameId, userId],
  );
  return result.rows[0]?.detail ?? null;
};

test('a delayed batch is attributed to the ply the switch happened on', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { whiteId, blackId, white } = await makeUsers(harness, 'Batch');
  const { gameId } = await createStakedGame(harness.ctx, whiteId, blackId, 1_000);

  // White leaves the tab while it is white's turn, then plays. The batch is only
  // flushed afterwards, when it is black's turn — the old code read that moment
  // and decided the switch was not turn-synced.
  await harness.ctx.games.submitMove(whiteId, {
    gameId, version: 1, from: 'e2', to: 'e4', nonce: 'attribution-nonce-0001',
  });

  const before = await harness.ctx.db.query('SELECT COUNT(*)::int AS n FROM moves WHERE game_id=$1', [gameId]);
  assert.equal(Number(before.rows[0].n), 1, 'the move is on the board, so it is black to move');

  const delayed = await telemetry(white, gameId, [
    { type: 'visibility_hidden', atPly: 0 },
    { type: 'visibility_visible', durationMs: 8_000 },
  ]);
  assert.equal(delayed.status, 202, JSON.stringify(delayed.body));
  assert.equal(delayed.body.accepted, 2);

  let detail = await stored(harness, gameId, whiteId);
  assert.equal(Number(detail.awayEvents), 1);
  assert.equal(Number(detail.turnSyncedSwitches), 1,
    'the span began on white\u2019s own turn, and that is what counts');

  // A ply the game has not reached cannot be claimed by a browser: the stamp is
  // ignored and the current turn decides instead (black's turn, so not counted).
  const impossible = await telemetry(white, gameId, [
    { type: 'window_blur', atPly: 99 },
    { type: 'window_focus', durationMs: 4_000 },
  ]);
  assert.equal(impossible.status, 202, JSON.stringify(impossible.body));
  detail = await stored(harness, gameId, whiteId);
  assert.equal(Number(detail.awayEvents), 2);
  assert.equal(Number(detail.turnSyncedSwitches), 1, 'the impossible stamp is not trusted');

  // A signed-in spectator's batch is acknowledged and dropped: the endpoint never
  // becomes a way to probe a game the caller is not playing. A signed-out caller
  // does not get that far at all.
  const spectator = harness.client();
  await spectator.register('WatchingBriefly', 'watching-briefly@example.com');
  const dropped = await telemetry(spectator, gameId, [{ type: 'visibility_hidden', atPly: 0 }]);
  assert.equal(dropped.status, 202);
  assert.equal(dropped.body.ignored, 'not-a-player');
  const anonymous = await harness.client().post(`/api/games/${gameId}/fair-play/telemetry`, {
    events: [{ type: 'visibility_hidden', atPly: 0 }],
  });
  assert.equal(anonymous.status, 401, 'telemetry needs an account');
});

test('a reviewed player whose latest staked game was a loss still has the payout held', async (t) => {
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

  const white = harness.client();
  const whiteReg = await white.register('LoseWhite', 'lose-white@example.com');
  await white.post('/api/auth/verify-email', { token: whiteReg.devVerificationToken });
  await white.post('/api/me/age-attestation', { birthDate: '1990-04-04', confirmed: true });
  const black = harness.client();
  const blackReg = await black.register('LoseBlack', 'lose-black@example.com');
  const whiteId = whiteReg.user.id;
  const blackId = blackReg.user.id;

  // White loses a staked game: the latest staked result is a loss, not a win.
  const { gameId } = await createStakedGame(harness.ctx, whiteId, blackId, 1_000);
  await harness.ctx.games.resign(whiteId, gameId);

  // The account is restricted by the fair-play state, with no review row on a
  // winning game — exactly the situation the old check missed.
  await harness.db.query(
    `INSERT INTO player_fair_play_state (user_id, status, tier, score, screenings, plies, log_likelihood, signals, reason)
     VALUES ($1,'restricted','restrict',80,3,120,0.4,'{}'::jsonb,'Automated screening: engine-like accuracy')
     ON CONFLICT (user_id) DO UPDATE SET status='restricted', tier='restrict'`,
    [whiteId],
  );

  const details = { legalName: 'Lose Player', mobileMoneyNumber: '+263771234567', provider: 'ecocash' as const };
  assert.equal((await white.patch('/api/me/mobile-money', details)).status, 200);
  await fundUser(harness.ctx, whiteId, 5_000);
  const withdrawal = await money.requestWithdrawal(whiteId, { ...details, amountCents: 1_000, confirmed: true });

  const queued = await money.queue();
  assert.equal(
    Number(queued.withdrawals.find((row: any) => String(row.id) === String(withdrawal.id))?.fair_play_holds),
    1,
    'the queue shows the account-level hold even with a losing record',
  );

  const admin = await createAdmin(harness.ctx, 'HoldAdmin2', 'hold-admin-2@example.com');
  await assert.rejects(
    () => money.markWithdrawalPaid(admin.id, String(withdrawal.id), 'sent and recorded', 'PP261228.C48220'),
    /fair play|fair-play/i,
  );
  const row = await harness.db.query('SELECT status FROM withdrawal_requests WHERE id=$1', [withdrawal.id]);
  assert.equal(row.rows[0].status, 'pending', 'nothing left the platform while the account is restricted');

  // The administrator looks at it and deliberately releases the hold.
  await money.markWithdrawalPaid(admin.id, String(withdrawal.id), 'reviewed: over-the-board play', 'PP261228.C48220', { confirmFairPlay: true });
  const paid = await harness.db.query('SELECT status FROM withdrawal_requests WHERE id=$1', [withdrawal.id]);
  assert.equal(paid.rows[0].status, 'paid');
  const audit = await harness.db.query(
    "SELECT payload FROM audit_events WHERE event='manual_withdrawal.paid' ORDER BY created_at DESC LIMIT 1",
  );
  assert.equal(audit.rows[0].payload.fairPlayAccountHold, 'restricted');
  assert.equal(audit.rows[0].payload.fairPlayOverride, true);
});

test('a clean account with no reviews is paid without a hold', async (t) => {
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
  const player = harness.client();
  const registered = await player.register('CleanPlayer', 'clean-player@example.com');
  await player.post('/api/auth/verify-email', { token: registered.devVerificationToken });
  await player.post('/api/me/age-attestation', { birthDate: '1990-04-04', confirmed: true });
  const details = { legalName: 'Clean Player', mobileMoneyNumber: '+263771234567', provider: 'ecocash' as const };
  assert.equal((await player.patch('/api/me/mobile-money', details)).status, 200);
  await fundUser(harness.ctx, registered.user.id, 5_000);
  const withdrawal = await money.requestWithdrawal(registered.user.id, { ...details, amountCents: 1_000, confirmed: true });
  const admin = await createAdmin(harness.ctx, 'CleanAdmin', 'clean-admin@example.com');
  await money.markWithdrawalPaid(admin.id, String(withdrawal.id), 'sent and recorded', 'PP261228.C48221');
  const paid = await harness.db.query('SELECT status FROM withdrawal_requests WHERE id=$1', [withdrawal.id]);
  assert.equal(paid.rows[0].status, 'paid', 'a clean account is not slowed down by the new hold');
});

test('an automatic hold lands on the latest staked win, and falls back to any staked game otherwise', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { whiteId, blackId } = await makeUsers(harness, 'Prefer');

  const finishGame = async (whiteWins: boolean) => {
    const game = await createStakedGame(harness.ctx, whiteId, blackId, 500);
    if (whiteWins) await harness.ctx.games.resign(blackId, game.gameId);
    else await harness.ctx.games.resign(whiteId, game.gameId);
    return game.gameId;
  };

  // The win is older; the loss is the most recent game. The hold must still land
  // on the win, because that is where money moved to the player.
  const win = await finishGame(true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const loss = await finishGame(false);

  await harness.db.query(
    `INSERT INTO fair_play_screenings
       (game_id, user_id, model, rating, opponent_rating, plies, matches, expected_matches, log_likelihood,
        critical_plies, critical_matches, critical_expected, critical_log_likelihood, timing_correlation, score)
     VALUES ($1,$2,'test',1500,1500,50,28,20,30,0,0,0,0,0.35,73)`,
    [win, whiteId],
  );
  await harness.db.query(
    `INSERT INTO fair_play_screenings
       (game_id, user_id, model, rating, opponent_rating, plies, matches, expected_matches, log_likelihood,
        critical_plies, critical_matches, critical_expected, critical_log_likelihood, timing_correlation, score)
     VALUES ($1,$2,'test',1500,1500,50,28,20,30,0,0,0,0,0.35,73)`,
    [loss, whiteId],
  );

  const verdict = await harness.ctx.fairPlayAutomation.assess(whiteId);
  assert.equal(verdict.tier, 'review', verdict.reason);
  const review = await harness.db.query(
    `SELECT game_id FROM match_reviews WHERE status = 'open' AND game_id = ANY($1::uuid[])`,
    [[win, loss]],
  );
  assert.equal(review.rows.length, 1);
  assert.equal(String(review.rows[0].game_id), win, 'the hold sits on the staked win, not the more recent loss');

  // A player with no staked win at all still gets a review, so the account-level
  // hold exists even on a losing run.
  const { whiteId: loserId } = await makeUsers(harness, 'OnlyLosses');
  const onlyLoss = await createStakedGame(harness.ctx, loserId, blackId, 500);
  await harness.ctx.games.resign(loserId, onlyLoss.gameId);
  await harness.db.query(
    `INSERT INTO fair_play_screenings
       (game_id, user_id, model, rating, opponent_rating, plies, matches, expected_matches, log_likelihood,
        critical_plies, critical_matches, critical_expected, critical_log_likelihood, timing_correlation, score)
     VALUES ($1,$2,'test',1500,1500,50,28,20,30,0,0,0,0,0.35,73)`,
    [onlyLoss.gameId, loserId],
  );
  const loserVerdict = await harness.ctx.fairPlayAutomation.assess(loserId);
  assert.equal(loserVerdict.tier, 'review', loserVerdict.reason);
  const loserReview = await harness.db.query(
    `SELECT game_id FROM match_reviews WHERE status = 'open' AND game_id = $1`, [onlyLoss.gameId],
  );
  assert.equal(loserReview.rows.length, 1, 'a losing run still produces a review');
});
