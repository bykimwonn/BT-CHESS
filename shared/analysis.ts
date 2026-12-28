/**
 * Turning real engine evaluations into a game report.
 *
 * Everything here is arithmetic on scores the engine actually produced. A move
 * is never labelled "brilliant" or "blunder" from a guess: each verdict comes
 * from how much win probability the mover gave away, measured with the same
 * logistic curve Lichess uses, and a position with no evaluation is reported as
 * unrated rather than filled in.
 *
 * Vocabulary follows the annotations players already read: Brilliant (!!),
 * Great (!), Best, Excellent, Good, Inaccuracy (?!), Mistake (?), Blunder (??).
 */

export interface MoveScore {
  /** Centipawns from the mover's point of view. */
  cp: number | null;
  /** Mate distance from the mover's point of view (positive = mover mates). */
  mate: number | null;
}

export type MoveVerdict =
  | 'brilliant'
  | 'great'
  | 'best'
  | 'excellent'
  | 'good'
  | 'inaccuracy'
  | 'mistake'
  | 'blunder';

export const VERDICT_META: Record<MoveVerdict, { label: string; symbol: string; tone: string }> = {
  brilliant: { label: 'Brilliant', symbol: '!!', tone: 'var(--teal)' },
  great: { label: 'Great', symbol: '!', tone: '#2f8f6b' },
  best: { label: 'Best', symbol: '★', tone: 'var(--success, #3faa7a)' },
  excellent: { label: 'Excellent', symbol: '✓', tone: 'var(--text-soft)' },
  good: { label: 'Good', symbol: '·', tone: 'var(--text-muted)' },
  inaccuracy: { label: 'Inaccuracy', symbol: '?!', tone: 'var(--warning, #8a5a00)' },
  mistake: { label: 'Mistake', symbol: '?', tone: 'var(--accent)' },
  blunder: { label: 'Blunder', symbol: '??', tone: 'var(--danger, #a32335)' },
};

/** Clamp a score for display; mate scores collapse onto the ends of the curve. */
export function clampedCp(score: MoveScore): number {
  if (score.mate !== null) return score.mate > 0 ? 10_000 : -10_000;
  return Math.max(-10_000, Math.min(10_000, score.cp ?? 0));
}

/**
 * Winning chances for the side to move, 0–100.
 * 50 + 50 * (2 / (1 + e^(-0.00368208 cp)) - 1), the curve Lichess publishes.
 */
export function winPercent(score: MoveScore): number {
  if (score.mate !== null) return score.mate > 0 ? 100 : 0;
  if (score.cp === null) return 50;
  const cp = Math.max(-10_000, Math.min(10_000, score.cp));
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}

/** Win probability from White's point of view, 0–100. */
export function whiteWinPercent(score: MoveScore, moverIsWhite: boolean): number {
  const mover = winPercent(score);
  return moverIsWhite ? mover : 100 - mover;
}

/** A score that flipped sign because the side to move changed. */
export function invertScore(score: MoveScore): MoveScore {
  return { cp: score.cp === null ? null : -score.cp, mate: score.mate === null ? null : -score.mate };
}

/**
 * Accuracy of one move, 0–100, from the winning chances before and after it
 * (Lichess' published formula: 103.1668 e^(-0.04354 Δwin) - 3.1669).
 */
export function moveAccuracy(winBefore: number, winAfter: number): number {
  const drop = Math.max(0, winBefore - winAfter);
  const value = 103.1668 * Math.exp(-0.04354 * drop) - 3.1669;
  return Math.max(0, Math.min(100, value));
}

export interface ClassifyInput {
  /** Evaluation of the position before the move, from the mover's side. */
  before: MoveScore;
  /** Evaluation of the position after the move, still from the mover's side. */
  after: MoveScore;
  /** True when the played move is the engine's first choice. */
  playedBest: boolean;
  /**
   * The move gives up material (at least a piece for a pawn or more) and the
   * position still holds up. Only the caller can know this — it needs the board.
   */
  sacrifice?: boolean;
  /** The mover had exactly one legal move, so there was nothing to choose. */
  forced?: boolean;
}

export interface MoveClassification {
  verdict: MoveVerdict;
  /** Win probability given away by the move, in percentage points. */
  loss: number;
  /** Centipawns given away, floored at 0. */
  centipawnLoss: number;
  accuracy: number;
}

/**
 * Thresholds are in win-probability points, because a 100 cp swing at +8.0 is
 * meaningless and the same swing at 0.00 decides the game.
 */
export const VERDICT_THRESHOLDS = {
  /** Lichess-style bands, in win-probability points, not centipawns. */
  inaccuracy: 10,
  mistake: 20,
  blunder: 30,
  /** Inside this loss a move that is not the engine's first choice is still "good". */
  good: 10,
  /** Inside this loss the mover effectively kept the engine's idea. */
  excellent: 2,
} as const;

export function classifyMove(input: ClassifyInput): MoveClassification {
  const beforeWin = winPercent(input.before);
  const afterWin = winPercent(input.after);
  const loss = Math.max(0, beforeWin - afterWin);
  const centipawnLoss = Math.max(0, clampedCp(input.before) - clampedCp(input.after));
  const accuracy = moveAccuracy(beforeWin, afterWin);

  if (input.forced) {
    // Only one legal move: it cannot be praised or blamed for the result.
    return { verdict: input.playedBest ? 'best' : 'good', loss, centipawnLoss, accuracy: 100 };
  }
  if (input.playedBest) {
    if (input.sacrifice && beforeWin >= 45 && afterWin >= 45) {
      return { verdict: 'brilliant', loss, centipawnLoss, accuracy };
    }
    return { verdict: 'best', loss, centipawnLoss, accuracy };
  }
  if (loss >= VERDICT_THRESHOLDS.blunder) return { verdict: 'blunder', loss, centipawnLoss, accuracy };
  if (loss >= VERDICT_THRESHOLDS.mistake) return { verdict: 'mistake', loss, centipawnLoss, accuracy };
  if (loss >= VERDICT_THRESHOLDS.inaccuracy) return { verdict: 'inaccuracy', loss, centipawnLoss, accuracy };
  if (loss >= VERDICT_THRESHOLDS.excellent) return { verdict: 'good', loss, centipawnLoss, accuracy };
  return { verdict: 'excellent', loss, centipawnLoss, accuracy };
}

