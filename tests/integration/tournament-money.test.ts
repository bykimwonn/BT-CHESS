/**
 * Tournament money, end to end.
 *
 * Both money shapes are OFF by default; this file opts in at the top, before the
 * server modules read their configuration. The companion file
 * `tournament-money-defaults.test.ts` proves the default is still off.
 */
process.env.TOURNAMENT_STAKED_ENABLED = 'true';
process.env.TOURNAMENT_SPONSORED_ENABLED = 'true';
process.env.ID_HASH_SECRET = 'integration-test-id-hash-secret-0123456789';

const { createHarness, makeUsers, createAdmin, fundUser } = await import('../helpers.js');
const { test } = await import('node:test');
const crypto = await import('node:crypto');
const assert = (await import('node:assert/strict')).default;

const BLITZ = { category: 'blitz' as const, baseMs: 180_000, incrementMs: 2_000 };

/** A 1x1 JPEG is enough: the service sniffs the bytes and never decodes them. */
const JPEG = `data:image/jpeg;base64,${Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]).toString('base64')}`;

async function verifiedPlayer(harness: any, admin: { id: string }, client: any, idNumber: string): Promise<string> {
  const username = client.currentUser?.id;
  void username;
  return idNumber;
}

test('sponsored tournament: money in, prizes out, and nothing invented', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const admin = await createAdmin(harness.ctx, 'TournamentAdmin', 'tournament-admin@example.com');
  const { whiteId, blackId, white, black } = await makeUsers(harness, 'Trophy');

  // Identity first: a money tournament asks for it, free chess never does.
  for (const [userId, number] of [[whiteId, '63-111111-A-11'], [blackId, '63-222222-B-22']] as const) {
    await harness.ctx.nationalId.submit(userId, { image: JPEG, idNumber: number });
  }
  const pending = await harness.ctx.nationalId.pending();
  assert.equal(pending.length, 2);
  for (const item of pending) {
    await harness.ctx.nationalId.decide(admin.id, item.id, 'approve', 'Document matches the account holder');
  }
  assert.equal(await harness.ctx.nationalId.isApproved(whiteId), true);
  // The image is gone once a person has decided.
  const stored = await harness.db.query('SELECT storage_key, image_deleted_at FROM national_id_verifications WHERE user_id = $1', [whiteId]);
  assert.equal(stored.rows[0].storage_key, null);
  assert.ok(stored.rows[0].image_deleted_at);

  const tournament = await harness.ctx.tournaments.create(admin.id, {
    name: 'Sponsor Cup', timeControl: BLITZ, maxPlayers: 8, format: 'swiss', totalRounds: 1,
    isSponsored: true, sponsorTotalCents: 10_000,
    prizes: [
      { position: 1, kind: 'percent', value: 6_000 },
      { position: 2, kind: 'percent', value: 4_000 },
    ],
  });
  assert.equal(tournament.money, 'sponsored');
  assert.equal(tournament.status, 'registration');
  assert.deepEqual(tournament.prizes.map((prize) => prize.cents), [6_000, 4_000]);
  assert.deepEqual(tournament.prizes.map((prize) => prize.status), [null, null]);

  // Money must be in hand and confirmed before a sponsored event can start.
  const fund = await harness.ctx.tournamentMoney.recordSponsorFund(admin.id, tournament.id, {
    sponsorName: 'Harare Chess Trust', fundingSource: 'bank_transfer', amountCents: 10_000,
    reference: 'BANK-REF-8842', confirm: true,
  });
  await harness.ctx.tournaments.join(whiteId, tournament.id);
  await harness.ctx.tournaments.join(blackId, tournament.id);
  await assert.rejects(
    () => harness.ctx.tournaments.start(admin.id, tournament.id),
    /Sponsor funds must be received, confirmed and locked/,
  );

  // The advertised pool cannot exceed confirmed money.
  const confirmed = await harness.ctx.tournamentMoney.confirmSponsorFund(admin.id, String(fund.id));
  assert.equal(confirmed.status, 'confirmed');
  const locked = await harness.ctx.tournamentMoney.lockSponsorFunds(admin.id, tournament.id);
  assert.equal(locked.lockedCents, 10_000);

  const started = await harness.ctx.tournaments.start(admin.id, tournament.id);
  assert.equal(started.pairings.length, 1);
  const gameId = String(started.pairings[0].gameId);
  // Colours are the server's decision, so the test reads them back.
  const boardWhite = String(started.pairings[0].whiteId);
  const boardBlack = String(started.pairings[0].blackId);
  // A sponsored board costs the players nothing.
  const gameRow = await harness.db.query('SELECT terms, mode FROM games WHERE id = $1', [gameId]);
  assert.equal(gameRow.rows[0].terms, null);
  const whiteWalletBefore = await harness.ctx.ledger.walletView(whiteId);
  assert.equal(whiteWalletBefore.reservedCents, 0);

  await harness.ctx.games.submitMove(boardWhite, { gameId, version: 1, from: 'e2', to: 'e4', nonce: 'sponsor-1' });
  await harness.ctx.games.resign(boardBlack, gameId);

  const scored = await harness.db.query(
    'SELECT user_id, points FROM tournament_entries WHERE tournament_id = $1 ORDER BY points DESC', [tournament.id],
  );
  assert.equal(Number(scored.rows[0].points), 2);
  assert.equal(String(scored.rows[0].user_id), boardWhite);
  assert.equal(Number(scored.rows[1].points), 0);

  const finished = await harness.ctx.tournaments.finish(admin.id, tournament.id);
  assert.equal(finished.prizes, 2);
  const prizes = await harness.db.query(
    'SELECT * FROM tournament_prizes WHERE tournament_id = $1 ORDER BY position', [tournament.id],
  );
  assert.deepEqual(prizes.rows.map((row) => String(row.status)), ['eligible', 'eligible']);
  assert.deepEqual(prizes.rows.map((row) => Number(row.cents)), [6_000, 4_000]);

  const winnerId = String(prizes.rows[0].user_id);
  const before = await harness.ctx.ledger.walletView(winnerId);
  await harness.ctx.tournamentMoney.payPrize(String(prizes.rows[0].id), admin.id);
  const after = await harness.ctx.ledger.walletView(winnerId);
  assert.equal(after.availableCents - before.availableCents, 6_000);

  // Paying twice must not pay twice.
  const paidAgain = await harness.ctx.tournamentMoney.payPrize(String(prizes.rows[0].id), admin.id);
  assert.equal(String(paidAgain.status), 'paid');
  const settled = await harness.ctx.ledger.walletView(winnerId);
  assert.equal(settled.availableCents, after.availableCents);

  // The whole ledger still sums to zero: no money was created.
  // Every entry in the double-entry journal must net to zero: no money created.
  const sums = await harness.db.query(
    'SELECT COALESCE(SUM(amount_cents), 0)::bigint AS total FROM ledger_entries', [],
  );
  assert.equal(Number(sums.rows[0].total), 0);

  const view = await harness.ctx.tournaments.get(tournament.id);
  assert.equal(view.tournament.status, 'finished');
  assert.deepEqual(view.tournament.prizes.map((prize) => prize.status), ['paid', 'eligible']);

  const reconcile = await harness.ctx.tournamentMoney.reconcile();
  assert.deepEqual(reconcile.discrepancies, []);
  assert.equal(reconcile.prizesPaidCents, 6_000);

  // Neither player ever entered a stake.
  assert.equal((await harness.ctx.ledger.walletView(blackId)).reservedCents, 0);
  void white; void black;
});

