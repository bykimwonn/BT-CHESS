/**
 * Storage for fair-play signals.
 *
 * One row per (game, player, kind): a review can be re-run or receive more
 * telemetry and the row is updated in place rather than piling up duplicates. The
 * unique index created in migration 021 is what makes the upsert safe.
 */
import type { Database, Queryable, Row } from '../db/client.js';
import { uuid } from '../services/ids.js';
import { isUniqueViolation } from '../services/errors.js';
import { EMPTY_FOCUS, focusScore, type FocusSummary } from './signals.js';

export type SignalKind = 'engine_similarity' | 'move_timing' | 'focus_telemetry' | 'risk_score' | 'player_report';

export interface ReviewPlayerSummary {
  userId: string;
  username: string;
  color: 'white' | 'black';
  engineSimilarity: number;
  moveTiming: number;
  focusTelemetry: number;
  riskScore: number;
  flagged: boolean;
}

const limit = (value: number, max: number): number => Math.min(max, Math.max(0, Math.round(value)));

function numbersFromDetail(detail: unknown): FocusSummary {
  const source = (detail ?? {}) as Partial<FocusSummary>;
  return {
    awayEvents: limit(Number(source.awayEvents ?? 0), 10_000),
    awayMs: limit(Number(source.awayMs ?? 0), 86_400_000),
    turnSyncedSwitches: limit(Number(source.turnSyncedSwitches ?? 0), 10_000),
    splitScreenFlags: limit(Number(source.splitScreenFlags ?? 0), 10_000),
    copyAttempts: limit(Number(source.copyAttempts ?? 0), 10_000),
  };
}

/** Upsert one signal row, so re-running a review never multiplies rows. */
export async function writeSignal(
  tx: Queryable, gameId: string, userId: string, kind: SignalKind, score: number, detail: Record<string, unknown>,
): Promise<void> {
  await tx.query(
    `INSERT INTO fair_play_signals (game_id, user_id, kind, score, detail)
     VALUES ($1,$2,$3,$4,$5::jsonb)
     ON CONFLICT (game_id, user_id, kind)
     DO UPDATE SET score = EXCLUDED.score, detail = EXCLUDED.detail, created_at = now()`,
    [gameId, userId, kind, Math.round(Math.min(100, Math.max(0, score))), JSON.stringify(detail)],
  );
}

export interface FocusDelta extends Partial<FocusSummary> {
  staked?: boolean;
}

/**
 * Merge a batch of telemetry into the player's focus row and rescore it.
 *
 * Every counter is additive, so the score describes the whole game rather than the
 * last batch. The row is locked while it is updated; a rare insert race is retried
 * once, which the unique index guarantees is enough.
 */
export async function recordFocusTelemetry(
  db: Database, gameId: string, userId: string, delta: FocusDelta,
): Promise<FocusSummary> {
  const apply = async () => db.transaction(async (tx) => {
    const existing = await tx.query<Row>(
      `SELECT id, detail FROM fair_play_signals
        WHERE game_id = $1 AND user_id = $2 AND kind = 'focus_telemetry' FOR UPDATE`,
      [gameId, userId],
    );
    const previous = numbersFromDetail(existing.rows[0]?.detail);
    const merged: FocusSummary = {
      awayEvents: previous.awayEvents + (delta.awayEvents ?? 0),
      awayMs: Math.min(86_400_000, previous.awayMs + (delta.awayMs ?? 0)),
      turnSyncedSwitches: previous.turnSyncedSwitches + (delta.turnSyncedSwitches ?? 0),
      splitScreenFlags: previous.splitScreenFlags + (delta.splitScreenFlags ?? 0),
      copyAttempts: previous.copyAttempts + (delta.copyAttempts ?? 0),
    };
    const detail = {
      ...merged,
      staked: delta.staked ?? Boolean((existing.rows[0]?.detail as { staked?: boolean } | undefined)?.staked),
      lastEventAt: new Date().toISOString(),
    };
    const score = focusScore(merged);
    if (existing.rows.length) {
      await tx.query(
        'UPDATE fair_play_signals SET score = $2, detail = $3::jsonb WHERE id = $1',
        [existing.rows[0].id, score, JSON.stringify(detail)],
      );
    } else {
      await tx.query(
        `INSERT INTO fair_play_signals (game_id, user_id, kind, score, detail)
         VALUES ($1,$2,'focus_telemetry',$3,$4::jsonb)`,
        [gameId, userId, score, JSON.stringify(detail)],
      );
    }
    return merged;
  });
  try {
    return await apply();
  } catch (error) {
    if (isUniqueViolation(error)) return apply();
    throw error;
  }
}

export interface PlayerSignals {
  engineSimilarity: { score: number; detail: Record<string, unknown> };
  moveTiming: { score: number; detail: Record<string, unknown> } | null;
  focusTelemetry: { score: number; detail: Record<string, unknown> } | null;
  riskScore: number | null;
}

/** Every stored signal for a game, keyed by player. */
export async function signalsForGame(db: Queryable, gameId: string): Promise<Map<string, Record<string, { score: number; detail: Record<string, unknown> }>>> {
  const result = await db.query<Row>(
    'SELECT user_id, kind, score, detail FROM fair_play_signals WHERE game_id = $1',
    [gameId],
  );
  const out = new Map<string, Record<string, { score: number; detail: Record<string, unknown> }>>();
  for (const row of result.rows) {
    const userId = String(row.user_id);
    const entry = out.get(userId) ?? {};
    entry[String(row.kind)] = {
      score: Number(row.score),
      detail: (row.detail ?? {}) as Record<string, unknown>,
    };
    out.set(userId, entry);
  }
  return out;
}

/** Zeroed baseline for a player with no telemetry yet. */
export function focusOf(signals: Record<string, { score: number; detail: Record<string, unknown> }> | undefined): FocusSummary {
  const stored = signals?.focus_telemetry;
  return stored ? numbersFromDetail(stored.detail) : { ...EMPTY_FOCUS };
}

/**
 * Create one open review for a game when any player's signals are elevated.
 *
 * Automatic checks never sanction anyone: this only puts the match in front of an
 * administrator with the numbers attached.
 */
export async function openReviewIfNeeded(
  db: Database,
  gameId: string,
  players: ReviewPlayerSummary[],
  options: { actorId: string | null; automatic?: boolean; reason?: string },
): Promise<{ reviewId: string | null; flagged: ReviewPlayerSummary[] }> {
  const flagged = players.filter((player) => player.flagged);
  if (!flagged.length) return { reviewId: null, flagged };
  const summary = flagged
    .map((player) => `@${player.username} (risk ${player.riskScore})`)
    .join(', ');
  const reason = options.reason ?? `${options.automatic ? 'Automatic fair-play check' : 'Engine-similarity review'}: ${summary}`;
  return db.transaction(async (tx) => {
    const open = await tx.query<Row>(
      `SELECT id FROM match_reviews WHERE game_id = $1 AND status IN ('open','reviewing')
        ORDER BY created_at DESC LIMIT 1`,
      [gameId],
    );
    const reviewId = open.rows.length ? String(open.rows[0].id) : uuid();
    if (open.rows.length) {
      await tx.query('UPDATE match_reviews SET reason = $2 WHERE id = $1', [reviewId, reason]);
    } else {
      await tx.query(
        `INSERT INTO match_reviews (id, game_id, status, reason, notes)
         VALUES ($1,$2,'open',$3,$4)`,
        [reviewId, gameId, reason, JSON.stringify({ players })],
      );
    }
    return { reviewId, flagged };
  });
}
