/**
 * Fair play, Phase 2: screening, accumulation and the automatic decision.
 *
 * Phase 1 asked a human to look at every elevated game. That does not scale and it
 * is not what the platforms do: Chess.com reports that around 85% of its closures
 * are automatic, and Lichess marks accounts from its own models without a person
 * seeing the game first. This service is the equivalent loop, sized for one
 * operator:
 *
 *   finish game → screen both players → add to the account's running evidence →
 *   decide a tier → act only where the evidence justifies acting.
 *
 * The consequences are deliberately small compared with a ban: `review` holds the
 * payouts on that account's staked wins and puts it in front of a person, and
 * `restrict` pauses staked play until that person decides. Free play, puzzles and
 * analysis are never touched, and every decision is written to an append-only log
 * so an appeal has something to read.
 *
 * What this closes, one line each:
 *
 * - *"A human will look at my game"* — no human looks at most games; the model does.
 * - *"I'll only cheat in the hard positions"* — critical positions are scored and
 *   tested separately, at a lower threshold than the game average.
 * - *"One lucky game"* — evidence accumulates over the account, not the game.
 * - *"I'll dump rating so my opponents are weaker"* — sandbagging is a signal.
 * - *"We'll just pay each other"* — repeated one-way staked results between two
 *   accounts are a signal.
 * - *"My account is new and strong"* — corroboration, never a verdict on its own.
 */
import type { Database, Queryable, Row } from '../db/client.js';
import type { AppLogger } from '../services/logger.js';
import { audit } from '../services/audit.js';
import { notifyAdminEmail, playerName } from '../services/admin-alerts.js';
import { uuid } from '../services/ids.js';
import type { GameService } from '../games/service.js';
import type { AnalysisService, GameAnalysis } from '../engine/analysis.js';
import {
  MODEL_VERSION,
  NO_BEHAVIOUR,
  aggregateScreens,
  collusionScore,
  decideTier,
  newAccountScore,
  sandbaggingScore,
  screenSide,
  sharedDeviceScore,
  type BehaviourSignals,
  type EvidenceTotals,
  type FairPlayTier,
  type ScreenPly,
  type SideScreen,
  type Verdict,
} from './model.js';

export interface PlayerStateRow {
  userId: string;
  username: string;
  status: 'clear' | 'watch' | 'restricted';
  tier: FairPlayTier;
  score: number;
  screenings: number;
  plies: number;
  logLikelihood: number;
  reason: string | null;
  signals: Record<string, number>;
  restrictedUntil: string | null;
  updatedAt: string;
}

export interface ScreenResult {
  gameId: string;
  screened: number;
  players: Array<{ userId: string; username: string; verdict: Verdict }>;
}

/** How much history one account is judged on. Older games still count, but a
 * player who cleaned up their play should be able to climb out of a hold. */
const SCREENING_WINDOW = 40;

export class FairPlayAutomation {
  constructor(
    private readonly db: Database,
    private readonly games: GameService,
    private readonly analysis: AnalysisService,
    private readonly log: AppLogger,
  ) {}

