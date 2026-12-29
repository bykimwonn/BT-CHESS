/**
 * Fair-play signal arithmetic.
 *
 * Everything in this file is pure: it turns move timings, engine verdicts and
 * focus telemetry into 0–100 signals. Nothing here decides a sanction — signals
 * only ever route a staked game to a human administrator. The weights and cut-offs
 * are deliberately kept out of player-facing responses.
 */

/**
 * Opening book theory is not evidence of anything. The first twelve plies (six
 * moves each) are excluded from accuracy scoring so a memorised line cannot look
 * like engine assistance.
 */
export const POST_OPENING_PLIES = 12;

/** A move that took between three and nine seconds is "thinking, not playing". */
export const NARROW_WINDOW = { minMs: 3_000, maxMs: 9_000 } as const;

/** Pacing flatter than this, over enough moves, stops looking human. */
export const FLAT_PACING_CV = 0.35;

/** The fewest moves before pacing variance means anything at all. */
export const MIN_PACING_MOVES = 12;

export interface TimingMove {
  ply: number;
  color: 'w' | 'b';
  /** Clock remaining after this move, as the server recorded it. */
  clockMs: number;
  createdAt?: string;
}

export interface ThinkTime {
  ply: number;
  color: 'w' | 'b';
  ms: number;
}

export interface PacingSummary {
  moves: number;
  averageMs: number;
  stdDevMs: number;
  /** stdDev / mean: 0 is a metronome, ~0.6+ is human. */
  coefficientOfVariation: number;
  /** Share of moves that landed in the narrow 3–9 s window. */
  narrowWindowShare: number;
  narrowWindowMoves: number;
}

export interface FocusSummary {
  /** Away spans recorded (tab hidden or window blurred). */
  awayEvents: number;
  /** Total time spent away, in milliseconds. */
  awayMs: number;
  /** Away spans that began while it was this player's turn. */
  turnSyncedSwitches: number;
  /** Significant viewport shrinks mid-game (split screen, floating window). */
  splitScreenFlags: number;
  /** Copy attempts or context menus over the board. */
  copyAttempts: number;
}

export const EMPTY_FOCUS: FocusSummary = {
  awayEvents: 0, awayMs: 0, turnSyncedSwitches: 0, splitScreenFlags: 0, copyAttempts: 0,
};

const clamp = (value: number, min = 0, max = 100): number => Math.min(max, Math.max(min, value));

/**
 * Time spent on each move, from the server's own clock.
 *
 * `clock_ms` is the clock remaining after the move, so the time spent is the
 * difference from the same player's previous move (plus the increment that was
 * credited back). When a row's clock arithmetic cannot be trusted — a paused
 * game, a flagged clock — the gap between `created_at` timestamps is used instead.
 */
export function thinkTimes(
  moves: TimingMove[],
  options: { baseMs: number; incrementMs?: number; skipPlies?: number },
): ThinkTime[] {
  const skip = options.skipPlies ?? 0;
  const increment = options.incrementMs ?? 0;
  const lastClock = new Map<string, number>();
  let previousAt: number | null = null;
  const out: ThinkTime[] = [];
  for (const move of moves) {
    const createdAt = move.createdAt ? Date.parse(move.createdAt) : NaN;
    const clockBefore = lastClock.get(move.color) ?? options.baseMs;
    let ms = clockBefore - move.clockMs + increment;
    if (!Number.isFinite(ms) || ms <= 0 || ms > options.baseMs * 2) {
      // Fall back to wall-clock spacing between consecutive moves.
      const wall = Number.isFinite(createdAt) && previousAt !== null ? createdAt - previousAt : NaN;
      ms = Number.isFinite(wall) && wall > 0 && wall <= 3_600_000 ? wall : 0;
    }
    lastClock.set(move.color, move.clockMs);
    if (Number.isFinite(createdAt)) previousAt = createdAt;
    if (move.ply > skip && ms > 0) out.push({ ply: move.ply, color: move.color, ms });
  }
  return out;
}

/** Mean, spread and the share of "thinking" moves. Empty input is all zeroes. */
export function pacingSummary(samples: ThinkTime[]): PacingSummary {
  if (!samples.length) {
    return { moves: 0, averageMs: 0, stdDevMs: 0, coefficientOfVariation: 0, narrowWindowShare: 0, narrowWindowMoves: 0 };
  }
  const total = samples.reduce((sum, sample) => sum + sample.ms, 0);
  const averageMs = total / samples.length;
  const variance = samples.reduce((sum, sample) => sum + (sample.ms - averageMs) ** 2, 0) / samples.length;
  const stdDevMs = Math.sqrt(variance);
  const narrowWindowMoves = samples.filter((sample) => sample.ms >= NARROW_WINDOW.minMs && sample.ms <= NARROW_WINDOW.maxMs).length;
  return {
    moves: samples.length,
    averageMs: Math.round(averageMs),
    stdDevMs: Math.round(stdDevMs),
    coefficientOfVariation: averageMs > 0 ? Number((stdDevMs / averageMs).toFixed(3)) : 0,
    narrowWindowShare: samples.length ? Number((narrowWindowMoves / samples.length).toFixed(3)) : 0,
    narrowWindowMoves,
  };
}

