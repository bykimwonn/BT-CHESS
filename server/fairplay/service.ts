/**
 * Fair play, Phase 1: signals, reports and payout holds.
 *
 * The rule the whole module is built around: **nothing here sanctions a player.**
 * A signal can put a staked game in front of an administrator; only that person can
 * clear it or record a decision. Free games, puzzles and bot practice are never
 * touched.
 */
import type { Database, Row } from '../db/client.js';
import type { AppLogger } from '../services/logger.js';
import { badRequest, conflict, forbidden, notFound } from '../services/errors.js';
import { uuid } from '../services/ids.js';
import { audit } from '../services/audit.js';
import { notifyAdminEmail, playerName } from '../services/admin-alerts.js';
import type { AnalysisService } from '../engine/analysis.js';
import type { GameService } from '../games/service.js';
import type { FairPlayReportReason, FairPlayTelemetryEvent } from '../../shared/contracts.js';
import { focusOf, recordFocusTelemetry, signalsForGame, type FocusDelta } from './store.js';
import type { FocusSummary } from './signals.js';
import type { FairPlayAutomation } from './automation.js';

const REPORT_LABELS: Record<FairPlayReportReason, string> = {
  'engine-use': 'Suspected engine use',
  abuse: 'Abusive behavior',
  other: 'Other',
};

export interface TelemetryResult {
  accepted: number;
  ignored?: 'finished' | 'not-a-player' | 'empty' | 'not-staked';
}

export interface StakedWinReview {
  reviewId: string;
  gameId: string;
  status: string;
  reason: string;
  createdAt: string;
}

/**
 * How many telemetry batches a single game may record. Focus data is aggregated,
 * so a cap is only there to bound a misbehaving client, not to rate limit a player.
 */
const MAX_EVENTS_PER_BATCH = 40;

export class FairPlayService {
  /** Games already handled in this process, so polling a finished game is free. */
  private readonly considered = new Set<string>();

  constructor(
    private readonly db: Database,
    private readonly games: GameService,
    private readonly analysis: AnalysisService,
    private readonly log: AppLogger,
    /** Phase 2: the statistical screen that decides what needs a person at all. */
    private readonly automation?: FairPlayAutomation,
  ) {}

  /**
   * Record a batch of focus telemetry for a live game.
   *
   * A spectator or a finished game is acknowledged and dropped: this endpoint must
   * never be a way to probe the server, and the client buffers events during a
   * disconnect that may land after the result.
   */
  async ingestTelemetry(gameId: string, userId: string, events: FairPlayTelemetryEvent[]): Promise<TelemetryResult> {
    const game = await this.db.query<Row>(
      'SELECT id, status, white_id, black_id, terms FROM games WHERE id = $1',
      [gameId],
    );
    const row = game.rows[0];
    if (!row) throw notFound('Game not found');
    const color = userId === String(row.white_id) ? 'w' : userId === String(row.black_id) ? 'b' : null;
    if (!color) return { accepted: 0, ignored: 'not-a-player' };
    if (String(row.status) !== 'active') return { accepted: 0, ignored: 'finished' };
    if (!events.length) return { accepted: 0, ignored: 'empty' };
    const batch = events.slice(0, MAX_EVENTS_PER_BATCH);

    // Whose turn it is comes from the persisted move list, not from the browser.
    const ply = Number((await this.db.query<Row>(
      'SELECT COUNT(*)::int AS n FROM moves WHERE game_id = $1', [String(row.id)],
    )).rows[0]?.n ?? 0);
    const myTurn = (ply % 2 === 0 ? 'w' : 'b') === color;
    /**
     * A batch is flushed every few seconds, so by the time it arrives the player
     * may have moved. The client stamps each away span with the ply it started
     * on; that stamp is what decides whether the switch happened on the player's
     * own turn. A stamp outside the game's own move count is ignored rather than
     * trusted — a browser cannot claim a turn that has not happened yet.
     */
    const turnAt = (atPly: number | undefined): boolean => {
      if (atPly === undefined || !Number.isInteger(atPly) || atPly < 0 || atPly > ply) return myTurn;
      return (atPly % 2 === 0 ? 'w' : 'b') === color;
    };

    const delta: FocusDelta = {
      awayEvents: 0, awayMs: 0, turnSyncedSwitches: 0, splitScreenFlags: 0, copyAttempts: 0,
      staked: Number((row.terms as { stakeCents?: number } | null)?.stakeCents ?? 0) > 0,
    };
    let accepted = 0;
    for (const event of batch) {
      switch (event.type) {
        case 'visibility_hidden':
        case 'window_blur':
          // The start of an away span: the turn it began on is what matters.
          delta.awayEvents = (delta.awayEvents ?? 0) + 1;
          if (turnAt(event.atPly)) delta.turnSyncedSwitches = (delta.turnSyncedSwitches ?? 0) + 1;
          accepted += 1;
          break;
        case 'visibility_visible':
        case 'window_focus': {
          // The end of a span carries the duration measured by the browser.
          const away = Math.min(Number(event.durationMs ?? 0), 6 * 3_600_000);
          if (Number.isFinite(away) && away > 0) { delta.awayMs = (delta.awayMs ?? 0) + away; accepted += 1; }
          break;
        }
        case 'viewport_resize':
          // A mobile keyboard shrinking the page is not a split screen.
          if (event.detail?.significant && !event.detail?.hasFocusedInput) {
            delta.splitScreenFlags = (delta.splitScreenFlags ?? 0) + 1;
            accepted += 1;
          }
          break;
        case 'copy_attempt':
        case 'contextmenu':
          delta.copyAttempts = (delta.copyAttempts ?? 0) + 1;
          accepted += 1;
          break;
        default:
          break;
      }
    }
    if (!accepted) return { accepted: 0, ignored: 'empty' };
    await recordFocusTelemetry(this.db, gameId, userId, delta);
    return { accepted };
  }