test('staked tournament: each board escrows through the existing ledger', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const admin = await createAdmin(harness.ctx, 'StakeAdmin', 'stake-admin@example.com');
  const { whiteId, blackId } = await makeUsers(harness, 'Gauntlet');
  for (const [userId, number] of [[whiteId, '63-333333-C-33'], [blackId, '63-444444-D-44']] as const) {
    await harness.ctx.nationalId.submit(userId, { image: JPEG, idNumber: number });
  }
  for (const item of await harness.ctx.nationalId.pending()) {
    await harness.ctx.nationalId.decide(admin.id, item.id, 'approve', 'Document matches the account holder');
  }
  await fundUser(harness.ctx, whiteId, 1_000);
  await fundUser(harness.ctx, blackId, 1_000);

  const tournament = await harness.ctx.tournaments.create(admin.id, {
    name: 'Stake Cup', timeControl: BLITZ, maxPlayers: 4, format: 'arena', totalRounds: 1,
    stakeCents: 200, minEntryCents: 200,
  });
  assert.equal(tournament.money, 'staked');
  assert.equal(tournament.allowBerserk, false);

  const eligibility = await harness.ctx.tournaments.eligibilityFor(whiteId, tournament.id);
  assert.equal(eligibility.eligible, true);
  assert.equal(eligibility.availableCents, 1_000);
  assert.equal(eligibility.minEntryCents, 200);

  await harness.ctx.tournaments.join(whiteId, tournament.id);
  await harness.ctx.tournaments.join(blackId, tournament.id);
  const started = await harness.ctx.tournaments.start(admin.id, tournament.id);
  const gameId = String(started.pairings[0].gameId);
  const boardWhite = String(started.pairings[0].whiteId);
  const boardBlack = String(started.pairings[0].blackId);

  // Registration is free; the board is what escrows.
  for (const userId of [whiteId, blackId]) {
    const wallet = await harness.ctx.ledger.walletView(userId);
    assert.equal(wallet.availableCents, 800);
    assert.equal(wallet.reservedCents, 200);
  }

  await harness.ctx.games.submitMove(boardWhite, { gameId, version: 1, from: 'd2', to: 'd4', nonce: 'stake-1' });
  await harness.ctx.games.resign(boardBlack, gameId);

  const settlement = await harness.ctx.settlement.getForGame(gameId);
  assert.equal(settlement.status, 'posted');
  const winner = await harness.ctx.ledger.walletView(boardWhite);
  const loser = await harness.ctx.ledger.walletView(boardBlack);
  assert.equal(loser.reservedCents, 0);
  assert.equal(winner.reservedCents, 0);
  assert.equal(loser.availableCents, 800);
  // Pot 400 cents, platform fee from the configured rate, the rest to the winner.
  assert.ok(winner.availableCents > 800);
  assert.equal(winner.availableCents + loser.availableCents, 2_000 - Number(settlement.fee_cents));

  const sums = await harness.db.query('SELECT COALESCE(SUM(amount_cents), 0)::bigint AS total FROM ledger_entries', []);
  assert.equal(Number(sums.rows[0].total), 0);

  // Arena scoring: the win is worth two points, no streak yet.
  const points = await harness.db.query(
    'SELECT user_id, points, streak FROM tournament_entries WHERE tournament_id = $1 ORDER BY points DESC', [tournament.id],
  );
  assert.equal(Number(points.rows[0].points), 2);
  assert.equal(Number(points.rows[0].streak), 1);

  // A retried finish must not score the game twice.
  await harness.ctx.games.resign(boardBlack, gameId).catch(() => undefined);
  const rescored = await harness.db.query(
    'SELECT points FROM tournament_entries WHERE tournament_id = $1 AND user_id = $2', [tournament.id, boardWhite],
  );
  assert.equal(Number(rescored.rows[0].points), 2);

  await harness.ctx.tournaments.finish(admin.id, tournament.id);
  const status = await harness.db.query('SELECT status FROM tournaments WHERE id = $1', [tournament.id]);
  assert.equal(String(status.rows[0].status), 'finished');
});

