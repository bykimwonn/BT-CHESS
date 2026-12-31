/**
 * Sponsor money and prize payouts.
 *
 * The rule this module exists to enforce: a prize pool is only real once the
 * sponsor's money is in the ledger and an administrator has confirmed it against
 * a reference. Typing a number into a form creates a *pending* row and nothing
 * else — no ledger entry, no advertisement, no payout.
 *
 * Every movement is a balanced journal through the existing ledger, keyed so a
 * retried request cannot pay twice.
 */
import type { Database, Queryable, Row } from '../db/client.js';
import type { AppLogger } from '../services/logger.js';
import { audit, notify } from '../services/audit.js';
import { notifyAdminEmail } from '../services/admin-alerts.js';
import { badRequest, conflict, notFound } from '../services/errors.js';
import { uuid } from '../services/ids.js';
import { formatMoney, LEDGER_BASE_CURRENCY } from '../../shared/contracts.js';
import type { LedgerService } from '../finance/ledger.js';
import { SYSTEM_ACCOUNTS } from '../finance/ledger.js';
import { allocatePool, assertTransition, type AllocationInput, type PrizeState } from './prizes.js';

export interface SponsorFundInput {
  sponsorName: string;
  fundingSource: 'bank_transfer' | 'mobile_money' | 'cash' | 'other';
  amountCents: number;
  currency?: string;
  reference: string;
  notes?: string;
}

export interface ReconciliationSnapshot {
  sponsorReceivedCents: number;
  sponsorLockedCents: number;
  sponsorReturnedCents: number;
  prizesPaidCents: number;
  prizesHeldCents: number;
  prizesOwedCents: number;
  outstandingReservationsCents: number;
  stakeSettlementsCents: number;
  berserkSettlementsCents: number;
  discrepancies: string[];
}

export class TournamentMoneyService {
  constructor(
    private readonly db: Database,
    private readonly ledger: LedgerService,
    private readonly log: AppLogger,
  ) {}

  private async sponsorAccount(tx: Queryable, currency: string): Promise<string> {
    const code = String(currency || LEDGER_BASE_CURRENCY).toUpperCase();
    if (code === LEDGER_BASE_CURRENCY) return SYSTEM_ACCOUNTS.sponsorPool;
    const accountId = await this.ledger.systemAccountId(tx, code, 'platformCash');
    return accountId;
  }

  /** Record a sponsor transfer. This is a claim about money, not money. */
  async recordSponsorFund(actorId: string, tournamentId: string, input: SponsorFundInput): Promise<Row> {
    const tournament = await this.db.query<Row>('SELECT id, is_sponsored, status FROM tournaments WHERE id = $1', [tournamentId]);
    if (!tournament.rows.length) throw notFound('Tournament not found');
    if (!tournament.rows[0].is_sponsored) throw badRequest('This tournament is not sponsored');
    if (String(tournament.rows[0].status) !== 'registration') throw conflict('Sponsor funds are recorded before registration opens');
    const id = uuid();
    const inserted = await this.db.query<Row>(
      `INSERT INTO sponsorship_funds
         (id, tournament_id, sponsor_name, funding_source, amount_cents, currency, reference, status, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8)
       ON CONFLICT (reference) DO NOTHING RETURNING *`,
      [id, tournamentId, input.sponsorName, input.fundingSource, input.amountCents,
        String(input.currency ?? LEDGER_BASE_CURRENCY).toUpperCase(), input.reference, input.notes ?? null],
    );
    if (!inserted.rows.length) throw conflict('That payment reference has already been recorded');
    await audit(this.db, 'tournament.sponsor_fund_recorded', 'tournament', tournamentId, {
      fundId: id, amountCents: input.amountCents, reference: input.reference, sponsor: input.sponsorName,
    }, { type: 'user', id: actorId });
    return inserted.rows[0];
  }

