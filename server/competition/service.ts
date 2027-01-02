import crypto from 'node:crypto';
import {
  TIME_PRESETS,
  canonicalTerms, formatMoney, quoteTerms, TERMS_VERSION, LEDGER_BASE_CURRENCY,
  type ChallengeKind, type ChallengeView, type CompetitionTerms, type TimeControl,
  type OperatingMode, type BerserkState,
} from '../../shared/contracts.js';
import {
  challengeCreateSchema, matchmakingSchema, normalizeTimeControl, quoteSchema,
} from '../../shared/validation.js';
import {
  DIRECT_CHALLENGE_PENDING_LIMIT, DIRECT_CHALLENGE_REPEAT_MS, DIRECT_CHALLENGE_TTL_MS,
  DIRECT_RATED_PAIR_DAILY_CAP, MAX_ACTIVE_GAMES, OPEN_CHALLENGE_TTL_MS, QUICK_MATCH_STALE_MS,
  type CancelMatchResult,
} from '../../shared/matchmaking.js';
import type { Database, Queryable, Row } from '../db/client.js';
import type { ComplianceState } from '../config/compliance.js';
import { env } from '../config/env.js';
import { badRequest, conflict, forbidden, isUniqueViolation, notFound } from '../services/errors.js';
import { audit, notify } from '../services/audit.js';
import { uuid, randomToken, sha256 } from '../services/ids.js';
import type { AppLogger } from '../services/logger.js';
import { BERSERK_RESERVE_CENTS, berserkTable } from '../finance/berserk.js';
import type { AuthService } from '../auth/service.js';
import type { ConfigService } from '../services/config-service.js';
import type { GameService } from '../games/service.js';
import type { LedgerService } from '../finance/ledger.js';
import type { EligibilityService } from '../eligibility/service.js';
import type { PlayerDirectoryService } from '../users/directory.js';

interface QuoteContext {
  context: 'challenge' | 'matchmaking';
  kind: ChallengeKind;
  opponentUsername?: string;
  timeControl: TimeControl;
  stakeCents: number;
  feeBps: number;
  ratingRange: number;
  mode: OperatingMode;
  terms: CompetitionTerms | null;
}

export class CompetitionService {
  /** Unfinished boards one player may hold at once; shared with the UI banner. */
  readonly maxActiveGames = env.maxActiveGames ?? MAX_ACTIVE_GAMES;

  constructor(
    private readonly db: Database,
    private readonly ledger: LedgerService,
    private readonly games: GameService,
    private readonly auth: AuthService,
    private readonly config: ConfigService,
    private readonly eligibility: EligibilityService,
    private readonly compliance: ComplianceState,
    private readonly log: AppLogger,
    /** Blocks, opt-outs and presence. */
    private readonly directory: PlayerDirectoryService,
  ) {}

  private modeFor(stakeCents: number): OperatingMode {    if (stakeCents === 0) return 'free';
    if (!this.compliance.competitionsEnabled) {
      throw forbidden('Paid competitions are disabled in free-chess mode');
    }
    if (this.compliance.testMode) return 'test';
    if (!this.compliance.realMoneyEnabled) {
      throw forbidden(`Real-money competitions are not authorised: ${this.compliance.blockers.join('; ')}`);
    }
    return 'real';
  }

  private agreementPayload(ctx: QuoteContext): string {
    return JSON.stringify({
      schema: 'rookstone-agreement-v1',
      context: ctx.context, kind: ctx.kind, opponent: ctx.opponentUsername ?? null,
      timeControl: ctx.timeControl, stakeCents: ctx.stakeCents, feeBps: ctx.feeBps,
      ratingRange: ctx.ratingRange, mode: ctx.mode,
      terms: ctx.terms ? canonicalTerms(ctx.terms) : null,
      termsVersion: TERMS_VERSION,
    });
  }

  termsHash(ctx: QuoteContext): string { return sha256(this.agreementPayload(ctx)); }

  async quote(input: unknown, viewerId?: string | null): Promise<{
    terms: CompetitionTerms | null;
    termsHash: string | null;
    feeBps: number;
    mode: OperatingMode;
    label: string;
    disclosures: string[];
    allowed: boolean;
    blockers: string[];
  }> {
    const data = quoteSchema.parse(input);
    const timeControl = normalizeTimeControl(data.timeControl);
    const feeBps = await this.config.commissionBps();
    const mode: OperatingMode = data.stakeCents === 0 ? 'free'
      : this.compliance.testMode ? 'test'
        : this.compliance.realMoneyEnabled ? 'real' : 'free';
    const terms = data.stakeCents > 0 ? quoteTerms(data.stakeCents, feeBps) : null;
    const eligibility = await this.eligibility.stateFor(viewerId);
    const blockers: string[] = [];
    if (data.stakeCents > 0) {
      if (!this.compliance.competitionsEnabled) blockers.push('Paid competitions are disabled in free-chess mode.');
      if (mode === 'real' && !this.compliance.realMoneyEnabled) blockers.push(...this.compliance.blockers);
      if (!eligibility.freePlay.allowed) blockers.push(eligibility.freePlay.reason);
      if (mode === 'test' && !eligibility.policy.permittedCompetitionTypes.includes('test')) {
        blockers.push(`Internal test-credit matches are not permitted in ${eligibility.policy.label}.`);
      }
      if (mode === 'real') blockers.push(...eligibility.moneyMatches.blockers);
      if (!viewerId) blockers.push('Sign in and verify eligibility before entering a money match.');
    }
    const allowed = data.stakeCents === 0 || blockers.length === 0;
    const ctx: QuoteContext = {
      context: data.context, kind: data.kind, opponentUsername: data.opponentUsername,
      timeControl, stakeCents: data.stakeCents, feeBps, ratingRange: data.ratingRange, mode, terms,
    };
    const disclosures = terms ? [
      `Each player commits ${formatMoney(terms.stakeCents, terms.currency)}; the total pot is ${formatMoney(terms.potCents, terms.currency)}.`,
      `Platform commission is ${(terms.feeBps / 100).toFixed(2)}% = ${formatMoney(terms.feeCents, terms.currency)}, charged only on a decisive result.`,
      `The winner receives ${formatMoney(terms.payoutCents, terms.currency)}. A draw or void refunds both ${formatMoney(terms.stakeCents, terms.currency)} stakes with no commission.`,
      mode === 'test' ? 'INTERNAL TEST CREDITS ONLY: no real money is used or withdrawable.' : 'Funds are reserved atomically and only released by the authoritative game result.',
    ] : ['This is a free chess game. No funds are reserved and no fee is charged.'];
    return {
      terms, termsHash: terms ? this.termsHash(ctx) : null,
      feeBps, mode,
      label: mode === 'test' ? 'Internal test credits' : mode === 'real' ? 'Authorised USD competition' : 'Free chess',
      disclosures, allowed, blockers: allowed ? [] : [...new Set(blockers)],
    };
  }