test('a player short of the minimum balance is told why, and is not charged', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const admin = await createAdmin(harness.ctx, 'GateAdmin', 'gate-admin@example.com');
  const { whiteId } = await makeUsers(harness, 'Gate');
  await harness.ctx.nationalId.submit(whiteId, { image: JPEG, idNumber: '63-555555-E-55' });
  for (const item of await harness.ctx.nationalId.pending()) {
    await harness.ctx.nationalId.decide(admin.id, item.id, 'approve', 'Document matches the account holder');
  }
  const tournament = await harness.ctx.tournaments.create(admin.id, {
    name: 'Threshold Cup', timeControl: BLITZ, maxPlayers: 4, format: 'arena', stakeCents: 200,
  });
  const eligibility = await harness.ctx.tournaments.eligibilityFor(whiteId, tournament.id);
  assert.equal(eligibility.eligible, false);
  assert.match(String(eligibility.reason), /eligibility requirement, not a fee/);
  await assert.rejects(() => harness.ctx.tournaments.join(whiteId, tournament.id), /eligibility requirement, not a fee/);
  const wallet = await harness.ctx.ledger.walletView(whiteId);
  assert.equal(wallet.availableCents, 0);
  assert.equal(wallet.reservedCents, 0);
});

test('a cancelled sponsored tournament returns the sponsor money and nothing else moves', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const admin = await createAdmin(harness.ctx, 'CancelAdmin', 'cancel-admin@example.com');
  const tournament = await harness.ctx.tournaments.create(admin.id, {
    name: 'Cancelled Cup', timeControl: BLITZ, maxPlayers: 4, format: 'swiss', totalRounds: 2,
    isSponsored: true, sponsorTotalCents: 5_000,
    prizes: [{ position: 1, kind: 'percent', value: 10_000 }],
  });
  const fund = await harness.ctx.tournamentMoney.recordSponsorFund(admin.id, tournament.id, {
    sponsorName: 'Bulawayo Chess Club', fundingSource: 'mobile_money', amountCents: 5_000,
    reference: 'MM-99113', confirm: true,
  });
  await harness.ctx.tournamentMoney.confirmSponsorFund(admin.id, String(fund.id));
  await harness.ctx.tournamentMoney.lockSponsorFunds(admin.id, tournament.id);
  const cancelled = await harness.ctx.tournaments.cancel(admin.id, tournament.id, 'Sponsor withdrew before round one');
  assert.equal(cancelled.returnedCents, 5_000);
  const view = await harness.ctx.tournaments.get(tournament.id);
  assert.equal(view.tournament.status, 'cancelled');
  const sums = await harness.db.query('SELECT COALESCE(SUM(amount_cents), 0)::bigint AS total FROM ledger_entries', []);
  assert.equal(Number(sums.rows[0].total), 0);
  const reconcile = await harness.ctx.tournamentMoney.reconcile();
  assert.deepEqual(reconcile.discrepancies, []);
});

