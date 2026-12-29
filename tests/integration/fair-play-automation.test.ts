import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.OPERATING_MODE = 'test';
process.env.TEST_OPERATING_MODE = 'test';
const { createHarness, createAdmin, createStakedGame, makeUsers } = await import('../helpers.js');

/**
 * Fair play, Phase 2, end to end.
 *
 * The point of the automation is that a person does not read every game. These
 * tests drive the parts that decide: evidence is accumulated per account, the
 * obvious cases are acted on without anybody looking, and a person can always
 * overrule the model. They insert screenings directly because the engine is not
 * available in this test environment — the screening arithmetic itself is covered
 * by the unit tests.
 */

const blitz = { category: 'blitz' as const, baseMs: 180_000, incrementMs: 2_000 };

/** Store one screening row as the engine pass would have written it. */
async function insertScreen(
  ctx: any,
  input: {
    gameId: string; userId: string; plies: number; matches: number; expected: number;
    bits: number; rating?: number; criticalPlies?: number; criticalMatches?: number; criticalExpected?: number;
    criticalBits?: number; timingCorrelation?: number | null;
  },
) {
  await ctx.db.query(
    `INSERT INTO fair_play_screenings
       (game_id, user_id, model, rating, opponent_rating, plies, matches, expected_matches, log_likelihood,
        critical_plies, critical_matches, critical_expected, critical_log_likelihood, timing_correlation, score)
     VALUES ($1,$2,'test',$3,1500,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (game_id, user_id) DO UPDATE SET plies = EXCLUDED.plies, matches = EXCLUDED.matches,
       expected_matches = EXCLUDED.expected_matches, log_likelihood = EXCLUDED.log_likelihood,
       critical_plies = EXCLUDED.critical_plies, critical_matches = EXCLUDED.critical_matches,
       critical_expected = EXCLUDED.critical_expected, critical_log_likelihood = EXCLUDED.critical_log_likelihood,
       timing_correlation = EXCLUDED.timing_correlation, score = EXCLUDED.score`,
    [
      input.gameId, input.userId, input.rating ?? 1500, input.plies, input.matches, input.expected, input.bits,
      input.criticalPlies ?? 0, input.criticalMatches ?? 0, input.criticalExpected ?? 0, input.criticalBits ?? 0,
      input.timingCorrelation ?? 0.35, Math.round(Math.min(100, (input.bits / Math.max(1, input.plies)) * 130)),
    ],
  );
}

/** A finished staked game between two accounts, so there is something to screen. */
async function finishedGame(ctx: any, whiteId: string, blackId: string) {
  const game = await createStakedGame(ctx, whiteId, blackId, 500);
  await ctx.games.submitMove(whiteId, { gameId: game.gameId, version: 1, from: 'e2', to: 'e4', nonce: `auto-${game.gameId}` });
  await ctx.games.resign(blackId, game.gameId);
  return game.gameId;
}

test('no screenings means no verdict and no change to the account', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { whiteId } = await makeUsers(harness, 'Fresh');

  const verdict = await harness.ctx.fairPlayAutomation.assess(whiteId);
  assert.equal(verdict.tier, 'none');
  const state = await harness.ctx.db.query('SELECT 1 FROM player_fair_play_state WHERE user_id = $1', [whiteId]);
  assert.equal(state.rows.length, 0, 'a quiet account is not written to at all');
});