  private async assertEligible(userId: string, stakeCents: number): Promise<void> {
    const mode = stakeCents === 0 ? 'free' : this.modeFor(stakeCents);
    await this.eligibility.assertCompetitionAllowed(userId, mode, stakeCents);
    if (stakeCents > 0) {
      // Fair-play enforcement. A restriction pauses staked play only: free games,
      // puzzles and analysis stay open, so an innocent player can keep playing
      // while a review is settled. The reason is deliberately not the evidence.
      const restricted = await this.db.query<Row>(
        `SELECT 1 FROM player_fair_play_state
          WHERE user_id = $1 AND status = 'restricted'
            AND (restricted_until IS NULL OR restricted_until > now()) LIMIT 1`,
        [userId],
      );
      if (restricted.rows.length) {
        throw forbidden('Staked games are paused on this account while a fair-play review is open. Free games, puzzles and analysis are unaffected, and support can look at the case with you.');
      }
    }
    if (stakeCents === 0) return;
    await this.auth.assertNotRestricted(userId, stakeCents);
    const currency = await this.eligibility.userCurrency(userId);
    const wallet = await this.ledger.walletView(userId, currency);
    if (wallet.availableCents < stakeCents) {
      throw conflict(`Insufficient available funds: ${formatMoney(wallet.availableCents, currency)} available, ${formatMoney(stakeCents, currency)} required`);
    }
  }

  /**
   * Activate Money Berserk. Consent only makes the option available; this is the
   * player's own decision, it must arrive before their first move, and the server
   * — not the browser — decides whether it is allowed.
   */
  async activateBerserk(userId: string, gameId: string): Promise<{ activated: boolean }> {
    return this.db.transaction(async (tx) => {
      const game = await tx.query<Row>(
        `SELECT id, status, white_id, black_id FROM games WHERE id = $1 FOR UPDATE`, [gameId],
      );
      if (!game.rows.length) throw notFound('Game not found');
      const row = game.rows[0];
      if (String(row.status) !== 'active') throw conflict('Berserk can only be activated in an active game');
      if (userId !== String(row.white_id) && userId !== String(row.black_id)) {
        throw forbidden('You are not a player in this game');
      }
      const consent = await tx.query<Row>(
        'SELECT consented_at, activated_at FROM game_berserk WHERE game_id = $1 AND user_id = $2',
        [gameId, userId],
      );
      if (!consent.rows.length || !consent.rows[0].consented_at) {
        throw conflict('Money Berserk was not mutually agreed for this game');
      }
      if (consent.rows[0].activated_at) return { activated: true };
      const moved = await tx.query<Row>('SELECT 1 FROM moves WHERE game_id = $1 AND by_user_id = $2 LIMIT 1', [gameId, userId]);
      if (moved.rows.length) throw conflict('Berserk must be activated before your first move');
      await tx.query('UPDATE game_berserk SET activated_at = now() WHERE game_id = $1 AND user_id = $2', [gameId, userId]);
      await audit(tx, 'berserk.activated', 'game', gameId, { userId }, { type: 'user', id: userId });
      return { activated: true };
    });
  }

  /** What each player agreed to and activated, for the board and the settlement. */
  async berserkState(gameId: string): Promise<BerserkState> {
    const rows = await this.db.query<Row>(
      `SELECT gb.user_id, gb.consented_at, gb.activated_at, gb.reserve_cents, u.username
         FROM game_berserk gb JOIN users u ON u.id = gb.user_id
        WHERE gb.game_id = $1`, [gameId],
    );
    return {
      enabled: rows.rows.length > 0,
      reserveCents: BERSERK_RESERVE_CENTS,
      players: rows.rows.map((row) => ({
        userId: String(row.user_id),
        username: String(row.username),
        consented: Boolean(row.consented_at),
        activated: Boolean(row.activated_at),
      })),
      table: berserkTable(),
    };
  }

  private async viewFromRow(row: Row): Promise<ChallengeView> {
    const creator = await this.db.query<Row>(`
      SELECT u.id, u.username, p.rating FROM users u JOIN profiles p ON p.user_id = u.id WHERE u.id = $1`, [row.creator_id]);
    let opponent: { id: string; username: string; rating: number } | null = null;
    if (row.opponent_id) {
      const result = await this.db.query<Row>(`
        SELECT u.id, u.username, p.rating FROM users u JOIN profiles p ON p.user_id = u.id WHERE u.id = $1`, [row.opponent_id]);
      if (result.rows[0]) opponent = {
        id: String(result.rows[0].id), username: String(result.rows[0].username), rating: Number(result.rows[0].rating),
      };
    }
    const c = creator.rows[0];
    const rating = Number(c?.rating ?? 1500);
    const range = Number(row.rating_range ?? 300);
    return {
      id: String(row.id), kind: row.kind as ChallengeKind,
      creator: { id: String(row.creator_id), username: String(c?.username ?? 'Unknown'), rating },
      opponent,
      timeControl: row.time_control as TimeControl,
      stakeCents: Number(row.stake_cents),
      terms: (row.terms as CompetitionTerms | null) ?? null,
      ratingMin: Math.max(100, rating - range), ratingMax: rating + range,
      status: row.status as ChallengeView['status'],
      expiresAt: String(row.expires_at), createdAt: String(row.created_at),
      inviteUrl: null, gameId: row.game_id ? String(row.game_id) : null,
      requiresAcceptance: Number(row.stake_cents) > 0,
      allowBerserk: Boolean(row.allow_berserk) && Number(row.stake_cents) > 0,
      creatorColor: (row.creator_color as ChallengeView['creatorColor']) ?? 'random',
      // Older rows predate the column; anything without an explicit false is rated.
      rated: row.rated !== false,
    };
  }