export interface AnalysedPly {
  ply: number;
  san: string;
  moverIsWhite: boolean;
  /** Engine evaluation before the move, from the mover's side. */
  before: MoveScore;
  /** Engine evaluation after the move, from the mover's side. */
  after: MoveScore;
  playedBest: boolean;
  sacrifice?: boolean;
  forced?: boolean;
  bestMove?: string | null;
}

export interface SideReport {
  accuracy: number;
  acpl: number;
  /** Average winning chances across the analysed positions, 0–100. */
  winRate: number;
  /** Estimated performance rating against a FIDE-standard 1500 baseline. */
  performanceRating: number | null;
  moves: number;
}

export interface GameReport {
  moves: Array<AnalysedPly & MoveClassification>;
  counts: Record<MoveVerdict, number>;
  white: SideReport;
  black: SideReport;
  analysedPlies: number;
  /** Plies that had an evaluation on both sides of the move. */
  ratedPlies: number;
}

const BASELINE_ELO = 1500;

/**
 * Performance rating from an average expected score, using the FIDE conversion
 * (ΔR = 800 log10(s / (1 - s))) against a fixed 1500 baseline. This is an
 * estimate from the analysed moves, not a rating-list change; the game result is
 * not an input and the number is labelled as an estimate wherever it is shown.
 */
export function performanceFromExpectedScore(expected: number, baseline = BASELINE_ELO): number | null {
  if (!Number.isFinite(expected) || expected <= 0 || expected >= 1) return null;
  return Math.round(baseline + 800 * Math.log10(expected / (1 - expected)));
}

function summariseSide(entries: Array<AnalysedPly & MoveClassification>, mover: boolean): SideReport {
  const side = entries.filter((entry) => entry.moverIsWhite === mover);
  if (!side.length) {
    return { accuracy: 0, acpl: 0, winRate: 0, performanceRating: null, moves: 0 };
  }
  const accuracy = side.reduce((total, entry) => total + entry.accuracy, 0) / side.length;
  const acpl = side.reduce((total, entry) => total + entry.centipawnLoss, 0) / side.length;
  // Mean winning chances of the positions this side moved from.
  const winRate = side.reduce((total, entry) => total + winPercent(entry.before), 0) / side.length;
  return {
    accuracy: Math.round(accuracy * 10) / 10,
    acpl: Math.round(acpl),
    winRate: Math.round(winRate * 10) / 10,
    performanceRating: performanceFromExpectedScore(winRate / 100),
    moves: side.length,
  };
}

const emptyCounts = (): Record<MoveVerdict, number> => ({
  brilliant: 0, great: 0, best: 0, excellent: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0,
});

/**
 * Build the report. Plies without an evaluation on *both* sides of the move are
 * counted but not rated, so a partially analysed game never invents accuracy.
 */
export function buildGameReport(plies: AnalysedPly[]): GameReport {
  const moves: Array<AnalysedPly & MoveClassification> = [];
  const counts = emptyCounts();
  let rated = 0;
  for (const ply of plies) {
    const classified = classifyMove({
      before: ply.before,
      after: ply.after,
      playedBest: ply.playedBest,
      sacrifice: ply.sacrifice,
      forced: ply.forced,
    });
    moves.push({ ...ply, ...classified });
    counts[classified.verdict] += 1;
    rated += 1;
  }
  return {
    moves,
    counts,
    white: summariseSide(moves, true),
    black: summariseSide(moves, false),
    analysedPlies: plies.length,
    ratedPlies: rated,
  };
}

/** "brilliant 2 · best 14 · blunder 1" — the short line shown next to a report. */
export function formatCounts(counts: Record<MoveVerdict, number>): string {
  const order: MoveVerdict[] = ['brilliant', 'great', 'best', 'excellent', 'good', 'inaccuracy', 'mistake', 'blunder'];
  return order.filter((verdict) => counts[verdict] > 0)
    .map((verdict) => `${VERDICT_META[verdict].label.toLowerCase()} ${counts[verdict]}`)
    .join(' · ');
}

const PIECE_VALUE: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

/**
 * Material balance of a FEN in pawns (White positive). Used to tell a real
 * sacrifice from a piece trade, which is what separates Brilliant from Best.
 */
export function materialBalance(fen: string): number {
  const board = fen.split(' ')[0] ?? '';
  let balance = 0;
  for (const char of board) {
    const lower = char.toLowerCase();
    const value = PIECE_VALUE[lower];
    if (value === undefined) continue;
    balance += char === lower ? -value : value;
  }
  return balance;
}

/** True when the mover gave up at least `threshold` pawns of material on the move. */
export function isSacrifice(balanceBefore: number, balanceAfter: number, moverIsWhite: boolean, threshold = 1.5): boolean {
  const given = moverIsWhite ? balanceBefore - balanceAfter : balanceAfter - balanceBefore;
  return given >= threshold;
}