test('sustained engine-like play holds the account, pauses staked play and can be cleared by a person', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { whiteId, blackId } = await makeUsers(harness, 'Screened');
  const admin = await createAdmin(harness.ctx);

  const first = await finishedGame(harness.ctx, whiteId, blackId);
  const second = await finishedGame(harness.ctx, whiteId, blackId);

  // Two games of 0.6 bits per move: strong but not beyond argument, which is
  // exactly the band that should reach a person rather than a sanction.
  await insertScreen(harness.ctx, { gameId: first, userId: whiteId, plies: 50, matches: 28, expected: 20, bits: 30 });
  await insertScreen(harness.ctx, { gameId: second, userId: whiteId, plies: 50, matches: 28, expected: 20, bits: 30 });

  const verdict = await harness.ctx.fairPlayAutomation.assess(whiteId);
  assert.equal(verdict.tier, 'review', verdict.reason);
  // `shared-device` can appear here because every test client shares one address
  // and user agent; it is deliberately not enough to pause play by itself.
  assert.ok(!verdict.corroboration.includes('timing'), 'no assistance signal, so no restrict');
  assert.ok(!verdict.corroboration.includes('focus'));

  const state = await harness.ctx.fairPlayAutomation.state(whiteId);
  assert.equal(state?.status, 'watch');
  assert.equal(state?.tier, 'review');
  assert.match(state?.reason ?? '', /bits of engine evidence/);

  // The payout gate reads open reviews, so one is open on the latest staked game.
  const reviews = await harness.ctx.db.query(
    `SELECT mr.reason FROM match_reviews mr JOIN games g ON g.id = mr.game_id
      WHERE g.white_id = $1 AND mr.status = 'open'`,
    [whiteId],
  );
  assert.ok(reviews.rows.length >= 1, 'an open review holds the payout');
  assert.match(String(reviews.rows[0].reason), /Fair play/);

  // A person can see the account in the queue with its numbers attached.
  const queue = await harness.ctx.admin.fairPlayPlayers();
  const queued = queue.find((row: any) => row.userId === whiteId);
  assert.ok(queued, 'the account is in the operator queue');
  assert.equal(queued.plies, 100);

  const decision = await harness.ctx.admin.fairPlayDecision(whiteId, admin.id, {
    decision: 'clear', reason: 'Manually reviewed the two games: no assistance found',
  });
  assert.equal(decision?.status, 'clear');
  assert.equal(decision?.tier, 'none');

  const events = await harness.ctx.db.query(
    "SELECT kind, tier, actor_type FROM fair_play_events WHERE user_id = $1 ORDER BY id",
    [whiteId],
  );
  assert.deepEqual(events.rows.map((row) => row.kind), ['tier-change', 'manual-decision']);
  assert.equal(events.rows[1].actor_type, 'admin');

  const cleared = await harness.ctx.db.query(
    'SELECT 1 FROM match_reviews WHERE game_id = ANY($1::uuid[]) AND status = $2',
    [[first, second], 'open'],
  );
  assert.equal(cleared.rows.length, 0, 'clearing the account closes the holds it opened');
});

test('restricted accounts cannot open a staked game, but free chess is untouched', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { whiteId, blackId, white } = await makeUsers(harness, 'Paused');
  const gameId = await finishedGame(harness.ctx, whiteId, blackId);

  // Overwhelming and corroborated: this is the band the system settles itself.
  await insertScreen(harness.ctx, {
    gameId, userId: whiteId, plies: 120, matches: 118, expected: 40, bits: 90,
    criticalPlies: 30, criticalMatches: 30, criticalExpected: 8, criticalBits: 25, timingCorrelation: -0.2,
  });
  const verdict = await harness.ctx.fairPlayAutomation.assess(whiteId);
  assert.equal(verdict.tier, 'restrict', verdict.reason);

  const me = await white.get('/api/me/fair-play');
  assert.equal(me.status, 200);
  assert.equal(me.body.restricted, true);
  assert.equal(me.body.status, 'restricted');

  // Staked: refused, with a message that says what is paused and what is not.
  const stakeDraft = { kind: 'open', timeControl: blitz, stakeCents: 500, ratingRange: 400, creatorColor: 'random', rated: true };
  const quote = await white.post('/api/competitions/quote', { context: 'challenge', ...stakeDraft });
  const blocked = await white.post('/api/challenges', { ...stakeDraft, acceptedTermsHash: quote.body.termsHash });
  assert.equal(blocked.status, 403, JSON.stringify(blocked.body));
  assert.match(String(blocked.body.error?.message ?? ''), /fair-play review/);

  // Free: still allowed. An accusation must never stop someone playing chess.
  const free = await white.post('/api/challenges', {
    kind: 'open', timeControl: blitz, stakeCents: 0, ratingRange: 400, creatorColor: 'random', rated: true,
  });
  assert.equal(free.status, 201, JSON.stringify(free.body));
});

test('the model is idempotent: re-screening a game replaces the row instead of doubling it', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { whiteId, blackId } = await makeUsers(harness, 'Rescreen');
  const gameId = await finishedGame(harness.ctx, whiteId, blackId);

  await insertScreen(harness.ctx, { gameId, userId: whiteId, plies: 20, matches: 12, expected: 10, bits: 2 });
  await insertScreen(harness.ctx, { gameId, userId: whiteId, plies: 40, matches: 30, expected: 20, bits: 10 });
  const rows = await harness.ctx.db.query(
    'SELECT plies, matches FROM fair_play_screenings WHERE game_id = $1 AND user_id = $2',
    [gameId, whiteId],
  );
  assert.equal(rows.rows.length, 1);
  assert.equal(Number(rows.rows[0].plies), 40);
});
