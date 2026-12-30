import type { Database, Queryable, Row } from '../db/client.js';
import type { AppLogger } from '../services/logger.js';
import { audit, notify } from '../services/audit.js';
import { badRequest, conflict, forbidden, notFound } from '../services/errors.js';
import { uuid } from '../services/ids.js';
import { env } from '../config/env.js';
import type { ComplianceState } from '../config/compliance.js';
import { normalizeTimeControl, tournamentCreateSchema, prizeAllocationSchema } from '../../shared/validation.js';
import {
  LEDGER_BASE_CURRENCY, quoteTerms, TERMS_VERSION,
  type CompetitionTerms, type OperatingMode, type TimeControl,
  type TournamentEligibility, type TournamentPairing, type TournamentPrizeView,
  type TournamentStanding, type TournamentView,
} from '../../shared/contracts.js';
import type { GameService } from '../games/service.js';
import type { EligibilityService } from '../eligibility/service.js';
import type { ConfigService } from '../services/config-service.js';
import type { LedgerService } from '../finance/ledger.js';
import type { TournamentMoneyService } from './money.js';
import { allocatePool, percentOfPool } from './prizes.js';
import { applyGameResult, awardBye } from './scoring.js';
import { BERSERK_RESERVE_CENTS } from '../finance/berserk.js';
import {
  chooseBye, pairArena, pairSwiss, tieBreaks,
  type ColourHistory, type PairingSeed,
} from './pairing.js';

export { applyGameResult as scoreTournamentGame };

interface EntrantRow extends Row {
  user_id: string;
  points: number;
  streak: number;
  berserk_opt_in: boolean;
  rating: number;
  username: string;
  status: string;
}

function moneyOf(row: Row): 'free' | 'staked' | 'sponsored' {
  if (row.is_sponsored) return 'sponsored';
  return Number(row.stake_cents) > 0 ? 'staked' : 'free';
}

/**
 * Tournaments, in two formats and three money shapes.
 *
 * Free events behave exactly as they always have. Money events are gated by
 * server-side flags that are off by default, and a staked game is settled through
 * the same ledger, terms and settlement path as any other staked game — a
 * tournament is not a second wallet.
 */
export class TournamentService {
  constructor(
    private readonly db: Database,
    private readonly games: GameService,
    private readonly eligibility: EligibilityService,
    private readonly log: AppLogger,
    private readonly ledger: LedgerService,
    private readonly config: ConfigService,
    private readonly compliance: ComplianceState,
    private readonly money: TournamentMoneyService,
  ) {}

  private modeFor(stakeCents: number): OperatingMode {
    if (stakeCents === 0) return 'free';
    if (!this.compliance.competitionsEnabled) throw forbidden('Paid tournaments are disabled in free-chess mode');
    if (this.compliance.testMode) return 'test';
    if (!this.compliance.realMoneyEnabled) {
      throw forbidden(`Real-money tournaments are not authorised: ${this.compliance.blockers.join('; ')}`);
    }
    return 'real';
  }

  private async prizesFor(tournamentId: string): Promise<TournamentPrizeView[]> {
    const result = await this.db.query<Row>(`
      SELECT pa.position, pa.cents, po.total_cents,
             tp.user_id, tp.status, u.username
        FROM prize_allocations pa
        JOIN prize_pools po ON po.id = pa.pool_id
        LEFT JOIN LATERAL (
          SELECT * FROM tournament_prizes t
           WHERE t.pool_id = pa.pool_id AND t.position = pa.position
           ORDER BY t.attempt DESC LIMIT 1
        ) tp ON TRUE
        LEFT JOIN users u ON u.id = tp.user_id
       WHERE po.tournament_id = $1
       ORDER BY pa.position`, [tournamentId]);
    return result.rows.map((row) => ({
      position: Number(row.position),
      cents: Number(row.cents),
      percent: percentOfPool(Number(row.cents), Number(row.total_cents)),
      userId: row.user_id ? String(row.user_id) : null,
      username: row.username ? String(row.username) : null,
      status: (row.status ?? null) as TournamentPrizeView['status'],
    }));
  }