  /** The stored telemetry summary for a game, keyed by player id. */
  async focusSummaries(gameId: string): Promise<Map<string, FocusSummary>> {
    const stored = await signalsForGame(this.db, gameId);
    return new Map([...stored.entries()].map(([userId, signals]) => [userId, focusOf(signals)]));
  }

  /**
   * Run the automatic check for a finished staked game.
   *
   * Returns instead of throwing: the caller is a request that has already answered
   * the player, and a review failure must never affect the result screen.
   */
  async autoReview(gameId: string): Promise<{ reviewed: boolean; reason?: string }> {
    const result = await this.db.query<Row>(
      'SELECT status, result, terms FROM games WHERE id = $1', [gameId],
    );
    const game = result.rows[0];
    if (!game) return { reviewed: false, reason: 'missing' };
    if (String(game.status) !== 'finished') return { reviewed: false, reason: 'not-finished' };
    if (!game.result || String(game.result) === 'void') return { reviewed: false, reason: 'void' };
    const stakeCents = Number((game.terms as { stakeCents?: number } | null)?.stakeCents ?? 0);
    if (stakeCents <= 0) return { reviewed: false, reason: 'not-staked' };
    const existing = await this.db.query<Row>(
      'SELECT id FROM match_reviews WHERE game_id = $1 LIMIT 1', [gameId],
    );
    if (existing.rows.length) return { reviewed: false, reason: 'already-reviewed' };
    // One engine pass feeds both halves: the Phase 1 signals an administrator
    // reads, and the Phase 2 screen that decides whether anyone needs to read them.
    const analysis = await this.analysis.analyseGame(gameId, { depth: 14, timeMs: 600, maxMoves: 60 });
    await this.analysis.runFairPlayReview(gameId, null, { automatic: true, analysis });
    if (this.automation) {
      await this.automation.screenGame(gameId, { analysis }).catch((error) => {
        this.log.warn({ gameId, err: (error as Error).message }, 'fair-play screening failed');
      });
    }
    return { reviewed: true };
  }

  /**
   * Fire-and-forget from the request path: the result screen is never held up by
   * an engine pass. One attempt per game per process.
   */
  scheduleAutoReview(gameId: string): void {
    if (this.considered.has(gameId)) return;
    this.considered.add(gameId);
    void this.autoReview(gameId).catch((error) => {
      // A review that could not run (an engine timeout, a cold worker) has not
      // happened. Releasing the memo is what lets the next request try again
      // instead of the game staying unreviewed for the life of the process.
      this.considered.delete(gameId);
      this.log.warn({ gameId, err: (error as Error).message }, 'automatic fair-play review failed');
    });
  }