  /** Screen one finished staked game for both players, then re-assess each. */
  async screenGame(gameId: string, options: { analysis?: GameAnalysis } = {}): Promise<ScreenResult> {
    const game = await this.db.query<Row>(
      `SELECT g.id, g.status, g.white_id, g.black_id, g.result, g.terms,
              wp.rating AS white_rating, bp.rating AS black_rating,
              wu.username AS white_username, bu.username AS black_username
         FROM games g
         JOIN profiles wp ON wp.user_id = g.white_id
         JOIN profiles bp ON bp.user_id = g.black_id
         JOIN users wu ON wu.id = g.white_id
         JOIN users bu ON bu.id = g.black_id
        WHERE g.id = $1`,
      [gameId],
    );
    const gameRow = game.rows[0];
    if (!gameRow) return { gameId, screened: 0, players: [] };
    if (String(gameRow.status) !== 'finished') return { gameId, screened: 0, players: [] };
    const stakeCents = Number((gameRow.terms as { stakeCents?: number } | null)?.stakeCents ?? 0);
    if (stakeCents <= 0) return { gameId, screened: 0, players: [] };

    const analysis = options.analysis ?? await this.analysis.analyseGame(gameId, { depth: 14, timeMs: 600, maxMoves: 60 });
    if (!analysis.moves.some((move) => move.lossCp !== null)) {
      // The engine is unavailable or the game could not be read. Nothing is
      // concluded from silence.
      return { gameId, screened: 0, players: [] };
    }

    const timing = await this.db.query<Row>(
      `SELECT m.ply, m.color, m.clock_ms, m.created_at, g.time_control
         FROM moves m JOIN games g ON g.id = m.game_id
        WHERE m.game_id = $1 ORDER BY m.ply`,
      [gameId],
    );
    const timeControl = (timing.rows[0]?.time_control ?? {}) as { baseMs?: number; incrementMs?: number };
    const thinkByPly = this.thinkTimes(timing.rows, Number(timeControl.baseMs ?? 180_000), Number(timeControl.incrementMs ?? 0));

    const sides = [
      { color: 'w' as const, userId: String(gameRow.white_id), username: String(gameRow.white_username), rating: Number(gameRow.white_rating), opponentRating: Number(gameRow.black_rating) },
      { color: 'b' as const, userId: String(gameRow.black_id), username: String(gameRow.black_username), rating: Number(gameRow.black_rating), opponentRating: Number(gameRow.white_rating) },
    ];

    const players: ScreenResult['players'] = [];
    let screened = 0;
    for (const side of sides) {
      const plies: ScreenPly[] = analysis.moves
        .filter((move) => (move.ply % 2 === 1 ? 'w' : 'b') === side.color)
        .map((move) => ({
          ply: move.ply,
          uci: move.uci,
          bestMove: move.bestMove,
          secondMove: move.secondMove,
          bestCp: move.bestScoreCp,
          secondCp: move.secondScoreCp,
          legalMoves: move.legalMoves,
          lossCp: move.lossCp,
          thinkMs: thinkByPly.get(move.ply) ?? null,
        }));
      const screen = screenSide(plies, side.rating);
      if (!screen.plies) continue;
      screened += 1;
      await this.storeScreen(gameId, side.userId, side.rating, side.opponentRating, screen, analysis.engine);
      const verdict = await this.assess(side.userId);
      players.push({ userId: side.userId, username: side.username, verdict });
    }
    return { gameId, screened, players };
  }

  /**
   * Time spent on each move, from the server's own clocks.
   *
   * `clock_ms` is what was left *after* the move, so the time spent is the drop
   * since that player's previous move plus the increment credited back. When the
   * arithmetic looks impossible (a paused game, a flag) the gap between the
   * recorded timestamps is used instead. Mirrors `thinkTimes` in ./signals.ts, but
   * keyed by ply so the analysis join is a map lookup.
   */
  private thinkTimes(rows: Row[], baseMs: number, incrementMs: number): Map<number, number> {
    const remaining = { w: baseMs, b: baseMs };
    let previousAt: number | null = null;
    const out = new Map<number, number>();
    for (const row of rows) {
      const color = String(row.color) === 'w' ? 'w' : 'b';
      const clockMs = Number(row.clock_ms);
      const createdAt = Date.parse(String(row.created_at));
      let spent = remaining[color] - clockMs + incrementMs;
      if (!Number.isFinite(spent) || spent <= 0 || spent > baseMs * 2) {
        const wall = Number.isFinite(createdAt) && previousAt !== null ? createdAt - previousAt : NaN;
        spent = Number.isFinite(wall) && wall > 0 ? wall : 0;
      }
      remaining[color] = clockMs;
      if (Number.isFinite(createdAt)) previousAt = createdAt;
      if (spent > 0) out.set(Number(row.ply), Math.min(spent, 3_600_000));
    }
    return out;
  }