test('Money Berserk: mutual consent, activation before the first move, and a settlement that balances', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const admin = await createAdmin(harness.ctx, 'BerserkAdmin', 'berserk-admin@example.com');
  const { whiteId, blackId } = await makeUsers(harness, 'Frenzy');
  for (const [userId, number] of [[whiteId, '63-666666-F-66'], [blackId, '63-777777-G-77']] as const) {
    await harness.ctx.nationalId.submit(userId, { image: JPEG, idNumber: number });
  }
  for (const item of await harness.ctx.nationalId.pending()) {
    await harness.ctx.nationalId.decide(admin.id, item.id, 'approve', 'Document matches the account holder');
  }
  await fundUser(harness.ctx, whiteId, 1_000);
  await fundUser(harness.ctx, blackId, 1_000);

  const tournament = await harness.ctx.tournaments.create(admin.id, {
    name: 'Berserk Cup', timeControl: BLITZ, maxPlayers: 4, format: 'arena', totalRounds: 1,
    stakeCents: 200, allowBerserk: true,
  });
  assert.equal(tournament.allowBerserk, true);
  // A free tournament cannot offer a side bet.
  await assert.rejects(() => harness.ctx.tournaments.create(admin.id, {
    name: 'Free Berserk Cup', timeControl: BLITZ, maxPlayers: 4, format: 'arena', allowBerserk: true,
  }), /only offered in tournaments with a stake/);

  await harness.ctx.tournaments.join(whiteId, tournament.id, { berserkOptIn: true });
  await harness.ctx.tournaments.join(blackId, tournament.id, { berserkOptIn: true });
  const started = await harness.ctx.tournaments.start(admin.id, tournament.id);
  const gameId = String(started.pairings[0].gameId);
  const boardWhite = String(started.pairings[0].whiteId);
  const boardBlack = String(started.pairings[0].blackId);
  const whiteIsBoard = boardWhite === whiteId;

  // 200 stake + 30 berserk reserve, per player, held before the game starts.
  const whiteWall = await harness.ctx.ledger.walletView(whiteId);
  assert.equal(whiteWall.reservedCents, 230);
  assert.equal(whiteWall.availableCents, 770);
  const consent = await harness.db.query(
    'SELECT user_id, consented_at, reserve_cents FROM game_berserk WHERE game_id = $1', [gameId],
  );
  assert.equal(consent.rows.length, 2);
  assert.ok(consent.rows.every((row) => row.consented_at && Number(row.reserve_cents) === 30));

  const state = await harness.ctx.competition.berserkState(gameId);
  assert.equal(state.enabled, true);
  assert.equal(state.table.length, 6);

  // White activates while it is still white's move.
  assert.deepEqual(await harness.ctx.competition.activateBerserk(boardWhite, gameId), { activated: true });
  await harness.ctx.games.submitMove(boardWhite, { gameId, version: 1, from: 'e2', to: 'e4', nonce: 'berserk-1' });
  // Black has now moved? No: it is black's turn but black has not moved, so black
  // may still activate. After black moves, activation is closed.
  await harness.ctx.games.submitMove(boardBlack, { gameId, version: 2, from: 'e7', to: 'e5', nonce: 'berserk-2' });
  await assert.rejects(
    () => harness.ctx.competition.activateBerserk(boardBlack, gameId),
    /before your first move/,
  );

  const settlementBefore = await harness.db.query('SELECT COUNT(*)::int AS n FROM ledger_transactions WHERE type = $1', ['berserk_settlement']);
  assert.equal(Number(settlementBefore.rows[0].n), 0);
  await harness.ctx.games.resign(boardBlack, gameId);

  const berserkTx = await harness.db.query(
    'SELECT idempotency_key FROM ledger_transactions WHERE type = $1', ['berserk_settlement'],
  );
  assert.equal(berserkTx.rows.length, 1);
  assert.equal(berserkTx.rows[0].idempotency_key, `berserk:${gameId}`);

  const whiteAfter = await harness.ctx.ledger.walletView(whiteId);
  const blackAfter = await harness.ctx.ledger.walletView(blackId);
  assert.equal(whiteAfter.reservedCents, 0);
  assert.equal(blackAfter.reservedCents, 0);
  // The activate-then-win board: the berserker takes the board pot and 30 cents of
  // the opponent's reserve, which is exactly what each side set aside.
  const winnerAfter = whiteIsBoard ? whiteAfter : blackAfter;
  const loserAfter = whiteIsBoard ? blackAfter : whiteAfter;
  assert.equal(loserAfter.availableCents, 770);
  assert.ok(winnerAfter.availableCents > 800);
  const journal = await harness.db.query('SELECT COALESCE(SUM(amount_cents), 0)::bigint AS total FROM ledger_entries', []);
  assert.equal(Number(journal.rows[0].total), 0);
});