export function isFlatPacing(pacing: PacingSummary): boolean {
  return pacing.moves >= MIN_PACING_MOVES && pacing.coefficientOfVariation < FLAT_PACING_CV;
}

/**
 * How robotic the timing looks. Zero unless the pacing is genuinely flat over
 * enough moves; near-perfect accuracy on top of flat pacing pushes it higher.
 */
export function moveTimingScore(pacing: PacingSummary, averageLossCp: number | null): number {
  if (!isFlatPacing(pacing)) return 0;
  const flatness = clamp((FLAT_PACING_CV - pacing.coefficientOfVariation) / 0.2, 0, 1);
  let score = 35 + flatness * 35;
  if (pacing.narrowWindowShare >= 0.5) score += 10;
  if (averageLossCp !== null && averageLossCp < 25) score += 20;
  return Math.round(clamp(score));
}

/**
 * How much the away-from-board pattern looks like consultation rather than life.
 *
 * One brief switch — a call, a notification — scores zero. The signal only starts
 * moving when switches repeat and, above all, when they land on the player's own
 * turn, which is exactly when a second phone would be picked up.
 */
export function focusScore(summary: FocusSummary): number {
  const { awayEvents, awayMs, turnSyncedSwitches, splitScreenFlags, copyAttempts } = summary;
  if (awayEvents <= 1 && awayMs < 60_000 && turnSyncedSwitches <= 1) return 0;
  let score = 0;
  if (turnSyncedSwitches >= 4) score += 45 + Math.min(15, (turnSyncedSwitches - 4) * 5);
  else if (turnSyncedSwitches === 3) score += 25;
  else if (turnSyncedSwitches === 2) score += 10;
  else if (awayEvents >= 3) score += 8;
  if (awayMs >= 300_000) score += 15;
  else if (awayMs >= 120_000) score += 8;
  score += Math.min(20, splitScreenFlags * 10);
  score += Math.min(15, copyAttempts * 5);
  return Math.round(clamp(score));
}

export interface EngineVerdict {
  /** Moves the engine's top choice matched, after the opening cutoff. */
  engineMatches: number;
  /** Moves judged after the opening cutoff. */
  analysedMoves: number;
  averageLossCp: number | null;
}

/** Engine verdict for one side, measured only after the opening cutoff. */
export function postOpeningVerdict(
  moves: Array<{ ply: number; uci: string; bestMove: string | null; lossCp: number | null }>,
  color: 'w' | 'b',
): EngineVerdict {
  const own = moves.filter((move) => move.ply > POST_OPENING_PLIES && (move.ply % 2 === 1 ? 'w' : 'b') === color);
  const analysed = own.filter((move) => move.bestMove !== null && move.lossCp !== null);
  const engineMatches = analysed.filter((move) => move.bestMove === move.uci).length;
  const averageLossCp = analysed.length
    ? Math.round(analysed.reduce((sum, move) => sum + (move.lossCp ?? 0), 0) / analysed.length)
    : null;
  return { engineMatches, analysedMoves: analysed.length, averageLossCp };
}

export function engineSimilarityScore(verdict: EngineVerdict): number {
  const matchRate = verdict.analysedMoves ? verdict.engineMatches / verdict.analysedMoves : 0;
  const lossComponent = verdict.averageLossCp === null ? 0 : Math.max(0, 1 - verdict.averageLossCp / 120);
  return Math.round(clamp((matchRate * 0.65 + lossComponent * 0.35) * 100));
}

export interface RiskParts {
  engineSimilarity: number;
  moveTiming: number;
  focusTelemetry: number;
}

/**
 * One number for the queue. Engine similarity dominates, but a merely suspicious
 * engine score becomes materially more interesting when the clock or the tab
 * switches say the player was doing something other than thinking.
 */
export function compositeRiskScore({ engineSimilarity, moveTiming, focusTelemetry }: RiskParts): number {
  const base = engineSimilarity * 0.6 + moveTiming * 0.25 + focusTelemetry * 0.15;
  const paired = engineSimilarity >= 65 && (moveTiming >= 40 || focusTelemetry >= 40);
  return Math.round(clamp(Math.max(base, paired ? 70 : 0)));
}

/** The single rule the automatic queue uses. Human review is still the actor. */
export function needsHumanReview({ engineSimilarity, moveTiming, focusTelemetry }: RiskParts): boolean {
  return engineSimilarity >= 80 || (engineSimilarity >= 65 && (moveTiming >= 40 || focusTelemetry >= 40));
}