  /** An administrator confirms the money actually arrived, and it enters the ledger. */
  async confirmSponsorFund(actorId: string, fundId: string): Promise<Row> {
    return this.db.transaction(async (tx) => {
      const fund = await tx.query<Row>('SELECT * FROM sponsorship_funds WHERE id = $1 FOR UPDATE', [fundId]);
      if (!fund.rows.length) throw notFound('Sponsor funding record not found');
      const row = fund.rows[0];
      if (String(row.status) !== 'pending') throw conflict('Only a pending sponsor transfer can be confirmed');
      const currency = String(row.currency || LEDGER_BASE_CURRENCY).toUpperCase();
      const sponsor = await this.sponsorAccount(tx, currency);
      const external = await this.ledger.systemAccountId(tx, currency, 'external');
      const amount = Number(row.amount_cents);
      const result = await this.ledger.postTransaction({
        type: 'sponsor_funding',
        reference: `SPON-${fundId}`,
        idempotencyKey: `sponsor:${fundId}`,
        description: `Sponsor funding for tournament ${row.tournament_id}`,
        entries: [
          { accountId: external, amountCents: -amount },
          { accountId: sponsor, amountCents: amount },
        ],
        currency,
        createdBy: actorId,
        metadata: { tournamentId: String(row.tournament_id), reference: String(row.reference) },
      }, tx);
      const updated = await tx.query<Row>(
        `UPDATE sponsorship_funds
            SET status = 'confirmed', confirmed_by = $2, confirmed_at = now(), ledger_reference = $3
          WHERE id = $1 RETURNING *`,
        [fundId, actorId, `SPON-${fundId}`],
      );
      await audit(tx, 'tournament.sponsor_fund_confirmed', 'tournament', String(row.tournament_id), {
        fundId, amountCents: amount, ledger: result.id,
      }, { type: 'user', id: actorId });
      return updated.rows[0];
    });
  }

  /**
   * Lock every confirmed transfer once the pool is fully funded. Locked money
   * cannot be used for anything else, and the advertised total cannot fall.
   */
  async lockSponsorFunds(actorId: string, tournamentId: string): Promise<{ lockedCents: number }> {
    return this.db.transaction(async (tx) => {
      const tournament = await tx.query<Row>('SELECT * FROM tournaments WHERE id = $1 FOR UPDATE', [tournamentId]);
      if (!tournament.rows.length) throw notFound('Tournament not found');
      const row = tournament.rows[0];
      if (!row.is_sponsored) throw badRequest('This tournament is not sponsored');
      const funds = await tx.query<Row>(
        `SELECT * FROM sponsorship_funds WHERE tournament_id = $1 AND status IN ('confirmed','locked')`,
        [tournamentId],
      );
      const confirmed = funds.rows.filter((fund) => String(fund.status) === 'confirmed');
      const lockedTotal = funds.rows.reduce((sum, fund) => sum + Number(fund.amount_cents), 0);
      if (lockedTotal < Number(row.sponsor_total_cents)) {
        throw badRequest(
          `Only ${lockedTotal} cents of the advertised ${row.sponsor_total_cents} cent pool has been received`,
        );
      }
      if (lockedTotal > Number(row.sponsor_total_cents)) {
        throw badRequest('Confirmed sponsor funds exceed the advertised pool; correct the pool first');
      }
      for (const fund of confirmed) {
        await tx.query(`UPDATE sponsorship_funds SET status = 'locked' WHERE id = $1`, [String(fund.id)]);
      }
      await tx.query('UPDATE tournaments SET prizes_published_at = now(), updated_at = now() WHERE id = $1', [tournamentId]);
      await audit(tx, 'tournament.sponsor_funds_locked', 'tournament', tournamentId, { lockedTotal },
        { type: 'user', id: actorId });
      return { lockedCents: lockedTotal };
    });
  }