  private async viewFromRow(row: Row): Promise<TournamentView> {
    return {
      id: String(row.id),
      name: String(row.name),
      mode: String(row.mode) as OperatingMode,
      format: String(row.format) === 'arena' ? 'arena' : 'swiss',
      money: moneyOf(row),
      isSponsored: Boolean(row.is_sponsored),
      sponsorTotalCents: Number(row.sponsor_total_cents),
      allowBerserk: Boolean(row.allow_berserk),
      stakeCents: Number(row.stake_cents),
      minEntryCents: Number(row.min_entry_cents),
      totalRounds: Number(row.total_rounds),
      roundSeconds: Number(row.round_seconds),
      byePoints: Number(row.bye_points),
      status: String(row.status) as TournamentView['status'],
      timeControl: row.time_control as TimeControl,
      maxPlayers: Number(row.max_players),
      currentRound: Number(row.current_round),
      rated: Boolean(row.rated),
      createdBy: String(row.created_by),
      creatorUsername: String(row.creator_username ?? 'Unknown'),
      startsAt: row.starts_at ? new Date(String(row.starts_at)).toISOString() : null,
      createdAt: new Date(String(row.created_at)).toISOString(),
      entrants: Number(row.entrants ?? 0),
      prizes: await this.prizesFor(String(row.id)),
    };
  }

  async list(): Promise<TournamentView[]> {
    const result = await this.db.query<Row>(`
      SELECT t.*, cu.username AS creator_username,
             (SELECT COUNT(*)::int FROM tournament_entries te
              WHERE te.tournament_id = t.id AND te.status = 'active') AS entrants
      FROM tournaments t JOIN users cu ON cu.id = t.created_by
      ORDER BY t.created_at DESC LIMIT 100`);
    return Promise.all(result.rows.map((row) => this.viewFromRow(row)));
  }