  async createChallenge(userId: string, input: unknown): Promise<{ challenge: ChallengeView; inviteUrl: string | null; quote: Awaited<ReturnType<CompetitionService['quote']>> }> {
    const data = challengeCreateSchema.parse(input);
    // A direct challenge is a nudge to a friend, not a staked contract. The rule
    // is checked before anything about money or eligibility, because it is about
    // the shape of the request: no balance, however large, makes it valid.
    if (data.kind === 'direct' && data.stakeCents > 0) {
      throw badRequest('Direct challenges cannot carry a stake. Post an open challenge instead.');
    }
    const timeControl = normalizeTimeControl(data.timeControl);
    const quote = await this.quote({
      context: 'challenge', kind: data.kind, opponentUsername: data.opponentUsername,
      timeControl: data.timeControl, stakeCents: data.stakeCents, ratingRange: data.ratingRange,
    }, userId);
    if (data.stakeCents > 0 && !quote.allowed) {
      throw forbidden(`Money matches are not available: ${quote.blockers.join('; ')}`);
    }
    if (quote.terms && data.acceptedTermsHash !== quote.termsHash) {
      throw badRequest('You must review and accept the exact disclosed competition terms');
    }
    await this.assertEligible(userId, data.stakeCents);
    const openCount = await this.db.query<Row>(
      `SELECT COUNT(*)::int AS n FROM challenges WHERE creator_id = $1 AND status = 'open' AND expires_at > now()`,
      [userId],
    );
    if (Number(openCount.rows[0]?.n ?? 0) >= 5) throw conflict('Too many open challenges. Cancel one first.');

    let opponentId: string | null = null;
    let rated = data.rated;
    if (data.kind === 'direct') {
      const result = await this.db.query<Row>('SELECT id, status FROM users WHERE lower(username) = lower($1)', [data.opponentUsername]);
      if (!result.rows.length) throw notFound('Opponent not found');
      if (String(result.rows[0].id) === userId) throw conflict('You cannot challenge yourself');
      if (result.rows[0].status !== 'active') throw forbidden('That account is not active');
      opponentId = String(result.rows[0].id);

      // Blocks, opt-outs and closed accounts all answer with the same refusal, so
      // that being blocked is not something a challenger can measure.
      await this.directory.assertCanChallenge(userId, opponentId);

      const pending = await this.db.query<Row>(
        `SELECT COUNT(*)::int AS n FROM challenges
          WHERE creator_id = $1 AND kind = 'direct' AND status = 'open' AND expires_at > now()`,
        [userId],
      );
      if (Number(pending.rows[0]?.n ?? 0) >= DIRECT_CHALLENGE_PENDING_LIMIT) {
        throw conflict('You already have several invitations waiting. Give them a moment to be answered.');
      }
      // Asking the same person over and over is a way of using the invite as a
      // notification, so the same pair may only be invited once per window.
      const repeat = await this.db.query<Row>(
        `SELECT created_at FROM challenges
          WHERE creator_id = $1 AND opponent_id = $2 AND kind = 'direct'
            AND created_at > now() - ($3::bigint || ' milliseconds')::interval
          ORDER BY created_at DESC LIMIT 1`,
        [userId, opponentId, DIRECT_CHALLENGE_REPEAT_MS],
      );
      if (repeat.rows.length) {
        throw conflict('You just invited this player. Wait a few minutes before asking again.');
      }
      // Rating farming: after a few rated direct games in a day, the same pair's
      // rematches are still real games, they just stop moving the ratings.
      if (rated) {
        const counted = await this.db.query<Row>(
          `SELECT COUNT(*)::int AS n FROM games g
             JOIN challenges c ON c.id = g.challenge_id
            WHERE c.kind = 'direct' AND c.rated AND g.status = 'finished'
              AND g.started_at > now() - interval '24 hours'
              AND ((g.white_id = $1 AND g.black_id = $2) OR (g.white_id = $2 AND g.black_id = $1))`,
          [userId, opponentId],
        );
        if (Number(counted.rows[0]?.n ?? 0) >= DIRECT_RATED_PAIR_DAILY_CAP) rated = false;
      }
    }
    const challengeId = uuid();
    const inviteToken = data.kind === 'open' ? null : randomToken(24);
    const ttl = data.kind === 'direct' ? DIRECT_CHALLENGE_TTL_MS : OPEN_CHALLENGE_TTL_MS;
    const expiresAt = new Date(Date.now() + ttl);
    await this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO challenges
          (id, creator_id, opponent_id, kind, invite_token_hash, time_control, stake_cents,
           fee_bps, terms, terms_hash, rating_range, creator_color, rated,
           allow_berserk, berserk_consent_creator, status, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15,'open',$16)`,
        [challengeId, userId, opponentId, data.kind, inviteToken ? sha256(inviteToken) : null,
          JSON.stringify(timeControl), data.stakeCents, quote.feeBps,
          JSON.stringify(quote.terms), quote.termsHash, data.ratingRange, data.creatorColor,
          rated, data.allowBerserk && data.stakeCents > 0, data.allowBerserk && data.stakeCents > 0,
          expiresAt.toISOString()],
      );
      if (quote.terms && quote.termsHash) {
        await tx.query(
          `INSERT INTO competition_agreements (id, challenge_id, user_id, terms_hash, terms)
           VALUES ($1,$2,$3,$4,$5::jsonb)`,
          [uuid(), challengeId, userId, quote.termsHash, JSON.stringify(quote.terms)],
        );
      }
      if (inviteToken) {
        await tx.query(
          `INSERT INTO game_invitations (id, challenge_id, invitee_id, token_hash, expires_at)
           VALUES ($1,$2,$3,$4,$5)`,
          [uuid(), challengeId, opponentId, sha256(inviteToken), expiresAt.toISOString()],
        );
      }
      await audit(tx, 'challenge.created', 'challenge', challengeId, {
        kind: data.kind, stakeCents: data.stakeCents, mode: quote.mode, termsHash: quote.termsHash,
        rated, opponentId,
      }, { type: 'user', id: userId });
    });
    const challenge = await this.getChallenge(challengeId, userId);
    return {
      challenge,
      inviteUrl: inviteToken ? `${env.publicOrigin}/c/${inviteToken}` : null,
      quote,
    };
  }

  /**
   * One challenge, if the caller may see it.
   *
   * A direct challenge is between two named people, so it is only visible to
   * them. Omitting the viewer is how the server itself reads a row (a broadcast
   * needs the payload); a route always passes the session id, and `''` for a
   * visitor, so a stranger gets the same 404 as for an id that does not exist.
   */
  async getChallenge(challengeId: string, viewerId?: string): Promise<ChallengeView> {
    const result = await this.db.query<Row>('SELECT * FROM challenges WHERE id = $1', [challengeId]);
    if (!result.rows.length) throw notFound('Challenge not found');
    const row = result.rows[0];
    if (viewerId !== undefined && String(row.kind) === 'direct') {
      const allowed = viewerId !== '' && (String(row.creator_id) === viewerId || String(row.opponent_id ?? '') === viewerId);
      if (!allowed) throw notFound('Challenge not found');
    }
    return this.viewFromRow(row);
  }

  async getChallengeByInvite(token: string): Promise<ChallengeView> {
    const result = await this.db.query<Row>(
      'SELECT * FROM challenges WHERE invite_token_hash = $1', [sha256(token)],
    );
    if (!result.rows.length) throw notFound('Invitation not found');
    const row = result.rows[0];
    if (row.status !== 'open' || new Date(String(row.expires_at)).getTime() <= Date.now()) {
      throw conflict('This invitation has expired or was used');
    }
    return this.viewFromRow(row);
  }

  async createInvite(userId: string, challengeId: string): Promise<string> {
    const result = await this.db.query<Row>('SELECT creator_id, expires_at, status FROM challenges WHERE id = $1', [challengeId]);
    if (!result.rows.length) throw notFound('Challenge not found');
    if (String(result.rows[0].creator_id) !== userId) throw forbidden('Only the creator can create an invitation');
    if (result.rows[0].status !== 'open') throw conflict('This challenge is no longer open');
    const token = randomToken(24);
    // timestamptz round-trips through the drivers as a JS Date; String(date)
    // ("Sat Jan 02 2027 …") is rejected by Postgres (22007), which 500'd every
    // invite creation. Always hand the database an ISO timestamp.
    const rawExpiry = result.rows[0].expires_at;
    const expiresAt = rawExpiry instanceof Date ? rawExpiry.toISOString() : new Date(String(rawExpiry)).toISOString();
    await this.db.transaction(async (tx) => {
      await tx.query('UPDATE game_invitations SET status = $2 WHERE challenge_id = $1', [challengeId, 'revoked']);
      await tx.query('UPDATE challenges SET invite_token_hash = $2 WHERE id = $1', [challengeId, sha256(token)]);
      await tx.query(
        `INSERT INTO game_invitations (id, challenge_id, token_hash, expires_at)
         VALUES ($1,$2,$3,$4)`, [uuid(), challengeId, sha256(token), expiresAt],
      );
      await audit(tx, 'challenge.invite_rotated', 'challenge', challengeId, {}, { type: 'user', id: userId });
    });
    return `${env.publicOrigin}/c/${token}`;
  }

  async listChallenges(filters: {
    status?: string; kind?: string; timeCategory?: string; stakeCents?: number;
    search?: string; sort?: string; limit?: number; offset?: number;
  } = {}): Promise<{ items: ChallengeView[]; total: number; limit: number; offset: number }> {
    await this.expireChallenges();
    const params: unknown[] = [];
    // The open board is for games anyone may accept. A direct challenge names one
    // opponent and belongs in that player's inbox, not in the public feed.
    const clauses: string[] = [`c.status = 'open'`, `c.kind <> 'direct'`];
    if (filters.kind) { params.push(filters.kind); clauses.push(`c.kind = $${params.length}`); }
    if (filters.timeCategory) { params.push(filters.timeCategory); clauses.push(`c.time_control->>'category' = $${params.length}`); }
    if (filters.stakeCents !== undefined) { params.push(filters.stakeCents); clauses.push(`c.stake_cents = $${params.length}`); }
    if (filters.search) {
      params.push(`%${filters.search.toLowerCase()}%`);
      clauses.push(`(lower(cu.username) LIKE $${params.length} OR lower(ou.username) LIKE $${params.length})`);
    }
    const where = clauses.join(' AND ');
    const count = await this.db.query<Row>(`
      SELECT COUNT(*)::int AS total FROM challenges c
      JOIN users cu ON cu.id = c.creator_id
      LEFT JOIN users ou ON ou.id = c.opponent_id WHERE ${where}`, params);
    const sort = filters.sort === 'stake' ? 'c.stake_cents DESC, c.created_at DESC'
      : filters.sort === 'rating' ? 'cp.rating DESC, c.created_at DESC'
        : filters.sort === 'expiry' ? 'c.expires_at ASC'
          : 'c.created_at DESC';
    const limit = Math.min(Math.max(filters.limit ?? 20, 1), 100);
    const offset = Math.max(filters.offset ?? 0, 0);
    const result = await this.db.query<Row>(`
      SELECT c.* FROM challenges c
      JOIN users cu ON cu.id = c.creator_id
      JOIN profiles cp ON cp.user_id = c.creator_id
      LEFT JOIN users ou ON ou.id = c.opponent_id
      WHERE ${where} ORDER BY ${sort} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]);
    const items = await Promise.all(result.rows.map((r) => this.viewFromRow(r)));
    return { items, total: Number(count.rows[0]?.total ?? 0), limit, offset };
  }

  async cancelChallenge(userId: string, challengeId: string): Promise<void> {
    const result = await this.db.query(
      `UPDATE challenges SET status = 'cancelled' WHERE id = $1 AND creator_id = $2 AND status = 'open'`,
      [challengeId, userId],
    );
    if (!result.rowCount) throw conflict('Challenge could not be cancelled');
    await audit(this.db, 'challenge.cancelled', 'challenge', challengeId, {}, { type: 'user', id: userId });
  }

  /**
   * The direct challenges waiting for this player.
   *
   * Expiry is swept first so the inbox is a list of things that can still be
   * accepted, and the client can render it straight from one response — which is
   * also what makes "recover pending challenges after a refresh" work with no
   * stored client state.
   */
  async incomingChallenges(userId: string): Promise<{ items: ChallengeView[]; count: number }> {
    await this.expireChallenges();
    const result = await this.db.query<Row>(
      `SELECT * FROM challenges
        WHERE opponent_id = $1 AND kind = 'direct' AND status = 'open' AND expires_at > now()
        ORDER BY expires_at ASC
        LIMIT 20`, [userId],
    );
    const items = await Promise.all(result.rows.map((row) => this.viewFromRow(row)));
    return { items, count: items.length };
  }

  /**
   * The target politely says no.
   *
   * Only the invited player may decline, and only while the challenge is still
   * open: the row lock plus the status guard means a decline and an expiry (or a
   * decline and an accept) cannot both be recorded.
   */
  async declineChallenge(userId: string, challengeId: string): Promise<void> {
    const creatorId = await this.db.transaction(async (tx) => {
      const found = await tx.query<Row>('SELECT * FROM challenges WHERE id = $1 FOR UPDATE', [challengeId]);
      const challenge = found.rows[0];
      if (!challenge) throw notFound('Challenge not found');
      if (String(challenge.opponent_id ?? '') !== userId) throw forbidden('Only the invited player can decline this challenge');
      if (challenge.status !== 'open') throw conflict('This challenge is no longer open');
      if (new Date(String(challenge.expires_at)).getTime() <= Date.now()) {
        await tx.query(`UPDATE challenges SET status = 'expired' WHERE id = $1 AND status = 'open'`, [challengeId]);
        throw conflict('This challenge has expired');
      }
      const updated = await tx.query(
        `UPDATE challenges SET status = 'declined' WHERE id = $1 AND status = 'open'`,
        [challengeId],
      );
      if (!updated.rowCount) throw conflict('This challenge is no longer open');
      await tx.query(`UPDATE game_invitations SET status = 'revoked' WHERE challenge_id = $1 AND status = 'pending'`, [challengeId]);
      await audit(tx, 'challenge.declined', 'challenge', challengeId, {}, { type: 'user', id: userId });
      return String(challenge.creator_id);
    });
    await notify(this.db, creatorId, {
      type: 'challenge_declined', title: 'Invitation declined',
      body: 'They cannot play right now. Open a challenge and someone else can accept it.',
      link: '/play',
    });
  }

  async expireChallenges(): Promise<number> {
    const result = await this.db.query(
      `UPDATE challenges SET status = 'expired' WHERE status = 'open' AND expires_at <= now()`,
    );
    return result.rowCount;
  }

  private async reserveStakes(
    tx: Queryable,
    challengeId: string,
    whiteId: string,
    blackId: string,
    terms: CompetitionTerms,
    withBerserk = false,
  ): Promise<void> {
    const currency = String(terms.currency ?? LEDGER_BASE_CURRENCY).toUpperCase();
    const white = await this.ledger.ensureUserAccounts(tx, whiteId, currency);
    const black = await this.ledger.ensureUserAccounts(tx, blackId, currency);
    const stake = terms.stakeCents;
    // The stake is reserved once, never twice. Berserk adds only its own maximum
    // exposure, and only after both players agreed to it.
    const extra = withBerserk ? BERSERK_RESERVE_CENTS : 0;
    const entries = [
      { accountId: white.availableId, amountCents: -(stake + extra) },
      { accountId: white.reservedId, amountCents: stake + extra },
      { accountId: black.availableId, amountCents: -(stake + extra) },
      { accountId: black.reservedId, amountCents: stake + extra },
    ];
    await this.ledger.postTransaction({
      type: 'stake_reservation', reference: `RSV-${challengeId}`,
      idempotencyKey: `reservation:${challengeId}`,
      description: `Atomic reservation of two ${formatMoney(stake, currency)} stakes`,
      entries, currency, metadata: { challengeId, terms },
    }, tx);
  }

  private async assertAgreements(tx: Queryable, challengeId: string, expectedHash: string, userIds: string[]): Promise<void> {
    const result = await tx.query<Row>(
      'SELECT user_id, terms_hash, terms FROM competition_agreements WHERE challenge_id = $1', [challengeId],
    );
    for (const userId of userIds) {
      const row = result.rows.find((r) => String(r.user_id) === userId);
      if (!row) throw conflict('Both players must accept the same competition terms');
      if (String(row.terms_hash) !== expectedHash) throw conflict('Competition terms changed after acceptance');
    }
  }

  async acceptChallenge(
    userId: string,
    challengeId: string,
    input: { acceptedTermsHash?: string; inviteToken?: string; berserkConsent?: boolean },
  ): Promise<{ gameId: string; snapshot: Awaited<ReturnType<GameService['getSnapshot']>> }> {
    // Eligibility reads happen before the transaction to avoid nested reads on
    // a single embedded database connection. The financial checks inside the
    // transaction remain authoritative.
    const preflight = await this.db.query<Row>('SELECT stake_cents, status, creator_id FROM challenges WHERE id = $1', [challengeId]);
    if (!preflight.rows.length) throw notFound('Challenge not found');
    const preStake = Number(preflight.rows[0].stake_cents);
    const preMode = preStake === 0 ? 'free' : this.modeFor(preStake);
    await this.eligibility.assertCompetitionAllowed(userId, preMode, preStake);
    await this.eligibility.assertCompetitionAllowed(String(preflight.rows[0].creator_id), preMode, preStake);
    await this.auth.assertNotRestricted(userId, preStake);
    await this.auth.assertNotRestricted(String(preflight.rows[0].creator_id), preStake);
    const result = await this.db.transaction(async (tx) => {
      const found = await tx.query<Row>('SELECT * FROM challenges WHERE id = $1 FOR UPDATE', [challengeId]);
      const challenge = found.rows[0];
      if (!challenge) throw notFound('Challenge not found');
      if (challenge.status !== 'open') throw conflict('This challenge is no longer open');
      if (new Date(String(challenge.expires_at)).getTime() <= Date.now()) throw conflict('This challenge has expired');
      if (String(challenge.creator_id) === userId) throw conflict('You cannot accept your own challenge');
      if (challenge.opponent_id && String(challenge.opponent_id) !== userId) throw forbidden('This challenge is for a different player');
      if (challenge.kind === 'direct') {
        // A direct challenge is between the two named players and carries no
        // stake. Both rules are re-checked at accept time, not only at creation:
        // a block may have happened while the invitation was waiting.
        if (!challenge.opponent_id) throw forbidden('This invitation has no recipient');
        if (Number(challenge.stake_cents) > 0) throw forbidden('Direct challenges cannot carry a stake');
        const blocked = await this.directory.blockedBetween(String(challenge.creator_id), userId, tx);
        if (blocked) throw forbidden('This challenge can no longer be accepted');
      }
      if (challenge.kind === 'private') {
        if (!input.inviteToken || sha256(input.inviteToken) !== String(challenge.invite_token_hash)) {
          throw forbidden('A valid private invitation is required');
        }
      }
      // A player may keep several boards open (MAX_ACTIVE_GAMES), but a player
      // already at the cap is not handed a new one. The old limit of one made a
      // forgotten game block both Quick Match and every challenge with no way to
      // find it; the reply now carries the open games so the client can offer
      // Resume links instead of a dead end.
      const capped = await tx.query<Row>(
        `SELECT user_id FROM (
           SELECT white_id AS user_id FROM games
             WHERE white_id = ANY($1::uuid[]) AND status IN ('active', 'waiting')
           UNION ALL
           SELECT black_id AS user_id FROM games
             WHERE black_id = ANY($1::uuid[]) AND status IN ('active', 'waiting')
         ) open_games
         GROUP BY user_id HAVING COUNT(*) >= $2`,
        [[String(challenge.creator_id), userId], this.maxActiveGames],
      );
      if (capped.rows.length) {
        const who = String(capped.rows[0].user_id);
        const activeGames = await this.games.activeGamesFor([who], tx);
        throw conflict(
          who === userId
            ? `You have ${activeGames.length} active games. Finish one before accepting another.`
            : 'Your opponent has too many active games. Finish one before accepting another.',
          { activeGames: activeGames.map((game) => game.gameId), limited: 'max_active_games' },
        );
      }
      const stake = Number(challenge.stake_cents);
      const terms = (challenge.terms as CompetitionTerms | null) ?? null;
      if (terms && input.acceptedTermsHash !== String(challenge.terms_hash)) {
        throw badRequest('You must accept the exact disclosed competition terms');
      }
      const ratings = await tx.query<Row>(
        'SELECT user_id, rating FROM profiles WHERE user_id IN ($1,$2)', [challenge.creator_id, userId],
      );
      const creatorRating = Number(ratings.rows.find((r) => String(r.user_id) === String(challenge.creator_id))?.rating ?? 1500);
      const accepterRating = Number(ratings.rows.find((r) => String(r.user_id) === userId)?.rating ?? 1500);
      const range = Number(challenge.rating_range ?? 300);
      if (challenge.kind === 'open' && Math.abs(creatorRating - accepterRating) > range) {
        throw forbidden('Your rating is outside this challenge’s range');
      }
      if (stake > 0) {
        if (!terms || !challenge.terms_hash) throw new Error('Paid challenge is missing locked terms');
        await tx.query(
          `INSERT INTO competition_agreements (id, challenge_id, user_id, terms_hash, terms)
           VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT (challenge_id, user_id) DO NOTHING`,
          [uuid(), challengeId, userId, String(challenge.terms_hash), JSON.stringify(terms)],
        );
        await this.assertAgreements(tx, challengeId, String(challenge.terms_hash), [String(challenge.creator_id), userId]);
        // Money Berserk is only available when BOTH players agreed. An absent
        // answer is a no, and declining is never penalised.
        const berserkAvailable = Boolean(challenge.allow_berserk)
          && Boolean(challenge.berserk_consent_creator)
          && Boolean(input.berserkConsent);
        if (berserkAvailable) {
          await tx.query(
            `UPDATE challenges SET berserk_consent_opponent = TRUE, allow_berserk = TRUE WHERE id = $1`,
            [challengeId],
          );
        } else {
          await tx.query('UPDATE challenges SET allow_berserk = FALSE WHERE id = $1', [challengeId]);
        }
        const { whiteId, blackId } = this.assignColors(challenge, userId);
        await this.reserveStakes(tx, challengeId, whiteId, blackId, terms, berserkAvailable);
        const created = await this.games.createGame({
          whiteId, blackId, mode: this.modeFor(stake), rated: challenge.rated !== false,
          timeControl: challenge.time_control as TimeControl,
          challengeId, terms, termsHash: String(challenge.terms_hash),
        }, tx);
        if (berserkAvailable) {
          for (const playerId of [whiteId, blackId]) {
            await tx.query(
              `INSERT INTO game_berserk (game_id, user_id, consented_at, reserve_cents)
               VALUES ($1,$2,now(),$3) ON CONFLICT (game_id, user_id) DO NOTHING`,
              [created.gameId, playerId, BERSERK_RESERVE_CENTS],
            );
          }
        }
        await tx.query(`UPDATE game_invitations SET status = 'accepted', accepted_at = now() WHERE challenge_id = $1`, [challengeId]);
        await this.clearQueues(tx, [whiteId, blackId]);
        return { ...created, creatorId: String(challenge.creator_id) };
      }
      const { whiteId, blackId } = this.assignColors(challenge, userId);
      const created = await this.games.createGame({
        whiteId, blackId, mode: 'free', rated: challenge.rated !== false,
        timeControl: challenge.time_control as TimeControl, challengeId, terms: null,
      }, tx);
      await tx.query(`UPDATE game_invitations SET status = 'accepted', accepted_at = now() WHERE challenge_id = $1`, [challengeId]);
      // Both players are now in a game, so neither may stay in a queue where a
      // second pairing could pick them up a second later.
      await this.clearQueues(tx, [whiteId, blackId]);
      return { ...created, creatorId: String(challenge.creator_id) };
    });
    await notify(this.db, result.creatorId, {
      type: 'challenge_accepted', title: 'Challenge accepted',
      body: 'Your opponent accepted. The game is starting.', link: `/game/${result.gameId}`,
    });
    return { gameId: result.gameId, snapshot: result.snapshot };
  }

  /**
   * Queue tickets pair inside an advisory lock keyed on the bucket.
   *
   * Under READ COMMITTED two players joining in the same millisecond both
   * INSERT and then both SELECT with SKIP LOCKED, so neither sees the other's
   * uncommitted row and both sit queued forever. The transaction-scoped lock
   * serialises the bucket for the few milliseconds the pairing takes, so the
   * second request always sees the first ticket after it commits.
   */
  private bucketLockKey(ticket: { time_category: unknown; stake_cents: unknown; terms_hash: unknown }): string {
    return `${String(ticket.time_category)}:${String(ticket.stake_cents)}:${ticket.terms_hash === null || ticket.terms_hash === undefined ? 'free' : String(ticket.terms_hash)}`;
  }

  private async lockBucket(tx: Queryable, ticket: { time_category: unknown; stake_cents: unknown; terms_hash: unknown }): Promise<void> {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [this.bucketLockKey(ticket)]);
  }

  /**
   * Take both players out of the queue.
   *
   * Called when a game starts, from whatever started it. Without it a player who
   * accepted a challenge could be paired by the sweep a second later, and would
   * then be sitting in two games at once.
   */
  private async clearQueues(tx: Queryable, userIds: Array<string | null | undefined>): Promise<void> {
    const ids = userIds.filter((id): id is string => typeof id === 'string' && id.length > 0);
    if (!ids.length) return;
    await tx.query(
      `UPDATE matchmaking_tickets SET status = 'cancelled' WHERE user_id = ANY($1::uuid[]) AND status = 'queued'`,
      [ids],
    );
  }

  /**
   * An opponent worth matching with.
   *
   * A ticket only counts while its tab is still saying something. Polling is the
   * heartbeat, and a ticket that has gone quiet for `QUICK_MATCH_STALE_MS` is
   * treated as gone: matching with it would put a real player into a game against
   * a closed tab, which is the one outcome quick match must never produce.
   */
  private async findCandidate(tx: Queryable, ticket: Row): Promise<Row | undefined> {
    const result = await tx.query<Row>(`
      SELECT * FROM matchmaking_tickets
      WHERE status = 'queued' AND id <> $1 AND user_id <> $2
        AND time_category = $3 AND stake_cents = $4 AND terms_hash IS NOT DISTINCT FROM $5
        AND expires_at > now()
        AND last_heartbeat_at > now() - ($8::bigint || ' milliseconds')::interval
        AND ABS(rating - $6) <= $7
      ORDER BY ABS(rating - $6), created_at ASC
      FOR UPDATE SKIP LOCKED LIMIT 1`,
      [String(ticket.id), String(ticket.user_id), String(ticket.time_category), Number(ticket.stake_cents),
        ticket.terms_hash ?? null, Number(ticket.rating), Number(ticket.rating_range ?? 300),
        QUICK_MATCH_STALE_MS],
    );
    return result.rows[0];
  }

  /**
   * Colour assignment at accept time. A one-tap invite may ask for white or
   * black; anything else stays a server coin flip so neither player can choose
   * after seeing the other's rating.
   */
  private assignColors(challenge: Row, accepterId: string): { whiteId: string; blackId: string } {
    const creatorId = String(challenge.creator_id);
    const pref = String(challenge.creator_color ?? 'random');
    if (pref === 'white') return { whiteId: creatorId, blackId: accepterId };
    if (pref === 'black') return { whiteId: accepterId, blackId: creatorId };
    const creatorIsWhite = crypto.randomInt(2) === 0;
    return creatorIsWhite
      ? { whiteId: creatorId, blackId: accepterId }
      : { whiteId: accepterId, blackId: creatorId };
  }

  /** Create the challenge, reserve both stakes and start the game for a pair. */
  private async pairQueuedTickets(
    tx: Queryable,
    ticket: Row,
    other: Row,
    timeControl: TimeControl,
    terms: CompetitionTerms | null,
    termsHash: string | null,
    ratingRange: number,
  ): Promise<string> {
    const userId = String(ticket.user_id);
    const otherId = String(other.user_id);
    const stakeCents = Number(ticket.stake_cents);
    const challengeId = uuid();
    await tx.query(
      `INSERT INTO challenges
        (id, creator_id, opponent_id, kind, time_control, stake_cents, fee_bps, terms,
         terms_hash, rating_range, status, expires_at, accepted_at)
       VALUES ($1,$2,$3,'open',$4::jsonb,$5,$6,$7::jsonb,$8,$9,'matched',now() + interval '1 hour',now())`,
      [challengeId, otherId, userId, JSON.stringify(timeControl), stakeCents,
        terms?.feeBps ?? 0, JSON.stringify(terms), termsHash, ratingRange],
    );
    if (terms && termsHash) {
      for (const playerId of [otherId, userId]) {
        await tx.query(
          `INSERT INTO competition_agreements (id, challenge_id, user_id, terms_hash, terms)
           VALUES ($1,$2,$3,$4,$5::jsonb)`,
          [uuid(), challengeId, playerId, termsHash, JSON.stringify(terms)],
        );
      }
      await this.assertAgreements(tx, challengeId, termsHash, [otherId, userId]);
    }
    const whiteId = crypto.randomInt(2) === 0 ? otherId : userId;
    const blackId = whiteId === otherId ? userId : otherId;
    if (terms) await this.reserveStakes(tx, challengeId, whiteId, blackId, terms);
    const created = await this.games.createGame({
      whiteId, blackId, mode: this.modeFor(stakeCents),
      timeControl, challengeId, terms, termsHash,
    }, tx);
    await tx.query(
      `UPDATE matchmaking_tickets SET status = 'matched', matched_game_id = $2 WHERE id IN ($1,$3)`,
      [String(ticket.id), created.gameId, String(other.id)],
    );
    await audit(tx, 'matchmaking.matched', 'game', created.gameId, {
      ticketA: String(ticket.id), ticketB: String(other.id),
      ratingGap: Math.abs(Number(other.rating) - Number(ticket.rating)),
    });
    return created.gameId;
  }

  async createMatchTicket(userId: string, input: unknown): Promise<
    { status: 'queued'; ticketId: string; quote: Awaited<ReturnType<CompetitionService['quote']>> } |
    { status: 'matched'; gameId: string; ticketId: string; quote: Awaited<ReturnType<CompetitionService['quote']>> }
  > {
    const data = matchmakingSchema.parse(input);
    const timeControl = normalizeTimeControl(data.timeControl);
    const quote = await this.quote({
      context: 'matchmaking', kind: 'open', timeControl: data.timeControl,
      stakeCents: data.stakeCents, ratingRange: data.ratingRange,
    }, userId);
    if (data.stakeCents > 0 && !quote.allowed) {
      throw forbidden(`Money matches are not available: ${quote.blockers.join('; ')}`);
    }
    if (quote.terms && data.acceptedTermsHash !== quote.termsHash) {
      throw badRequest('You must review and accept the exact disclosed competition terms');
    }
    await this.assertEligible(userId, data.stakeCents);
    // A player may hold up to MAX_ACTIVE_GAMES open boards; at the cap the queue
    // is refused and the client is told which games to finish, with a Resume link
    // for each — the old single-game limit produced an unfindable blocker.
    const playing = await this.games.activeGamesFor([userId]);
    if (playing.length >= this.maxActiveGames) {
      throw conflict(`You have ${playing.length} active games. Finish one before joining the queue.`, {
        activeGames: playing.map((game) => game.gameId), limited: 'max_active_games',
      });
    }

    const ticketId = uuid();
    const profile = await this.db.query<Row>('SELECT rating FROM profiles WHERE user_id = $1', [userId]);
    const rating = Number(profile.rows[0]?.rating ?? 1500);
    const expiresAt = new Date(Date.now() + 10 * 60_000);

    let outcome: { status: 'queued'; ticketId: string } | { status: 'matched'; ticketId: string; gameId: string };
    try {
      outcome = await this.db.transaction(async (tx) => {
      // Serialize compatible queue mutations so simultaneous arrivals cannot each
      // observe an empty queue and remain stuck. Locks are released at transaction end.
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `${timeControl.category}:${data.stakeCents}:${quote.termsHash ?? 'free'}`,
      ]);
      await tx.query(`UPDATE matchmaking_tickets SET status = 'cancelled' WHERE user_id = $1 AND status = 'queued'`, [userId]);
      await this.lockBucket(tx, {
        time_category: timeControl.category, stake_cents: data.stakeCents, terms_hash: quote.termsHash ?? null,
      });
      await tx.query(
        `INSERT INTO matchmaking_tickets
          (id, user_id, rating, time_category, stake_cents, terms, terms_hash, time_control, rating_range, status, expires_at, last_heartbeat_at)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8::jsonb,$10,'queued',$9,now())`,
        [ticketId, userId, rating, timeControl.category, data.stakeCents,
          JSON.stringify(quote.terms), quote.termsHash, JSON.stringify(timeControl), expiresAt.toISOString(), data.ratingRange],
      );
      const self = await tx.query<Row>('SELECT * FROM matchmaking_tickets WHERE id = $1', [ticketId]);
      const ticket = self.rows[0]!;
      const other = await this.findCandidate(tx, ticket);
      if (!other) return { status: 'queued' as const, ticketId };
      const gameId = await this.pairQueuedTickets(
        tx, ticket, other, timeControl, quote.terms as CompetitionTerms | null,
        quote.termsHash ?? null, data.ratingRange,
      );
      return { status: 'matched' as const, gameId, ticketId };
      });
    } catch (error) {
      // Two taps in two buckets (5+0 and 10+0 at the same instant) can reach the
      // INSERT together. `matchmaking_one_active_idx` is the rule, so the loser
      // reports the ticket that already exists instead of failing the request.
      if (!isUniqueViolation(error, 'matchmaking_one_active_idx')) throw error;
      const current = await this.matchTicketStatus(userId);
      if (!current.ticketId) throw error;
      if (current.status === 'matched' && current.gameId) {
        return { status: 'matched' as const, gameId: current.gameId, ticketId: current.ticketId, quote };
      }
      return { status: 'queued' as const, ticketId: current.ticketId, quote };
    }
    return { ...outcome, quote };
  }

  /**
   * The client polls this every couple of seconds. A ticket can be left queued
   * when a pairing attempt failed or when two joins raced before the advisory
   * lock existed, so a poll re-runs the candidate query once instead of
   * waiting forever for a ticket that will never be swept.
   */
  async matchTicketStatus(userId: string): Promise<{ status: 'queued' | 'matched' | 'cancelled' | 'expired' | null; ticketId?: string; gameId?: string }> {
    const result = await this.db.query<Row>(
      `SELECT * FROM matchmaking_tickets WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [userId],
    );
    // Polling is also the presence signal the matcher reads. Stamping it before
    // the sweep means a player who is still watching is always a candidate.
    if (result.rows[0] && String(result.rows[0].status) === 'queued') {
      await this.db.query(
        `UPDATE matchmaking_tickets SET last_heartbeat_at = now()
          WHERE id = $1 AND status = 'queued'`, [String(result.rows[0].id)],
      );
    }
    const row = result.rows[0];
    if (!row) return { status: null };
    if (String(row.status) === 'queued') {
      const swept = await this.sweepQueuedTicket(userId, String(row.id)).catch(() => null);
      if (swept) {
        return { status: 'matched', ticketId: String(row.id), gameId: swept };
      }
    }
    return {
      status: row.status as 'queued' | 'matched' | 'cancelled' | 'expired',
      ticketId: String(row.id),
      gameId: row.matched_game_id ? String(row.matched_game_id) : undefined,
    };
  }

  /** One pairing attempt for a still-queued ticket; returns a game id or null. */
  private async sweepQueuedTicket(userId: string, ticketId: string): Promise<string | null> {
    return this.db.transaction(async (tx) => {
      const own = await tx.query<Row>(
        `SELECT * FROM matchmaking_tickets WHERE id = $1 AND user_id = $2 AND status = 'queued' FOR UPDATE`,
        [ticketId, userId],
      );
      const ticket = own.rows[0];
      if (!ticket) return null;
      await this.lockBucket(tx, {
        time_category: ticket.time_category, stake_cents: ticket.stake_cents, terms_hash: ticket.terms_hash ?? null,
      });
      const other = await this.findCandidate(tx, ticket);
      if (!other) return null;
      const storedControl = ticket.time_control as TimeControl | null;
      const category = String(ticket.time_category) as TimeControl['category'];
      const timeControl = storedControl && typeof storedControl.baseMs === 'number'
        ? storedControl
        : category === 'custom'
          ? null
          : { ...TIME_PRESETS[category as Exclude<TimeControl['category'], 'custom'>] };
      if (!timeControl) return null;
      const terms = (ticket.terms as CompetitionTerms | null) ?? null;
      const termsHash = ticket.terms_hash ? String(ticket.terms_hash) : null;
      return this.pairQueuedTickets(
        tx, ticket, other, timeControl, terms, termsHash, Number(ticket.rating_range ?? 300),
      );
    });
  }

  async cancelMatchTicket(userId: string): Promise<void> {
    await this.db.query(
      `UPDATE matchmaking_tickets SET status = 'cancelled' WHERE user_id = $1 AND status = 'queued'`, [userId],
    );
  }

  /**
   * Leave the queue, or discover that leaving is too late.
   *
   * This is the request the "play a bot instead" button makes, so it must answer
   * one question atomically: has a human already been matched with me? The ticket
   * row is locked for the length of the check, and the sweep that pairs players
   * locks the same row, so exactly one of these happens:
   *
   * - the cancellation wins and the answer is `cancelled` (no game exists);
   * - the pairing wins and the answer is `matched` with the game id, which the
   *   caller must open instead of starting a bot game.
   */
  async cancelOrMatchTicket(userId: string): Promise<CancelMatchResult> {
    return this.db.transaction(async (tx) => {
      const found = await tx.query<Row>(
        `SELECT * FROM matchmaking_tickets WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [userId],
      );
      const ticket = found.rows[0];
      if (!ticket) return { status: 'cancelled' as const };
      if (String(ticket.status) === 'matched' && ticket.matched_game_id) {
        return { status: 'matched' as const, gameId: String(ticket.matched_game_id) };
      }
      const cancelled = await tx.query(
        `UPDATE matchmaking_tickets SET status = 'cancelled' WHERE id = $1 AND status = 'queued'`,
        [String(ticket.id)],
      );
      if (cancelled.rowCount) return { status: 'cancelled' as const };
      // Not queued any more and not matched: it expired or was cancelled already.
      return { status: 'cancelled' as const };
    });
  }

  async cleanupTickets(): Promise<number> {
    const result = await this.db.query(
      `UPDATE matchmaking_tickets SET status = 'expired' WHERE status = 'queued' AND expires_at <= now()`,
    );
    return result.rowCount;
  }
}