  private async storeScreen(
    gameId: string, userId: string, rating: number, opponentRating: number,
    screen: SideScreen, engine: string | null,
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO fair_play_screenings
         (game_id, user_id, model, rating, opponent_rating, plies, skipped, matches, expected_matches,
          log_likelihood, critical_plies, critical_matches, critical_expected, critical_log_likelihood,
          average_difficulty, timing_correlation, instant_critical, score, detail)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb)
       ON CONFLICT (game_id, user_id) DO UPDATE SET
         model = EXCLUDED.model, rating = EXCLUDED.rating, opponent_rating = EXCLUDED.opponent_rating,
         plies = EXCLUDED.plies, skipped = EXCLUDED.skipped, matches = EXCLUDED.matches,
         expected_matches = EXCLUDED.expected_matches, log_likelihood = EXCLUDED.log_likelihood,
         critical_plies = EXCLUDED.critical_plies, critical_matches = EXCLUDED.critical_matches,
         critical_expected = EXCLUDED.critical_expected, critical_log_likelihood = EXCLUDED.critical_log_likelihood,
         average_difficulty = EXCLUDED.average_difficulty, timing_correlation = EXCLUDED.timing_correlation,
         instant_critical = EXCLUDED.instant_critical, score = EXCLUDED.score, detail = EXCLUDED.detail`,
      [
        gameId, userId, MODEL_VERSION, rating, opponentRating, screen.plies, screen.skipped,
        screen.matches, screen.expectedMatches, screen.logLikelihood, screen.criticalPlies,
        screen.criticalMatches, screen.criticalExpected, screen.criticalLogLikelihood,
        screen.averageDifficulty, screen.timingCorrelation, screen.instantCritical, screen.score,
        JSON.stringify({ engine }),
      ],
    );
  }

  /** The account's running evidence, plus everything the moves cannot say. */
  async assess(userId: string): Promise<Verdict> {
    const screenings = await this.db.query<Row>(
      `SELECT * FROM fair_play_screenings WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
      [userId, SCREENING_WINDOW],
    );
    if (!screenings.rows.length) {
      return { tier: 'none', score: 0, reason: 'No screenings yet', corroboration: [] };
    }
    const totals = aggregateScreens(screenings.rows.map((row) => ({
      plies: Number(row.plies),
      skipped: Number(row.skipped),
      matches: Number(row.matches),
      expectedMatches: Number(row.expected_matches),
      logLikelihood: Number(row.log_likelihood),
      criticalPlies: Number(row.critical_plies),
      criticalMatches: Number(row.critical_matches),
      criticalExpected: Number(row.critical_expected),
      criticalLogLikelihood: Number(row.critical_log_likelihood),
      averageDifficulty: Number(row.average_difficulty),
      timingCorrelation: row.timing_correlation === null ? null : Number(row.timing_correlation),
      instantCritical: Number(row.instant_critical),
      score: Number(row.score),
    } as SideScreen)));
    const behaviour = await this.behaviourSignals(userId);
    const verdict = decideTier(totals, behaviour);
    await this.recordVerdict(userId, totals, behaviour, verdict);
    return verdict;
  }

  private async behaviourSignals(userId: string): Promise<BehaviourSignals> {
    const focus = await this.db.query<Row>(
      `SELECT COALESCE(AVG(score), 0)::float AS avg
         FROM fair_play_signals
        WHERE user_id = $1 AND kind = 'focus_telemetry'
          AND created_at > now() - interval '60 days'`,
      [userId],
    );

    const history = await this.db.query<Row>(
      `SELECT g.result, g.ended_at, g.terms,
              CASE WHEN g.white_id = $1 THEN g.black_id ELSE g.white_id END AS opponent_id,
              CASE WHEN g.white_id = $1 THEN 'white' ELSE 'black' END AS my_color,
              (SELECT COUNT(*)::int FROM moves m WHERE m.game_id = g.id) AS plies,
              op.rating AS opponent_rating,
              mp.rating AS my_rating
         FROM games g
         JOIN profiles op ON op.user_id = CASE WHEN g.white_id = $1 THEN g.black_id ELSE g.white_id END
         JOIN profiles mp ON mp.user_id = $1
        WHERE (g.white_id = $1 OR g.black_id = $1)
          AND g.status = 'finished' AND g.result IN ('white','black','draw')
          AND COALESCE((g.terms->>'stakeCents')::int, 0) > 0
        ORDER BY g.started_at DESC LIMIT 30`,
      [userId],
    );

    const rows = history.rows.map((row) => {
      const myColor = String(row.my_color);
      const result = String(row.result);
      const outcome: 'win' | 'loss' | 'draw' = result === 'draw'
        ? 'draw'
        : (result === 'white' && myColor === 'white') || (result === 'black' && myColor === 'black') ? 'win' : 'loss';
      return {
        outcome,
        playerRating: Number(row.my_rating),
        opponentRating: row.opponent_rating === null ? null : Number(row.opponent_rating),
        plies: Number(row.plies),
        stakeCents: Number((row.terms as { stakeCents?: number } | null)?.stakeCents ?? 0),
        opponentId: String(row.opponent_id),
      };
    });

    const sandbagging = sandbaggingScore(rows.map((row) => ({
      result: row.outcome, playerRating: row.playerRating, opponentRating: row.opponentRating,
      plies: row.plies, stakeCents: row.stakeCents,
    })));

    // Worst two-account pair: repeated staked games where one side keeps winning.
    const byOpponent = new Map<string, Array<{ winner: 'a' | 'b' | null; stakeCents: number }>>();
    for (const row of rows) {
      const pairs = byOpponent.get(row.opponentId) ?? [];
      pairs.push({ winner: row.outcome === 'win' ? 'a' : row.outcome === 'loss' ? 'b' : null, stakeCents: row.stakeCents });
      byOpponent.set(row.opponentId, pairs);
    }
    const collusion = Math.max(0, ...[...byOpponent.values()].map((pairs) => collusionScore(pairs)));

    // The same browser and network using two accounts that then play each other.
    // `ip_hash` plus the user agent, because an address on its own is a café.
    const shared = await this.db.query<Row>(
      `WITH mine AS (
         SELECT DISTINCT ip_hash, user_agent FROM auth_sessions
          WHERE user_id = $1 AND ip_hash IS NOT NULL AND user_agent IS NOT NULL
            AND created_at > now() - interval '120 days'
       ),
       others AS (
         SELECT DISTINCT s.user_id FROM auth_sessions s JOIN mine m
           ON m.ip_hash = s.ip_hash AND m.user_agent = s.user_agent
          WHERE s.user_id <> $1 AND s.created_at > now() - interval '120 days'
       )
       SELECT
         (SELECT COUNT(*)::int FROM others) AS accounts,
         (SELECT COUNT(*)::int FROM games g
           WHERE g.status = 'finished' AND COALESCE((g.terms->>'stakeCents')::int, 0) > 0
             AND ((g.white_id = $1 AND g.black_id IN (SELECT user_id FROM others))
               OR (g.black_id = $1 AND g.white_id IN (SELECT user_id FROM others)))) AS staked_games,
         (SELECT COUNT(*)::int FROM games g
           WHERE (g.white_id = $1 OR g.black_id = $1)
             AND g.status = 'finished' AND COALESCE((g.terms->>'stakeCents')::int, 0) > 0) AS total`,
      [userId],
    );
    const sharedDevice = sharedDeviceScore({
      accounts: Number(shared.rows[0]?.accounts ?? 0),
      stakedGames: Number(shared.rows[0]?.staked_games ?? 0),
      totalStakedGames: Number(shared.rows[0]?.total ?? 0),
    });

    const account = await this.db.query<Row>(
      `SELECT u.created_at, p.rating,
              (SELECT COUNT(*)::int FROM games g
                WHERE (g.white_id = u.id OR g.black_id = u.id)
                  AND g.status = 'finished'
                  AND COALESCE((g.terms->>'stakeCents')::int, 0) > 0) AS staked_games,
              (SELECT COUNT(*)::int FROM games g
                WHERE (g.white_id = u.id OR g.black_id = u.id)
                  AND g.status = 'finished'
                  AND COALESCE((g.terms->>'stakeCents')::int, 0) > 0
                  AND ((g.white_id = u.id AND g.result = 'white') OR (g.black_id = u.id AND g.result = 'black'))) AS staked_wins
         FROM users u JOIN profiles p ON p.user_id = u.id WHERE u.id = $1`,
      [userId],
    );
    const accountRow = account.rows[0];
    const ageDays = accountRow ? (Date.now() - Date.parse(String(accountRow.created_at))) / 86_400_000 : 999;
    const newAccount = accountRow ? newAccountScore({
      accountAgeDays: ageDays,
      stakedGames: Number(accountRow.staked_games),
      stakedWins: Number(accountRow.staked_wins),
      ratingGain: Math.max(0, Number(accountRow.rating) - 1200),
    }) : 0;

    return {
      focus: Math.round(Number(focus.rows[0]?.avg ?? 0)),
      sandbagging,
      collusion,
      sharedDevice,
      newAccount,
    };
  }

  /**
   * Persist the verdict and act on it.
   *
   * The only automatic actions are the two the platform can defend without a
   * person: hold the payouts on that account's staked wins and pause staked play
   * while the case is open. Nothing is confiscated, no rating is removed and no
   * account is closed here.
   */
  private async recordVerdict(
    userId: string, totals: EvidenceTotals, behaviour: BehaviourSignals, verdict: Verdict,
  ): Promise<void> {
    const previous = await this.db.query<Row>(
      'SELECT tier, status FROM player_fair_play_state WHERE user_id = $1', [userId],
    );
    const previousTier = previous.rows.length ? String(previous.rows[0].tier) as FairPlayTier : 'none';
    const signals = {
      focus: behaviour.focus, sandbagging: behaviour.sandbagging,
      collusion: behaviour.collusion, sharedDevice: behaviour.sharedDevice,
      newAccount: behaviour.newAccount,
      timingCorrelation: totals.timingCorrelation ?? 0,
      criticalMatches: totals.criticalMatches, criticalPlies: totals.criticalPlies,
    };
    const status = verdict.tier === 'restrict' ? 'restricted' : verdict.tier === 'review' ? 'watch' : verdict.tier === 'monitor' ? 'watch' : 'clear';

    await this.db.query(
      `INSERT INTO player_fair_play_state
         (user_id, status, tier, score, screenings, plies, log_likelihood, signals, reason, model, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10, now())
       ON CONFLICT (user_id) DO UPDATE SET
         status = EXCLUDED.status, tier = EXCLUDED.tier, score = EXCLUDED.score,
         screenings = EXCLUDED.screenings, plies = EXCLUDED.plies,
         log_likelihood = EXCLUDED.log_likelihood, signals = EXCLUDED.signals,
         reason = EXCLUDED.reason, model = EXCLUDED.model, updated_at = now()`,
      [
        userId, status, verdict.tier, verdict.score, totals.screens, totals.plies,
        totals.logLikelihood, JSON.stringify(signals), verdict.reason, MODEL_VERSION,
      ],
    );

    if (verdict.tier !== previousTier) {
      await this.db.query(
        `INSERT INTO fair_play_events (user_id, kind, tier, score, detail)
         VALUES ($1,'tier-change',$2,$3,$4::jsonb)`,
        [userId, verdict.tier, verdict.score, JSON.stringify({ from: previousTier, to: verdict.tier, reason: verdict.reason, signals })],
      );
      await this.auditChange(userId, verdict);
    }
    if (verdict.tier === 'review' || verdict.tier === 'restrict') {
      await this.openAccountReview(userId, verdict);
      // The operator needs to know a payout is now held, not discover it when a
      // player complains. Fired without awaiting: screening must not wait on mail.
      void notifyAdminEmail({
        subject: verdict.tier === 'restrict' ? 'A player is restricted pending fair play review' : 'A player needs a fair play review',
        fields: [
          { label: 'Player', value: await playerName(this.db, userId) },
          { label: 'Action', value: verdict.tier === 'restrict' ? 'Staked play paused automatically' : 'Automatic review opened' },
          { label: 'Reason', value: verdict.reason },
        ],
        path: '/admin',
      });
    }
  }

  private async auditChange(userId: string, verdict: Verdict): Promise<void> {
    await this.db.transaction(async (tx: Queryable) => {
      await audit(tx, 'fair_play.tier_change', 'user', userId, {
        tier: verdict.tier, score: verdict.score, corroboration: verdict.corroboration, reason: verdict.reason,
      }, { type: 'system', id: null });
    });
  }

  /**
   * An open review is the mechanism the payout gate already understands, so an
   * account-level hold is expressed as a review on the most recent staked game.
   */
  private async openAccountReview(userId: string, verdict: Verdict): Promise<void> {
    /**
     * A hold has to land on a game whose money is still moving. A player on a
     * losing run may have no staked win at all, in which case any recent staked
     * game is used so the review still exists and the account state still gates
     * the payout. Without the preference, a losing streak quietly produced no
     * review and the hold only worked by luck.
     */
    const latest = await this.db.query<Row>(
      `SELECT g.id FROM games g
        WHERE (g.white_id = $1 OR g.black_id = $1) AND g.status = 'finished'
          AND COALESCE((g.terms->>'stakeCents')::int, 0) > 0
        ORDER BY
          CASE WHEN (g.white_id = $1 AND g.result = 'white') OR (g.black_id = $1 AND g.result = 'black')
            THEN 0 ELSE 1 END,
          g.ended_at DESC NULLS LAST, g.started_at DESC
        LIMIT 1`,
      [userId],
    );
    const gameId = latest.rows[0]?.id;
    if (!gameId) return;
    const existing = await this.db.query<Row>(
      `SELECT id FROM match_reviews WHERE game_id = $1 AND status IN ('open','reviewing') LIMIT 1`,
      [String(gameId)],
    );
    if (existing.rows.length) return;
    await this.db.query(
      `INSERT INTO match_reviews (id, game_id, status, reason, notes)
       VALUES ($1,$2,'open',$3,$4)`,
      [
        uuid(), String(gameId),
        verdict.tier === 'restrict'
          ? `Fair play: staked play paused pending review — ${verdict.reason}`
          : `Fair play: automatic review — ${verdict.reason}`,
        JSON.stringify({ automatic: true, tier: verdict.tier, corroboration: verdict.corroboration }),
      ],
    );
  }

  /** Whether staked play is currently paused for this account. */
  async restrictment(userId: string): Promise<{ restricted: boolean; reason: string | null }> {
    const result = await this.db.query<Row>(
      'SELECT tier, status, reason FROM player_fair_play_state WHERE user_id = $1', [userId],
    );
    const row = result.rows[0];
    if (!row || String(row.status) !== 'restricted') return { restricted: false, reason: null };
    return { restricted: true, reason: String(row.reason ?? 'Staked play is paused while a fair-play review is open') };
  }

  async state(userId: string): Promise<PlayerStateRow | null> {
    const result = await this.db.query<Row>(
      `SELECT s.*, u.username FROM player_fair_play_state s JOIN users u ON u.id = s.user_id WHERE s.user_id = $1`,
      [userId],
    );
    const row = result.rows[0];
    return row ? this.toState(row) : null;
  }

  /** The operator queue: everyone automated screening has anything to say about. */
  async queue(limit = 100): Promise<PlayerStateRow[]> {
    const result = await this.db.query<Row>(
      `SELECT s.*, u.username FROM player_fair_play_state s JOIN users u ON u.id = s.user_id
        WHERE s.tier <> 'none'
        ORDER BY CASE s.tier WHEN 'restrict' THEN 0 WHEN 'review' THEN 1 ELSE 2 END, s.score DESC, s.updated_at DESC
        LIMIT $1`,
      [Math.min(Math.max(limit, 1), 500)],
    );
    return result.rows.map((row) => this.toState(row));
  }

  /**
   * A person overrules the model. `clear` removes the hold and restores staked
   * play; `restrict` extends it. Both are logged against the administrator.
   */
  async decide(
    userId: string, actorId: string,
    decision: 'clear' | 'watch' | 'restrict', reason: string,
  ): Promise<PlayerStateRow | null> {
    const tier: FairPlayTier = decision === 'restrict' ? 'restrict' : decision === 'watch' ? 'monitor' : 'none';
    const status = decision === 'restrict' ? 'restricted' : decision === 'watch' ? 'watch' : 'clear';
    await this.db.query(
      `INSERT INTO player_fair_play_state (user_id, status, tier, score, reason, model, updated_at)
       VALUES ($1,$2,$3,0,$4,$5, now())
       ON CONFLICT (user_id) DO UPDATE SET status = EXCLUDED.status, tier = EXCLUDED.tier,
         reason = EXCLUDED.reason, updated_at = now()`,
      [userId, status, tier, reason, MODEL_VERSION],
    );
    await this.db.query(
      `INSERT INTO fair_play_events (user_id, kind, tier, score, actor_type, actor_id, detail)
       VALUES ($1,'manual-decision',$2,0,'admin',$3,$4::jsonb)`,
      [userId, tier, actorId, JSON.stringify({ decision, reason })],
    );
    await this.db.transaction(async (tx: Queryable) => {
      await audit(tx, `fair_play.${decision}`, 'user', userId, { decision, reason }, { type: 'admin', id: actorId });
    });
    if (decision !== 'restrict') {
      // Clearing the account clears the holds that were opened on its behalf.
      await this.db.query(
        `UPDATE match_reviews SET status = 'closed', decision = $2, notes = COALESCE(notes, '') || ' · ' || $3,
                resolved_at = now(), reviewer_id = $4
          WHERE status IN ('open','reviewing')
            AND game_id IN (SELECT id FROM games WHERE white_id = $1 OR black_id = $1)
            AND (notes IS NULL OR notes LIKE '%"automatic":true%')`,
        [userId, `fair-play-${decision}`, reason, actorId],
      );
    }
    return this.state(userId);
  }

  private toState(row: Row): PlayerStateRow {
    return {
      userId: String(row.user_id),
      username: String(row.username ?? ''),
      status: String(row.status) as PlayerStateRow['status'],
      tier: String(row.tier) as FairPlayTier,
      score: Number(row.score),
      screenings: Number(row.screenings),
      plies: Number(row.plies),
      logLikelihood: Number(row.log_likelihood),
      reason: row.reason === null ? null : String(row.reason),
      signals: (row.signals ?? {}) as Record<string, number>,
      restrictedUntil: row.restricted_until === null ? null : new Date(String(row.restricted_until)).toISOString(),
      updatedAt: new Date(String(row.updated_at)).toISOString(),
    };
  }
}
