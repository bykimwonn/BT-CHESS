import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

/**
 * One question, asked at both doors.
 *
 * A payout can leave through the manual mobile-money queue or through a payout
 * the provider confirms on its own. The manual queue has always refused a player
 * under fair-play review; this file proves the automatic door answers the same
 * way, so a restricted player cannot simply wait for the other route.
 */

const { createHarness, makeUsers, fundUser, createStakedGame } = await import('../helpers.js');
const { fairPlayHoldFor } = await import('../../server/fairplay/holds.js');
const { PaymentService } = await import('../../server/payments/service.js');

/** A provider that always reports a completed payout, authoritatively. */
function fakeProvider(harness: any): any {
  const completed = {
    async checkStatus() {
      return {
        state: 'completed', amountCents: 1000, currency: 'USD',
        providerReference: 'FAKE-PAYOUT-1', raw: { fake: true }, authoritative: true,
      };
    },
    async initiateWithdrawal(): Promise<never> { throw new Error('not used'); },
    parseCallback(): never { throw new Error('not used'); },
  };
  const adapters: any = {
    paynow: completed, ecocash: completed, onemoney: completed, pesepay: completed,
  };
  return new PaymentService(
    harness.db, harness.ctx.ledger, harness.ctx.auth, harness.ctx.eligibility,
    harness.ctx.compliance, adapters, harness.ctx.log,
  );
}

async function pendingWithdrawal(harness: any, userId: string): Promise<string> {
  const id = crypto.randomUUID();
  await harness.db.query(
    `INSERT INTO withdrawals (id, user_id, provider, amount_cents, destination, status)
     VALUES ($1, $2, 'ecocash', 1000, '+263771234567', 'pending')`,
    [id, userId],
  );
  return id;
}

test('an automatic payout waits while the account is under fair-play review', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { whiteId } = await makeUsers(harness, 'Hold');
  await fundUser(harness.ctx, whiteId, 5_000);

  const withdrawalId = await pendingWithdrawal(harness, whiteId);

  // A clean account has nothing to answer.
  assert.equal(await fairPlayHoldFor(harness.db, whiteId), null);

  // The account is restricted for fair play — whatever its last staked game did.
  await harness.db.query(
    `INSERT INTO player_fair_play_state (user_id, status, tier, score, reason, model)
     VALUES ($1, 'restricted', 'restrict', 92, 'engine agreement on every staked win', 'integration-test')`,
    [whiteId],
  );

  const hold = await fairPlayHoldFor(harness.db, whiteId);
  assert.equal(hold?.accountHold, 'restricted');
  assert.match(String(hold?.reason), /fair-play review/i);

  // The provider says the money left. The payout still does not post.
  const outcome = await fakeProvider(harness).confirmWithdrawal(withdrawalId);
  assert.equal(outcome.changed, false, 'no money may move while the account is held');
  assert.equal(outcome.status, 'pending');
  assert.match(String(outcome.reason), /fair-play/i);

  const row = await harness.db.query('SELECT status, ledger_transaction_id FROM withdrawals WHERE id = $1', [withdrawalId]);
  assert.equal(row.rows[0].status, 'pending');
  assert.equal(row.rows[0].ledger_transaction_id, null, 'nothing was written to the ledger');

  const audited = await harness.db.query(
    `SELECT payload FROM audit_events WHERE event = 'withdrawal.held_for_fair_play' LIMIT 1`,
  );
  assert.equal(audited.rows.length, 1, 'the refusal is on the record');
  const payload = typeof audited.rows[0].payload === 'string'
    ? JSON.parse(String(audited.rows[0].payload))
    : audited.rows[0].payload;
  assert.equal(payload.accountHold, 'restricted');
});

test('a review on a staked win holds the payout without any account flag', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { whiteId, blackId } = await makeUsers(harness, 'WinReview');

  // A staked game that white wins, settled through the real service so the
  // game row looks exactly like one a player finished.
  const game = await createStakedGame(harness.ctx, whiteId, blackId, 500);
  await harness.ctx.games.resign(blackId, game.gameId);
  const finished = await harness.db.query('SELECT result, terms FROM games WHERE id = $1', [game.gameId]);
  assert.equal(finished.rows[0].result, 'white', 'white won the staked game');
  assert.ok(finished.rows[0].terms, 'the game carries its stake terms');

  await harness.db.query(
    `INSERT INTO match_reviews (id, game_id, status, reason) VALUES ($1, $2, 'open', 'reported by the opponent')`,
    [crypto.randomUUID(), game.gameId],
  );

  const hold = await fairPlayHoldFor(harness.db, whiteId);
  assert.equal(hold?.openWinReviews, 1);
  assert.equal(hold?.accountHold, null);

  // The loser of that game is not the one being held.
  assert.equal(await fairPlayHoldFor(harness.db, blackId), null);
});