  /**
   * A participant reports a finished game. One report per player per game; the
   * report opens (or updates) the single open review row for that game.
   */
  async reportGame(
    userId: string, gameId: string, input: { reason: FairPlayReportReason; note?: string },
  ): Promise<{ reviewId: string }> {
    const game = await this.db.query<Row>('SELECT white_id, black_id, status FROM games WHERE id = $1', [gameId]);
    const row = game.rows[0];
    if (!row) throw notFound('Game not found');
    if (userId !== String(row.white_id) && userId !== String(row.black_id)) {
      throw forbidden('Only the players in this game can report it');
    }
    if (String(row.status) === 'active') throw badRequest('You can report a game once it has finished');
    const username = String((await this.db.query<Row>('SELECT username FROM users WHERE id = $1', [userId])).rows[0]?.username ?? 'player');
    const result = await this.db.transaction(async (tx) => {
      const inserted = await tx.query<Row>(
        `INSERT INTO fair_play_signals (game_id, user_id, kind, score, detail)
         VALUES ($1,$2,'player_report',0,$3::jsonb)
         ON CONFLICT (game_id, user_id, kind) DO NOTHING
         RETURNING id`,
        [gameId, userId, JSON.stringify({ reason: input.reason, note: input.note ?? '' })],
      );
      if (!inserted.rows.length) throw conflict('You have already reported this game');
      const reason = `Player report: ${REPORT_LABELS[input.reason]}${input.note ? ` — ${input.note}` : ''} (@${username})`;
      const open = await tx.query<Row>(
        `SELECT id, reason FROM match_reviews WHERE game_id = $1 AND status IN ('open','reviewing')
          ORDER BY created_at DESC LIMIT 1`,
        [gameId],
      );
      const reviewId = open.rows.length ? String(open.rows[0].id) : uuid();
      if (open.rows.length) {
        await tx.query('UPDATE match_reviews SET reason = $2 WHERE id = $1', [reviewId, `${String(open.rows[0].reason)} · ${reason}`]);
      } else {
        await tx.query(
          `INSERT INTO match_reviews (id, game_id, status, reason) VALUES ($1,$2,'open',$3)`,
          [reviewId, gameId, reason],
        );
      }
      await audit(tx, 'fair_play.player_report', 'game', gameId, { reason: input.reason, reviewId }, { type: 'user', id: userId });
      return { reviewId };
    });
    // The player's own words are not forwarded: an operator reads the report in
    // the admin queue, where it belongs, and the alert only says it exists.
    void notifyAdminEmail({
      subject: 'A player reported a game',
      fields: [
        { label: 'Player', value: username },
        { label: 'Action', value: `Reported a game — ${REPORT_LABELS[input.reason]}` },
        { label: 'Game', value: gameId },
      ],
      path: '/admin',
    });
    return result;
  }

  /** Whether the viewer can report this game, and whether they already have. */
  async reportState(userId: string, gameId: string): Promise<{ participant: boolean; reported: boolean; reviewOpen: boolean }> {
    const game = await this.db.query<Row>('SELECT white_id, black_id FROM games WHERE id = $1', [gameId]);
    const row = game.rows[0];
    if (!row) throw notFound('Game not found');
    const participant = userId === String(row.white_id) || userId === String(row.black_id);
    if (!participant) return { participant: false, reported: false, reviewOpen: false };
    const mine = await this.db.query<Row>(
      `SELECT 1 FROM fair_play_signals
        WHERE game_id = $1 AND user_id = $2 AND kind = 'player_report' LIMIT 1`,
      [gameId, userId],
    );
    const open = await this.db.query<Row>(
      `SELECT 1 FROM match_reviews WHERE game_id = $1 AND status IN ('open','reviewing') LIMIT 1`,
      [gameId],
    );
    return { participant, reported: mine.rows.length > 0, reviewOpen: open.rows.length > 0 };
  }

  /**
   * Open reviews on staked games this player won. A payout is held while any of
   * these exist; deposits and free games are never affected.
   */
  async openStakedWinReviews(userId: string): Promise<StakedWinReview[]> {
    const result = await this.db.query<Row>(
      `SELECT mr.id, mr.game_id, mr.status, mr.reason, mr.created_at
         FROM match_reviews mr
         JOIN games g ON g.id = mr.game_id
        WHERE mr.status IN ('open','reviewing')
          AND g.status = 'finished'
          AND g.terms IS NOT NULL
          AND COALESCE((g.terms->>'stakeCents')::int, 0) > 0
          AND ((g.white_id = $1 AND g.result = 'white') OR (g.black_id = $1 AND g.result = 'black'))
        ORDER BY mr.created_at DESC LIMIT 50`,
      [userId],
    );
    return result.rows.map((row) => ({
      reviewId: String(row.id),
      gameId: String(row.game_id),
      status: String(row.status),
      reason: String(row.reason),
      createdAt: new Date(String(row.created_at)).toISOString(),
    }));
  }

  /** `openStakedWinReviews` for a whole page of players, in one query. */
  async openStakedWinReviewCounts(userIds: string[]): Promise<Map<string, number>> {
    if (!userIds.length) return new Map();
    const result = await this.db.query<Row>(
      `SELECT player_id, COUNT(*)::int AS n FROM (
         SELECT g.white_id AS player_id FROM match_reviews mr JOIN games g ON g.id = mr.game_id
          WHERE mr.status IN ('open','reviewing') AND g.status = 'finished'
            AND COALESCE((g.terms->>'stakeCents')::int, 0) > 0 AND g.result = 'white'
            AND g.white_id = ANY($1::uuid[])
         UNION ALL
         SELECT g.black_id FROM match_reviews mr JOIN games g ON g.id = mr.game_id
          WHERE mr.status IN ('open','reviewing') AND g.status = 'finished'
            AND COALESCE((g.terms->>'stakeCents')::int, 0) > 0 AND g.result = 'black'
            AND g.black_id = ANY($1::uuid[])
       ) held GROUP BY player_id`,
      [userIds],
    );
    return new Map(result.rows.map((row) => [String(row.player_id), Number(row.n)]));
  }
}