test('a fraud card is raised from patterns and a person decides it', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const admin = await createAdmin(harness.ctx, 'FraudAdmin', 'fraud-admin@example.com');
  const { whiteId, blackId } = await makeUsers(harness, 'Pattern');
  for (const [userId, number] of [[whiteId, '63-888888-H-88'], [blackId, '63-999999-J-99']] as const) {
    await harness.ctx.nationalId.submit(userId, { image: JPEG, idNumber: number });
  }
  for (const item of await harness.ctx.nationalId.pending()) {
    await harness.ctx.nationalId.decide(admin.id, item.id, 'approve', 'Document matches the account holder');
  }
  await fundUser(harness.ctx, whiteId, 1_000);
  await fundUser(harness.ctx, blackId, 1_000);
  // Same network and browser: a prompt to look, not a verdict.
  for (const userId of [whiteId, blackId]) {
    await harness.db.query(
      `INSERT INTO auth_sessions (id, user_id, token_hash, csrf_hash, expires_at, ip_hash, user_agent)
       VALUES ($1,$2,$3,$4, now() + interval '1 day', $5, $6)`,
      [crypto.randomUUID(), userId, crypto.randomBytes(32).toString('hex'),
        crypto.randomBytes(32).toString('hex'), 'ip-hash-shared', 'test-browser'],
    );
  }
  const tournament = await harness.ctx.tournaments.create(admin.id, {
    name: 'Pattern Cup', timeControl: BLITZ, maxPlayers: 4, format: 'arena', stakeCents: 200,
  });
  await harness.ctx.tournaments.join(whiteId, tournament.id);
  await harness.ctx.tournaments.join(blackId, tournament.id);

  const scan = await harness.ctx.fraud.scanTournament(tournament.id, admin.id);
  assert.ok(scan.created >= 1, 'the shared session raises at least one card');
  const flag = scan.flags.find((item) => item.userId === whiteId);
  assert.ok(flag);
  assert.ok(flag.confidence === 'medium' || flag.confidence === 'high');
  assert.ok(flag.categories.includes('same network and browser'));
  assert.match(flag.explanation, /not a finding of guilt/);

  const open = await harness.ctx.fraud.list('open');
  assert.equal(open.length, scan.created);
  const decided = await harness.ctx.fraud.decide(admin.id, String(open[0].id), 'dismiss', 'Two siblings sharing one laptop');
  assert.equal(String(decided.status), 'dismissed');
  await assert.rejects(
    () => harness.ctx.fraud.decide(admin.id, String(open[0].id), 'dismiss', 'again please'),
    /already been decided/,
  );
  // Re-scanning does not duplicate or reopen a card that was already decided.
  const rescan = await harness.ctx.fraud.scanTournament(tournament.id, admin.id);
  assert.equal(rescan.created, 0, 'a decided card is never silently reopened');
});