  /** Build the pool split. Rejects anything that does not add up exactly. */
  async buildPool(
    actorId: string,
    tournamentId: string,
    allocations: AllocationInput[],
    outer?: Queryable,
  ): Promise<Row[]> {
    const work = async (tx: Queryable) => {
      const tournament = await tx.query<Row>('SELECT * FROM tournaments WHERE id = $1 FOR UPDATE', [tournamentId]);
      if (!tournament.rows.length) throw notFound('Tournament not found');
      const row = tournament.rows[0];
      if (!row.is_sponsored) throw badRequest('This tournament is not sponsored');
      if (row.prizes_published_at && String(row.status) !== 'registration') {
        throw conflict('Prize pool cannot be changed after registration opens');
      }
      const total = Number(row.sponsor_total_cents);
      const resolved = allocatePool(total, allocations);
      const existing = await tx.query<Row>('SELECT id FROM prize_pools WHERE tournament_id = $1', [tournamentId]);
      const poolId = existing.rows.length ? String(existing.rows[0].id) : uuid();
      if (existing.rows.length) {
        await tx.query('DELETE FROM prize_allocations WHERE pool_id = $1', [poolId]);
        await tx.query('UPDATE prize_pools SET total_cents = $2 WHERE id = $1', [poolId, total]);
      } else {
        await tx.query(
          `INSERT INTO prize_pools (id, tournament_id, total_cents, status, created_by)
           VALUES ($1,$2,$3,'draft',$4)`,
          [poolId, tournamentId, total, actorId],
        );
      }
      for (const allocation of resolved) {
        await tx.query(
          `INSERT INTO prize_allocations (id, pool_id, position, kind, value, cents)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [uuid(), poolId, allocation.position, allocation.kind, allocation.value, allocation.cents],
        );
      }
      await audit(tx, 'tournament.prize_pool_built', 'tournament', tournamentId, {
        total, positions: resolved.length,
      }, { type: 'user', id: actorId });
      const rows = await tx.query<Row>('SELECT * FROM prize_allocations WHERE pool_id = $1 ORDER BY position', [poolId]);
      return rows.rows;
    };
    return outer ? work(outer) : this.db.transaction(work);
  }

  /**
   * Create the prize rows when a tournament finishes. A clean finisher's prize is
   * `eligible` — the results are final and the pool is locked — so an
   * administrator can pay it. A player under fair-play review starts
   * `pending_fair_play`, so the money is visibly held rather than silently owed.
   */
  async createPrizesForTournament(
    tx: Queryable,
    tournamentId: string,
    standings: Array<{ userId: string; fairPlayRestricted: boolean }>,
  ): Promise<number> {
    const pool = await tx.query<Row>('SELECT * FROM prize_pools WHERE tournament_id = $1', [tournamentId]);
    if (!pool.rows.length) return 0;
    const poolId = String(pool.rows[0].id);
    const allocations = await tx.query<Row>(
      'SELECT * FROM prize_allocations WHERE pool_id = $1 ORDER BY position', [poolId],
    );
    let created = 0;
    for (const allocation of allocations.rows) {
      const position = Number(allocation.position);
      const winner = standings[position - 1];
      if (!winner) {
        // Nobody finished in this position: the money returns to the sponsor
        // rather than evaporating.
        await tx.query(
          `INSERT INTO tournament_prizes (id, tournament_id, pool_id, position, user_id, cents, status, attempt, reason)
           VALUES ($1,$2,$3,$4,NULL,$5,'returned',0,$6)`,
          [uuid(), tournamentId, poolId, position, Number(allocation.cents), 'No eligible finisher for this position'],
        );
        created += 1;
        continue;
      }
      const status: PrizeState = winner.fairPlayRestricted ? 'pending_fair_play' : 'eligible';
      await tx.query(
        `INSERT INTO tournament_prizes
           (id, tournament_id, pool_id, position, user_id, cents, status, attempt, reason)
         VALUES ($1,$2,$3,$4,$5,$6,$7,0,$8)`,
        [uuid(), tournamentId, poolId, position, winner.userId, Number(allocation.cents), status,
          winner.fairPlayRestricted ? 'Held while a fair-play review is open' : 'Awaiting final confirmation'],
      );
      created += 1;
    }
    await tx.query(`UPDATE prize_pools SET status = 'locked' WHERE id = $1 AND status = 'draft'`, [poolId]);
    return created;
  }

  private async loadPrize(tx: Queryable, prizeId: string): Promise<Row> {
    const result = await tx.query<Row>('SELECT * FROM tournament_prizes WHERE id = $1 FOR UPDATE', [prizeId]);
    if (!result.rows.length) throw notFound('Prize not found');
    return result.rows[0];
  }

  private async move(tx: Queryable, prize: Row, to: PrizeState, actorId: string | null, reason: string): Promise<Row> {
    assertTransition(String(prize.status) as PrizeState, to);
    const updated = await tx.query<Row>(
      `UPDATE tournament_prizes
          SET status = $2, reason = $3, decided_by = $4, decided_at = now()
        WHERE id = $1 RETURNING *`,
      [String(prize.id), to, reason, actorId],
    );
    await audit(tx, `tournament.prize_${to}`, 'tournament_prize', String(prize.id), {
      tournamentId: String(prize.tournament_id), cents: Number(prize.cents), reason,
    }, actorId ? { type: 'user', id: actorId } : { type: 'system', id: null });
    return updated.rows[0];
  }

  async markEligible(actorId: string, prizeId: string, reason: string): Promise<Row> {
    return this.db.transaction(async (tx) => this.move(tx, await this.loadPrize(tx, prizeId), 'eligible', actorId, reason));
  }

  async holdPrize(actorId: string, prizeId: string, reason: string): Promise<Row> {
    const prize = await this.db.transaction(async (tx) => this.move(tx, await this.loadPrize(tx, prizeId), 'pending_fair_play', actorId, reason));
    // A held payout is money somebody is waiting for, so the operator is told
    // once, with the amount and the event — never with a player's private data.
    void notifyAdminEmail({
      subject: 'A tournament payout is on hold',
      fields: [
        { label: 'Action', value: `Prize held — ${reason}` },
        { label: 'Amount', value: formatMoney(Number(prize.cents)) },
        { label: 'Place', value: String(prize.position) },
        { label: 'Tournament', value: String(prize.tournament_id) },
      ],
      path: '/admin',
    });
    return prize;
  }

  /**
   * Pay an eligible prize. The ledger key makes this safe to retry, and the row
   * is marked paid in the same transaction as the journal so the two can never
   * disagree.
   */
  async payPrize(prizeId: string, actorId: string | null): Promise<Row> {
    return this.db.transaction(async (tx) => {
      const prize = await this.loadPrize(tx, prizeId);
      if (String(prize.status) === 'paid') return prize;
      if (!prize.user_id) throw conflict('This prize has no winner');
      if (String(prize.status) !== 'eligible') throw conflict('Only an eligible prize can be paid');
      const cents = Number(prize.cents);
      if (cents <= 0) throw conflict('Prize value is zero');
      const currency = LEDGER_BASE_CURRENCY;
      const sponsor = await this.sponsorAccount(tx, currency);
      const accounts = await this.ledger.ensureUserAccounts(tx, String(prize.user_id), currency);
      await this.ledger.postTransaction({
        type: 'prize_payment',
        reference: `PRIZE-${String(prize.id)}`,
        idempotencyKey: `prize:${String(prize.id)}`,
        description: `Tournament prize, position ${Number(prize.position)}`,
        entries: [
          { accountId: sponsor, amountCents: -cents },
          { accountId: accounts.availableId, amountCents: cents },
        ],
        currency,
        createdBy: actorId,
        metadata: { tournamentId: String(prize.tournament_id), position: Number(prize.position) },
      }, tx);
      const paid = await tx.query<Row>(
        `UPDATE tournament_prizes
            SET status = 'paid', paid_at = now(), ledger_reference = $2, decided_by = COALESCE($3, decided_by)
          WHERE id = $1 RETURNING *`,
        [String(prize.id), `PRIZE-${String(prize.id)}`, actorId],
      );
      const pool = await tx.query<Row>('SELECT pool_id, tournament_id FROM tournament_prizes WHERE id = $1', [String(prize.id)]);
      if (pool.rows[0]?.pool_id) {
        const outstanding = await tx.query<Row>(
          `SELECT COUNT(*)::int AS n FROM tournament_prizes
            WHERE pool_id = $1 AND status IN ('pending','eligible','pending_fair_play')`,
          [String(pool.rows[0].pool_id)],
        );
        if (Number(outstanding.rows[0]?.n ?? 0) === 0) {
          await tx.query(`UPDATE prize_pools SET status = 'paid' WHERE id = $1`, [String(pool.rows[0].pool_id)]);
        }
      }
      await notify(tx, String(prize.user_id), {
        type: 'tournament_prize_paid',
        title: 'Tournament prize paid',
        body: `Your prize has been credited to your wallet.`,
        link: `/tournaments/${String(prize.tournament_id)}`,
      });
      return paid.rows[0];
    });
  }

  /**
   * Disqualify a prize. The money is not refunded to the player and not quietly
   * kept: it moves down the standings to the next eligible player, or back to the
   * sponsor when there is nobody left. The old record stays as history.
   */
  async disqualifyPrize(
    actorId: string,
    prizeId: string,
    reason: string,
    next?: { userId: string; fairPlayRestricted: boolean },
  ): Promise<{ prize: Row; replacement: Row | null }> {
    return this.db.transaction(async (tx) => {
      const prize = await this.loadPrize(tx, prizeId);
      const disqualified = await this.move(tx, prize, 'disqualified', actorId, reason);
      if (!next) {
        const returned = await this.move(tx, disqualified, 'returned', actorId, 'No eligible player remained for this prize');
        return { prize: returned, replacement: null };
      }
      const status: PrizeState = next.fairPlayRestricted ? 'pending_fair_play' : 'pending';
      const replacement = await tx.query<Row>(
        `INSERT INTO tournament_prizes
           (id, tournament_id, pool_id, position, user_id, cents, status, attempt, reason)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [uuid(), String(disqualified.tournament_id), disqualified.pool_id, Number(disqualified.position),
          next.userId, Number(disqualified.cents), status, Number(disqualified.attempt) + 1,
          `Redistributed after position ${Number(disqualified.position)} was disqualified`],
      );
      await this.move(tx, disqualified, 'redistributed', actorId, `Prize moved to the next eligible player`);
      await notify(tx, next.userId, {
        type: 'tournament_prize_awarded',
        title: 'Tournament prize awarded',
        body: 'A prize has moved to you after the standings were corrected.',
        link: `/tournaments/${String(disqualified.tournament_id)}`,
      });
      return { prize: disqualified, replacement: replacement.rows[0] };
    });
  }