  async create(userId: string, input: unknown): Promise<TournamentView> {
    const data = tournamentCreateSchema.parse(input);
    await this.eligibility.assertFreePlayAllowed(userId);

    const staked = data.stakeCents > 0;
    if (staked && !env.tournamentStakedEnabled) {
      throw forbidden('Staked tournaments are not enabled on this deployment yet.');
    }
    if (data.isSponsored && !env.tournamentSponsoredEnabled) {
      throw forbidden('Sponsored tournaments are not enabled on this deployment yet.');
    }
    if (data.isSponsored && data.sponsorTotalCents <= 0) {
      throw badRequest('A sponsored tournament needs a prize pool above zero.');
    }
    if (!data.isSponsored && data.prizes.length) {
      throw badRequest('Only a sponsored tournament has a prize pool.');
    }
    if (data.isSponsored && !data.prizes.length) {
      throw badRequest('Say how the sponsor pool is split before opening registration.');
    }
    if (!staked && data.allowBerserk) {
      throw badRequest('Money Berserk costs money, so it is only offered in tournaments with a stake.');
    }
    if (data.isSponsored && data.prizes.length) {
      // Fail here, not at payout time: the split must be exact from the start.
      allocatePool(data.sponsorTotalCents, data.prizes.map((prize) => prizeAllocationSchema.parse(prize)));
    }

    const mode = this.modeFor(data.stakeCents);
    const timeControl = normalizeTimeControl(data.timeControl);
    const id = uuid();
    await this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO tournaments
          (id, name, mode, status, time_control, max_players, rated, created_by, starts_at,
           format, is_sponsored, sponsor_total_cents, stake_cents, min_entry_cents,
           total_rounds, round_seconds, bye_points, allow_berserk)
         VALUES ($1,$2,$3,'registration',$4::jsonb,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
        [id, data.name, mode, JSON.stringify(timeControl), data.maxPlayers, data.rated, userId,
          data.startsAt ?? null, data.format, data.isSponsored, data.sponsorTotalCents,
          data.stakeCents, data.minEntryCents, data.totalRounds, data.roundSeconds, data.byePoints,
          data.allowBerserk],
      );
      if (data.isSponsored && data.prizes.length) {
        await this.money.buildPool(userId, id, data.prizes, tx);
      }
      await audit(tx, 'tournament.created', 'tournament', id, {
        name: data.name, format: data.format, money: moneyOf({
          is_sponsored: data.isSponsored, stake_cents: data.stakeCents,
        }), stakeCents: data.stakeCents, sponsored: data.isSponsored, allowBerserk: data.allowBerserk,
      }, { type: 'user', id: userId });
    });
    const result = await this.db.query<Row>(`
      SELECT t.*, cu.username AS creator_username, 0 AS entrants
      FROM tournaments t JOIN users cu ON cu.id = t.created_by WHERE t.id = $1`, [id]);
    return this.viewFromRow(result.rows[0]);
  }

  private async lockTournament(tx: Queryable, id: string): Promise<Row> {
    const result = await tx.query<Row>('SELECT * FROM tournaments WHERE id = $1 FOR UPDATE', [id]);
    if (!result.rows.length) throw notFound('Tournament not found');
    return result.rows[0];
  }

  private async assertDirector(tx: Queryable, tournament: Row, userId: string): Promise<void> {
    const result = await tx.query<Row>('SELECT role FROM users WHERE id = $1', [userId]);
    if (String(tournament.created_by) !== userId && result.rows[0]?.role !== 'admin') {
      throw forbidden('Only the tournament director or an administrator can start, pair or finish.');
    }
  }

  /** Everything a player needs to know before they join. */
  async eligibilityFor(userId: string, tournamentId: string): Promise<TournamentEligibility> {
    const tournament = await this.db.query<Row>('SELECT * FROM tournaments WHERE id = $1', [tournamentId]);
    if (!tournament.rows.length) throw notFound('Tournament not found');
    const row = tournament.rows[0];
    const money = moneyOf(row);
    const currency = LEDGER_BASE_CURRENCY;
    const wallet = await this.ledger.walletView(userId, currency);
    const identity = await this.db.query<Row>(
      `SELECT status FROM national_id_verifications WHERE user_id = $1`, [userId],
    );
    const identityVerified = String(identity.rows[0]?.status ?? '') === 'approved';
    const minEntryCents = money === 'staked' ? Number(row.min_entry_cents) : 0;
    const identityRequired = money !== 'free';
    let reason: string | null = null;
    if (money !== 'free' && !identityVerified) {
      reason = 'National ID verification is required for tournaments with prizes.';
    } else if (money === 'staked' && wallet.currency !== currency) {
      reason = 'Your wallet is in a different currency.';
    } else if (money === 'staked' && wallet.availableCents < minEntryCents) {
      // The threshold exists so a player can cover the boards they are paired
      // into. It is never deducted to register, and a sponsored event asks for
      // nothing at all.
      reason = `This tournament asks for at least $${(minEntryCents / 100).toFixed(2)} available in your wallet. `
        + 'That is an eligibility requirement, not a fee — nothing is deducted to register.';
    }
    return {
      eligible: reason === null,
      reason,
      minEntryCents,
      availableCents: wallet.availableCents,
      identityRequired,
      identityVerified,
    };
  }

  async join(userId: string, tournamentId: string, options: { berserkOptIn?: boolean } = {}): Promise<{ ok: true }> {
    await this.eligibility.assertFreePlayAllowed(userId);
    const tournament = await this.db.query<Row>('SELECT * FROM tournaments WHERE id = $1', [tournamentId]);
    if (!tournament.rows.length) throw notFound('Tournament not found');
    const row = tournament.rows[0];
    const eligibility = await this.eligibilityFor(userId, tournamentId);
    if (!eligibility.eligible) throw forbidden(eligibility.reason ?? 'You are not eligible for this tournament');
    if (Number(row.stake_cents) > 0) {
      await this.eligibility.assertCompetitionAllowed(userId, String(row.mode) as OperatingMode, Number(row.stake_cents));
    }
    await this.db.transaction(async (tx) => {
      const locked = await this.lockTournament(tx, tournamentId);
      if (String(locked.status) !== 'registration') throw conflict('Registration is closed for this tournament.');
      const count = await tx.query<Row>(
        `SELECT COUNT(*)::int AS n FROM tournament_entries WHERE tournament_id = $1 AND status = 'active'`,
        [tournamentId],
      );
      if (Number(count.rows[0]?.n ?? 0) >= Number(locked.max_players)) throw conflict('Tournament is full.');
      const inserted = await tx.query(
        `INSERT INTO tournament_entries (id, tournament_id, user_id, berserk_opt_in)
         VALUES ($1,$2,$3,$4) ON CONFLICT (tournament_id, user_id) DO NOTHING RETURNING id`,
        [uuid(), tournamentId, userId, Boolean(options.berserkOptIn)],
      );
      if (!inserted.rows.length) throw conflict('You already joined this tournament.');
      await audit(tx, 'tournament.joined', 'tournament', tournamentId,
        { userId, berserkOptIn: Boolean(options.berserkOptIn) }, { type: 'user', id: userId });
    });
    return { ok: true };
  }

  async start(userId: string, tournamentId: string): Promise<{ round: number; pairings: TournamentPairing[] }> {
    // Read the commission rate before opening the transaction: the config store
    // and the ledger must not be touched on a second connection mid-transaction.
    const feeBps = await this.feeBpsFor(tournamentId);
    return this.db.transaction(async (tx) => {
      const tournament = await this.lockTournament(tx, tournamentId);
      await this.assertDirector(tx, tournament, userId);
      if (String(tournament.status) !== 'registration') throw conflict('Tournament has already started or finished.');
      const entries = await tx.query<Row>(
        `SELECT COUNT(*)::int AS n FROM tournament_entries WHERE tournament_id = $1 AND status = 'active'`,
        [tournamentId],
      );
      if (Number(entries.rows[0]?.n ?? 0) < 2) throw conflict('At least two real entrants are required to start.');
      if (tournament.is_sponsored && !tournament.prizes_published_at) {
        throw conflict('Sponsor funds must be received, confirmed and locked before a sponsored tournament starts.');
      }
      await tx.query(`UPDATE tournaments SET status = 'active', current_round = 1, updated_at = now() WHERE id = $1`, [tournamentId]);
      await this.pairRoundInTx(tx, { ...tournament, current_round: 1 }, 1, userId, feeBps);
      return { round: 1, pairings: await this.pairingsFromTx(tx, tournamentId, 1) };
    });
  }

  /** True when every game in the current round has finished. */
  private async roundComplete(tx: Queryable, tournamentId: string, roundNo: number): Promise<boolean> {
    const open = await tx.query<Row>(`
      SELECT tp.id FROM tournament_pairings tp
      LEFT JOIN games g ON g.id = tp.game_id
      WHERE tp.tournament_id = $1 AND tp.round_no = $2
        AND (g.id IS NULL OR g.status NOT IN ('finished','void'))
      LIMIT 1`, [tournamentId, roundNo]);
    return open.rows.length === 0;
  }

  async pairNextRound(userId: string, tournamentId: string): Promise<{ round: number; pairings: TournamentPairing[] }> {
    const feeBps = await this.feeBpsFor(tournamentId);
    return this.db.transaction(async (tx) => {
      const tournament = await this.lockTournament(tx, tournamentId);
      await this.assertDirector(tx, tournament, userId);
      if (String(tournament.status) !== 'active') throw conflict('Tournament is not active.');
      const roundNo = Number(tournament.current_round);
      if (!(await this.roundComplete(tx, tournamentId, roundNo))) {
        throw conflict('All current-round games must finish before pairing the next round.');
      }
      await tx.query(`UPDATE tournament_rounds SET status = 'complete', closed_at = now()
                       WHERE tournament_id = $1 AND round_no = $2 AND status = 'open'`, [tournamentId, roundNo]);
      if (String(tournament.format) === 'swiss' && roundNo >= Number(tournament.total_rounds)) {
        await this.finishInTx(tx, tournament, userId);
        return { round: roundNo, pairings: await this.pairingsFromTx(tx, tournamentId, roundNo) };
      }
      const nextRound = roundNo + 1;
      await tx.query('UPDATE tournaments SET current_round = $2, updated_at = now() WHERE id = $1', [tournamentId, nextRound]);
      await this.pairRoundInTx(tx, { ...tournament, current_round: nextRound }, nextRound, userId, feeBps);
      return { round: nextRound, pairings: await this.pairingsFromTx(tx, tournamentId, nextRound) };
    });
  }

  private async colourHistory(tx: Queryable, tournamentId: string): Promise<ColourHistory> {
    const result = await tx.query<Row>(
      `SELECT white_id, black_id FROM tournament_pairings WHERE tournament_id = $1`, [tournamentId],
    );
    const history: ColourHistory = new Map();
    for (const row of result.rows) {
      const white = String(row.white_id), black = String(row.black_id);
      const w = history.get(white) ?? { white: 0, black: 0 };
      history.set(white, { white: w.white + 1, black: w.black });
      const b = history.get(black) ?? { white: 0, black: 0 };
      history.set(black, { white: b.white, black: b.black + 1 });
    }
    return history;
  }

  private async previousOpponents(tx: Queryable, tournamentId: string): Promise<Map<string, Set<string>>> {
    const result = await tx.query<Row>(
      `SELECT white_id, black_id FROM tournament_pairings WHERE tournament_id = $1`, [tournamentId],
    );
    const previous = new Map<string, Set<string>>();
    for (const row of result.rows) {
      const white = String(row.white_id), black = String(row.black_id);
      if (!previous.has(white)) previous.set(white, new Set());
      if (!previous.has(black)) previous.set(black, new Set());
      previous.get(white)!.add(black);
      previous.get(black)!.add(white);
    }
    return previous;
  }

  /** Commission is only read for staked events, and always outside a transaction. */
  private async feeBpsFor(tournamentId: string): Promise<number> {
    const row = await this.db.query<Row>('SELECT stake_cents FROM tournaments WHERE id = $1', [tournamentId]);
    return Number(row.rows[0]?.stake_cents ?? 0) > 0 ? this.config.commissionBps() : 0;
  }

  private async pairRoundInTx(
    tx: Queryable, tournament: Row, roundNo: number, actorId: string, feeBps: number,
  ): Promise<void> {
    const tournamentId = String(tournament.id);
    const format = String(tournament.format) === 'arena' ? 'arena' : 'swiss';
    const entries = await tx.query<Row>(`
      SELECT te.user_id, te.points, te.streak, te.berserk_opt_in, p.rating, u.username
      FROM tournament_entries te
      JOIN profiles p ON p.user_id = te.user_id
      JOIN users u ON u.id = te.user_id
      WHERE te.tournament_id = $1 AND te.status = 'active'
      ORDER BY te.points DESC, p.rating DESC, te.joined_at ASC`, [tournamentId]);

    // Low-balance pause: a staked tournament never boots a game a player cannot
    // cover. They keep their points and can rejoin when the wallet allows.
    const stake = Number(tournament.stake_cents);
    const excluded = new Set<string>();
    if (stake > 0) {
      for (const entry of entries.rows) {
        const wallet = await this.ledger.walletViewInTransaction(tx, String(entry.user_id), LEDGER_BASE_CURRENCY);
        const extra = tournament.allow_berserk && entry.berserk_opt_in ? BERSERK_RESERVE_CENTS : 0;
        if (wallet.availableCents < stake + extra) {
          excluded.add(String(entry.user_id));
          await notify(tx, String(entry.user_id), {
            type: 'tournament_paused',
            title: 'Tournament paused for you',
            body: 'Your available balance is below the amount needed for the next game. Top up and you can be paired again.',
            link: `/tournaments/${tournamentId}`,
          });
          continue;
        }
        const restricted = await tx.query<Row>(
          `SELECT 1 FROM player_fair_play_state WHERE user_id = $1 AND status = 'restricted'
            AND (restricted_until IS NULL OR restricted_until > now()) LIMIT 1`,
          [String(entry.user_id)],
        );
        if (restricted.rows.length) excluded.add(String(entry.user_id));
      }
    }

    const seeds: PairingSeed[] = entries.rows
      .filter((row) => !excluded.has(String(row.user_id)))
      .map((row) => ({ userId: String(row.user_id), points: Number(row.points), rating: Number(row.rating) }));
    const previous = await this.previousOpponents(tx, tournamentId);
    const colours = await this.colourHistory(tx, tournamentId);
    const outcome = format === 'arena'
      ? pairArena(seeds, previous, colours, roundNo)
      : pairSwiss(seeds, previous, colours, roundNo, { allowBye: true });

    const timeControl = tournament.time_control as TimeControl;
    const mode = String(tournament.mode) as OperatingMode;
    for (const pair of outcome.pairs) {
      await this.createTournamentGame(tx, {
        tournament, pair, timeControl, mode, stake, feeBps, roundNo,
      });
    }

    if (format === 'swiss' && outcome.bye === null && seeds.length % 2 === 1) {
      const byes = await tx.query<Row>('SELECT user_id FROM tournament_byes WHERE tournament_id = $1', [tournamentId]);
      const byesAlready = new Set(byes.rows.map((row) => String(row.user_id)));
      const chosen = chooseBye(seeds.filter((seed) => !outcome.pairs.some(
        (pair) => pair.whiteId === seed.userId || pair.blackId === seed.userId,
      )), byesAlready, roundNo);
      if (chosen) {
        await awardBye(tx, { tournamentId, userId: chosen, roundNo, points: Number(tournament.bye_points) });
        await notify(tx, chosen, {
          type: 'tournament_bye',
          title: 'Tournament bye',
          body: `Round ${roundNo}: you received a bye (${Number(tournament.bye_points)} points). No stake is charged.`,
          link: `/tournaments/${tournamentId}`,
        });
      }
    }
    if (format === 'swiss' && outcome.bye) {
      await awardBye(tx, { tournamentId, userId: outcome.bye, roundNo, points: Number(tournament.bye_points) });
      await notify(tx, outcome.bye, {
        type: 'tournament_bye',
        title: 'Tournament bye',
        body: `Round ${roundNo}: you received a bye (${Number(tournament.bye_points)} points). No stake is charged.`,
        link: `/tournaments/${tournamentId}`,
      });
    }

    await tx.query(
      `INSERT INTO tournament_rounds (id, tournament_id, round_no, status)
       VALUES ($1,$2,$3,'open') ON CONFLICT (tournament_id, round_no) DO NOTHING`,
      [uuid(), tournamentId, roundNo],
    );
    await audit(tx, 'tournament.paired', 'tournament', tournamentId, {
      roundNo, pairs: outcome.pairs.length, bye: outcome.bye, entrants: seeds.length,
      format, paused: excluded.size,
    }, { type: 'user', id: actorId });
    this.log.info({ tournamentId, roundNo, pairs: outcome.pairs.length }, 'tournament round paired');
  }

  /**
   * Create one board. For a staked tournament this is where the per-game escrow
   * happens: the same terms object, the same ledger, one journal per game.
   */
  private async createTournamentGame(
    tx: Queryable,
    input: {
      tournament: Row; pair: { roundNo: number; boardNo: number; whiteId: string; blackId: string };
      timeControl: TimeControl; mode: OperatingMode; stake: number; feeBps: number; roundNo: number;
    },
  ): Promise<void> {
    const { pair, tournament } = input;
    const tournamentId = String(tournament.id);
    let terms: CompetitionTerms | undefined;
    if (input.stake > 0) {
      terms = quoteTerms(input.stake, input.feeBps);
    }
    const termsHash = terms ? `v${TERMS_VERSION}:${terms.stakeCents}:${terms.feeBps}:${tournamentId}:${input.roundNo}` : undefined;
    const created = await this.games.createGame({
      whiteId: pair.whiteId, blackId: pair.blackId, mode: input.mode, timeControl: input.timeControl,
      tournamentId, terms, termsHash,
    }, tx);

    if (terms) {
      const white = await this.ledger.ensureUserAccounts(tx, pair.whiteId, LEDGER_BASE_CURRENCY);
      const black = await this.ledger.ensureUserAccounts(tx, pair.blackId, LEDGER_BASE_CURRENCY);
      const berserkExtra = tournament.allow_berserk ? BERSERK_RESERVE_CENTS : 0;
      const entries = await tx.query<Row>(
        `SELECT user_id, berserk_opt_in FROM tournament_entries
          WHERE tournament_id = $1 AND user_id IN ($2,$3)`, [tournamentId, pair.whiteId, pair.blackId],
      );
      const optIn = new Map(entries.rows.map((row) => [String(row.user_id), Boolean(row.berserk_opt_in)]));
      const whiteExtra = optIn.get(pair.whiteId) ? berserkExtra : 0;
      const blackExtra = optIn.get(pair.blackId) ? berserkExtra : 0;
      const stake = terms.stakeCents;
      await this.ledger.postTransaction({
        type: 'stake_reservation',
        reference: `RSV-T-${created.gameId}`,
        idempotencyKey: `reservation:tournament:${created.gameId}`,
        description: `Tournament board ${input.roundNo}.${pair.boardNo}: two ${stake} cent stakes reserved`,
        entries: [
          { accountId: white.availableId, amountCents: -(stake + whiteExtra) },
          { accountId: white.reservedId, amountCents: stake + whiteExtra },
          { accountId: black.availableId, amountCents: -(stake + blackExtra) },
          { accountId: black.reservedId, amountCents: stake + blackExtra },
        ],
        currency: LEDGER_BASE_CURRENCY,
        gameId: created.gameId,
        metadata: { tournamentId, roundNo: input.roundNo, boardNo: pair.boardNo, berserk: { whiteExtra, blackExtra } },
      }, tx);
      if (tournament.allow_berserk) {
        for (const [userId, extra] of [[pair.whiteId, whiteExtra], [pair.blackId, blackExtra]] as const) {
          await tx.query(
            `INSERT INTO game_berserk (game_id, user_id, consented_at, reserve_cents)
             VALUES ($1,$2,$3,$4) ON CONFLICT (game_id, user_id) DO NOTHING`,
            [created.gameId, userId, optIn.get(userId) ? new Date().toISOString() : null, extra],
          );
        }
      }
    }

    await tx.query(
      `INSERT INTO tournament_pairings
        (id, tournament_id, round_no, board_no, white_id, black_id, game_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [uuid(), tournamentId, input.roundNo, pair.boardNo, pair.whiteId, pair.blackId, created.gameId],
    );
    const link = `/game/${created.gameId}`;
    await notify(tx, pair.whiteId, {
      type: 'tournament_pairing', title: 'Tournament pairing',
      body: `Round ${input.roundNo}, board ${pair.boardNo}: you play White.`, link,
    });
    await notify(tx, pair.blackId, {
      type: 'tournament_pairing', title: 'Tournament pairing',
      body: `Round ${input.roundNo}, board ${pair.boardNo}: you play Black.`, link,
    });
  }

  private async pairingsFromTx(tx: Queryable, tournamentId: string, roundNo?: number): Promise<TournamentPairing[]> {
    const params: unknown[] = [tournamentId];
    let clause = '';
    if (roundNo !== undefined) { params.push(roundNo); clause = 'AND tp.round_no = $2'; }
    const result = await tx.query<Row>(`
      SELECT tp.*, wu.username AS white_username, bu.username AS black_username
      FROM tournament_pairings tp
      JOIN users wu ON wu.id = tp.white_id JOIN users bu ON bu.id = tp.black_id
      WHERE tp.tournament_id = $1 ${clause}
      ORDER BY tp.round_no DESC, tp.board_no ASC`, params);
    return result.rows.map((row) => ({
      id: String(row.id), roundNo: Number(row.round_no), boardNo: Number(row.board_no),
      whiteId: String(row.white_id), whiteUsername: String(row.white_username),
      blackId: String(row.black_id), blackUsername: String(row.black_username),
      gameId: row.game_id ? String(row.game_id) : null,
      result: row.result ? String(row.result) : null,
      createdAt: new Date(String(row.created_at)).toISOString(),
    }));
  }

  async standings(tournamentId: string): Promise<TournamentStanding[]> {
    return this.standingsInTx(this.db, tournamentId);
  }

  private async standingsInTx(reader: Queryable, tournamentId: string): Promise<TournamentStanding[]> {
    const entries = await reader.query<Row>(`
      SELECT te.user_id, te.points, te.status, te.byes, u.username, u.country, u.country_shared, p.rating
      FROM tournament_entries te
      JOIN users u ON u.id = te.user_id
      JOIN profiles p ON p.user_id = te.user_id
      WHERE te.tournament_id = $1 AND te.status = 'active'`, [tournamentId]);
    const pairings = await reader.query<Row>(`
      SELECT white_id, black_id, result FROM tournament_pairings
       WHERE tournament_id = $1 AND result IS NOT NULL`, [tournamentId]);
    const seeded = entries.rows.map((row) => ({
      userId: String(row.user_id), points: Number(row.points), rating: Number(row.rating),
    }));
    const results = pairings.rows.map((row) => {
      const result = String(row.result);
      return {
        whiteId: String(row.white_id), blackId: String(row.black_id),
        whitePoints: result === 'white' ? 2 : result === 'draw' ? 1 : 0,
        blackPoints: result === 'black' ? 2 : result === 'draw' ? 1 : 0,
      };
    });
    const breaks = tieBreaks(seeded, results);
    const ranked = [...entries.rows].sort((a, b) => {
      const userA = String(a.user_id), userB = String(b.user_id);
      const points = Number(b.points) - Number(a.points);
      if (points) return points;
      const buch = (breaks.get(userB)?.buchholz ?? 0) - (breaks.get(userA)?.buchholz ?? 0);
      if (buch) return buch;
      const sb = (breaks.get(userB)?.sonnebornBerger ?? 0) - (breaks.get(userA)?.sonnebornBerger ?? 0);
      if (sb) return sb;
      return Number(b.rating) - Number(a.rating) || userA.localeCompare(userB);
    });
    return ranked.map((row, index) => ({
      rank: index + 1,
      userId: String(row.user_id),
      username: String(row.username),
      country: String(row.country),
      countryShared: Boolean(row.country_shared),
      rating: Number(row.rating),
      points: Number(row.points),
      status: String(row.status),
    }));
  }

  /** Director finishes the event. Prizes are created here, held where needed. */
  async finish(userId: string, tournamentId: string): Promise<{ prizes: number }> {
    return this.db.transaction(async (tx) => {
      const tournament = await this.lockTournament(tx, tournamentId);
      await this.assertDirector(tx, tournament, userId);
      if (String(tournament.status) === 'finished') throw conflict('This tournament is already finished.');
      const currentRound = Number(tournament.current_round);
      if (currentRound > 0 && !(await this.roundComplete(tx, tournamentId, currentRound))) {
        throw conflict('Finish the open games before closing the tournament.');
      }
      const prizes = await this.finishInTx(tx, tournament, userId);
      return { prizes };
    });
  }

  private async finishInTx(tx: Queryable, tournament: Row, actorId: string): Promise<number> {
    const tournamentId = String(tournament.id);
    await tx.query(`UPDATE tournaments SET status = 'finished', updated_at = now() WHERE id = $1`, [tournamentId]);
    await tx.query(`UPDATE tournament_rounds SET status = 'complete', closed_at = now()
                     WHERE tournament_id = $1 AND status = 'open'`, [tournamentId]);
    await audit(tx, 'tournament.finished', 'tournament', tournamentId, {}, { type: 'user', id: actorId });
    if (!tournament.is_sponsored) return 0;
    const standings = await this.standingsInTx(tx, tournamentId);
    const restricted = await tx.query<Row>(
      `SELECT user_id FROM player_fair_play_state WHERE status = 'restricted'`, [],
    );
    const restrictedIds = new Set(restricted.rows.map((row) => String(row.user_id)));
    const created = await this.money.createPrizesForTournament(tx, tournamentId, standings.map((row) => ({
      userId: row.userId,
      fairPlayRestricted: restrictedIds.has(row.userId),
    })));
    return created;
  }

  /** Cancel and return sponsor money. Nothing is confiscated from players. */
  async cancel(userId: string, tournamentId: string, reason: string): Promise<{ returnedCents: number }> {
    return this.db.transaction(async (tx) => {
      const tournament = await this.lockTournament(tx, tournamentId);
      await this.assertDirector(tx, tournament, userId);
      if (String(tournament.status) === 'finished') throw conflict('A finished tournament cannot be cancelled.');
      const open = await tx.query<Row>(
        `SELECT 1 FROM tournament_pairings tp JOIN games g ON g.id = tp.game_id
          WHERE tp.tournament_id = $1 AND g.status = 'active' LIMIT 1`, [tournamentId]);
      if (open.rows.length) throw conflict('Finish or void the open boards before cancelling.');
      await tx.query(`UPDATE tournaments SET status = 'cancelled', cancelled_at = now(), updated_at = now() WHERE id = $1`, [tournamentId]);
      await audit(tx, 'tournament.cancelled', 'tournament', tournamentId, { reason }, { type: 'user', id: userId });
      if (!tournament.is_sponsored) return { returnedCents: 0 };
      return this.money.returnSponsorFunds(userId, tournamentId, reason, tx);
    });
  }

  /**
   * Recovery: called on read so a tournament interrupted by a crash or a
   * redeploy still knows where it is. It never advances a round on its own —
   * it only closes what is provably complete and reports the rest.
   */
  async resume(tournamentId: string): Promise<{ openRound: number | null; complete: boolean }> {
    const tournament = await this.db.query<Row>('SELECT * FROM tournaments WHERE id = $1', [tournamentId]);
    if (!tournament.rows.length) throw notFound('Tournament not found');
    const row = tournament.rows[0];
    if (String(row.status) !== 'active') return { openRound: null, complete: true };
    const roundNo = Number(row.current_round);
    const complete = await this.roundComplete(this.db, tournamentId, roundNo);
    if (complete) {
      await this.db.query(
        `UPDATE tournament_rounds SET status = 'complete', closed_at = COALESCE(closed_at, now())
          WHERE tournament_id = $1 AND round_no = $2 AND status = 'open'`,
        [tournamentId, roundNo],
      );
    }
    return { openRound: complete ? null : roundNo, complete };
  }

  async get(tournamentId: string): Promise<{
    tournament: TournamentView;
    standings: TournamentStanding[];
    pairings: TournamentPairing[];
    eligibility?: TournamentEligibility;
  }> {
    const result = await this.db.query<Row>(`
      SELECT t.*, cu.username AS creator_username,
             (SELECT COUNT(*)::int FROM tournament_entries te
              WHERE te.tournament_id = t.id AND te.status = 'active') AS entrants
      FROM tournaments t JOIN users cu ON cu.id = t.created_by WHERE t.id = $1`, [tournamentId]);
    if (!result.rows.length) throw notFound('Tournament not found');
    await this.resume(tournamentId);
    return {
      tournament: await this.viewFromRow(result.rows[0]),
      standings: await this.standings(tournamentId),
      pairings: await this.pairingsFromTx(this.db, tournamentId),
    };
  }
}