  /**
   * Cancelling a sponsored tournament sends the sponsor's money back, recorded.
   *
   * `outer` lets the tournament service call this inside its own transaction:
   * opening a second transaction on the same connection would deadlock.
   */
  async returnSponsorFunds(
    actorId: string | null,
    tournamentId: string,
    reason: string,
    outer?: Queryable,
  ): Promise<{ returnedCents: number }> {
    const work = async (tx: Queryable) => {
      const funds = await tx.query<Row>(
        `SELECT * FROM sponsorship_funds WHERE tournament_id = $1 AND status IN ('confirmed','locked') FOR UPDATE`,
        [tournamentId],
      );
      let returned = 0;
      for (const fund of funds.rows) {
        const amount = Number(fund.amount_cents);
        if (!amount) continue;
        const currency = String(fund.currency || LEDGER_BASE_CURRENCY).toUpperCase();
        const sponsor = await this.sponsorAccount(tx, currency);
        const external = await this.ledger.systemAccountId(tx, currency, 'external');
        await this.ledger.postTransaction({
          type: 'sponsor_return',
          reference: `SPONRET-${String(fund.id)}`,
          idempotencyKey: `sponsor-return:${String(fund.id)}`,
          description: `Sponsor funds returned: ${reason}`,
          entries: [
            { accountId: sponsor, amountCents: -amount },
            { accountId: external, amountCents: amount },
          ],
          currency,
          createdBy: actorId,
          metadata: { tournamentId, fundId: String(fund.id), reason },
        }, tx);
        await tx.query(
          `UPDATE sponsorship_funds SET status = 'returned', returned_at = now() WHERE id = $1`,
          [String(fund.id)],
        );
        returned += amount;
      }
      if (returned) {
        await tx.query(`UPDATE prize_pools SET status = 'returned' WHERE tournament_id = $1 AND status = 'draft'`, [tournamentId]);
        await audit(tx, 'tournament.sponsor_funds_returned', 'tournament', tournamentId, { returned, reason },
          actorId ? { type: 'user', id: actorId } : { type: 'system', id: null });
      }
      return { returnedCents: returned };
    };
    return outer ? work(outer) : this.db.transaction(work);
  }

  /**
   * What needs a human today.
   *
   * There is no scheduler on a serverless deployment, so this is computed on
   * demand from stored timestamps rather than fired by a cron job: a prize held
   * for more than seven days, a sponsor transfer recorded but never confirmed,
   * and any reservation still held against a game that is already over.
   */
  async alerts(): Promise<{
    staleHolds: Array<{ prizeId: string; tournamentId: string; position: number; cents: number; heldSince: string }>;
    unconfirmedFunds: Array<{ fundId: string; tournamentId: string; amountCents: number; reference: string; recordedAt: string }>;
    strandedReservations: Array<{ gameId: string; reservedCents: number }>;
  }> {
    const holds = await this.db.query<Row>(`
      SELECT tp.id, tp.tournament_id, tp.position, tp.cents, COALESCE(tp.decided_at, tp.created_at) AS held_since
        FROM tournament_prizes tp
       WHERE tp.status = 'pending_fair_play'
         AND COALESCE(tp.decided_at, tp.created_at) < now() - interval '7 days'
       ORDER BY held_since`, []);
    const funds = await this.db.query<Row>(`
      SELECT id, tournament_id, amount_cents, reference, created_at
        FROM sponsorship_funds
       WHERE status = 'pending' AND created_at < now() - interval '24 hours'
       ORDER BY created_at`, []);
    const stranded = await this.db.query<Row>(`
      SELECT g.id AS game_id, COALESCE(SUM(CASE WHEN wa.purpose = 'reserved' THEN -le.amount_cents ELSE 0 END), 0)::bigint AS reserved
        FROM games g
        JOIN ledger_entries le ON le.wallet_account_id IS NOT NULL
        JOIN ledger_transactions lt ON lt.id = le.transaction_id AND lt.game_id = g.id
        JOIN wallet_accounts wa ON wa.id = le.wallet_account_id
       WHERE g.status IN ('finished','void') AND wa.purpose = 'reserved'
       GROUP BY g.id
      HAVING COALESCE(SUM(CASE WHEN wa.purpose = 'reserved' THEN -le.amount_cents ELSE 0 END), 0) <> 0`, []);
    return {
      staleHolds: holds.rows.map((row) => ({
        prizeId: String(row.id), tournamentId: String(row.tournament_id), position: Number(row.position),
        cents: Number(row.cents), heldSince: new Date(String(row.held_since)).toISOString(),
      })),
      unconfirmedFunds: funds.rows.map((row) => ({
        fundId: String(row.id), tournamentId: String(row.tournament_id), amountCents: Number(row.amount_cents),
        reference: String(row.reference), recordedAt: new Date(String(row.created_at)).toISOString(),
      })),
      strandedReservations: stranded.rows
        .map((row) => ({ gameId: String(row.game_id), reservedCents: Number(row.reserved) }))
        .filter((row) => row.reservedCents !== 0),
    };
  }

  /** Every figure below is derived from ledger rows, never from a cached total. */
  async reconcile(): Promise<ReconciliationSnapshot> {
    const totals = await this.db.query<Row>(`
      SELECT
        COALESCE((SELECT SUM(amount_cents) FROM ledger_entries le
          JOIN ledger_transactions lt ON lt.id = le.transaction_id
          JOIN wallet_accounts wa ON wa.id = le.wallet_account_id
         WHERE lt.type = 'sponsor_funding' AND wa.id = $1), 0)::bigint AS received,
        COALESCE((SELECT SUM(amount_cents) FROM ledger_entries le
          JOIN ledger_transactions lt ON lt.id = le.transaction_id
          JOIN wallet_accounts wa ON wa.id = le.wallet_account_id
         WHERE lt.type = 'sponsor_return' AND wa.id = $1), 0)::bigint AS returned,
        COALESCE((SELECT SUM(amount_cents) FROM ledger_entries le
          JOIN ledger_transactions lt ON lt.id = le.transaction_id
          JOIN wallet_accounts wa ON wa.id = le.wallet_account_id
         WHERE lt.type = 'prize_payment' AND wa.id = $1), 0)::bigint AS paid,
        (SELECT COALESCE(SUM(amount_cents),0)::bigint FROM ledger_entries
          WHERE wallet_account_id = $1) AS balance,
        COALESCE((SELECT SUM(cents) FROM tournament_prizes
          WHERE status IN ('pending','eligible','pending_fair_play')), 0)::bigint AS owed,
        COALESCE((SELECT SUM(cents) FROM tournament_prizes WHERE status = 'pending_fair_play'), 0)::bigint AS held,
        COALESCE((SELECT SUM(-amount_cents) FROM ledger_entries le
          JOIN ledger_transactions lt ON lt.id = le.transaction_id
          JOIN wallet_accounts wa ON wa.id = le.wallet_account_id
         WHERE lt.type = 'stake_reservation' AND wa.purpose = 'reserved'), 0)::bigint AS reserved,
        COALESCE((SELECT SUM(amount_cents) FROM ledger_entries le
          JOIN ledger_transactions lt ON lt.id = le.transaction_id
         WHERE lt.type = 'game_settlement'), 0)::bigint AS settled
    `, [SYSTEM_ACCOUNTS.sponsorPool]);
    const row = totals.rows[0];
    const received = Number(row.received);
    const returned = -Number(row.returned);
    const paid = -Number(row.paid);
    const balance = Number(row.balance);
    const owed = Number(row.owed);
    const discrepancies: string[] = [];
    if (balance !== received - paid - returned) {
      discrepancies.push(`Sponsor account balance ${balance} does not match received ${received} minus paid ${paid} and returned ${returned}`);
    }
    if (owed > balance) {
      discrepancies.push(`Owed prizes ${owed} exceed the sponsor balance ${balance}`);
    }
    const berserk = await this.db.query<Row>(
      `SELECT COALESCE(COUNT(*),0)::int AS n FROM ledger_transactions WHERE type = 'berserk_settlement'`,
    );
    return {
      sponsorReceivedCents: received,
      sponsorLockedCents: balance,
      sponsorReturnedCents: returned,
      prizesPaidCents: paid,
      prizesHeldCents: Number(row.held),
      prizesOwedCents: owed,
      outstandingReservationsCents: Number(row.reserved),
      stakeSettlementsCents: Number(row.settled),
      berserkSettlementsCents: Number(berserk.rows[0]?.n ?? 0),
      discrepancies,
    };
  }
}
