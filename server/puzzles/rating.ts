/**
 * Puzzle rating maths, modelled on how Lichess rates puzzles.
 *
 * Lichess treats every puzzle attempt as a rated game between the solver and the
 * position: solving is a win, a wrong move (or giving up) is a loss, and the
 * rating change comes from Glicko-2 — the same algorithm as their game ratings.
 * Both sides move, so a puzzle that keeps beating people drifts up and a puzzle
 * everyone solves drifts down. That is what makes a puzzle's rating a measure of
 * difficulty rather than a number someone typed in.
 *
 * Two details matter as much as the formula:
 *
 *  - Only the *first* attempt at a puzzle is rated. Replaying one you have
 *    already seen changes nothing, which is why repeats are worth avoiding.
 *  - Training a single theme pays less than the mixed stream, because the theme
 *    itself is a hint. Lichess pays a tenth for the mates and a fifth for most
 *    other themes.
 *
 * Everything here is pure arithmetic so it can be tested without a database.
 */

export interface Glicko {
  /** Rating on the familiar 1500-centred scale. */
  rating: number;
  /** Rating deviation: how unsure the estimate is. 350 = new, 45 = confident. */
  deviation: number;
  /** Glicko-2 volatility. */
  volatility: number;
}

export const GLICKO_SCALE = 173.7178;
/** System constant: how much a rating is allowed to swing on one result. */
export const GLICKO_TAU = 0.5;
export const MIN_DEVIATION = 45;
export const MAX_DEVIATION = 350;
export const MIN_RATING = 400;
export const MAX_RATING = 3300;
/** Above this deviation a rating is shown as provisional (Lichess uses 110). */
export const PROVISIONAL_DEVIATION = 110;

export const NEW_PLAYER: Glicko = { rating: 1500, deviation: 350, volatility: 0.06 };
/** Lichess-sourced ratings are settled; 80 is the usual "played at least 100 games" band. */
export const SETTLED_PUZZLE: Glicko = { rating: 1500, deviation: 80, volatility: 0.06 };
/** Composed or freshly imported positions have not been seen by anyone yet. */
export const UNSETTLED_PUZZLE: Glicko = { rating: 1500, deviation: 250, volatility: 0.06 };

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** `g(φ)`: how much a deviation dampens the result's information. */
function gFactor(deviation: number): number {
  const phi = deviation / GLICKO_SCALE;
  return 1 / Math.sqrt(1 + (3 * phi * phi) / (Math.PI * Math.PI));
}

/** The score the rating says to expect: 1 = solver should win, 0.5 = even. */
export function expectedScore(solverRating: number, puzzleRating: number): number {
  return 1 / (1 + 10 ** ((puzzleRating - solverRating) / 400));
}

/**
 * Chance a solver of this rating lands the puzzle, in player terms. Used for the
 * "about 1 in 3 players solve this" hint next to a puzzle.
 */
export function solveChance(solverRating: number, puzzleRating: number): number {
  return Math.round(expectedScore(solverRating, puzzleRating) * 100);
}

/**
 * How much a themed stream discounts the rating change. The theme narrows the
 * search, so a themed solve proves less than the same solve in the mixed stream.
 */
export function themeFactor(theme: string | null | undefined): number {
  if (!theme) return 1;
  if (/^mateIn\d+$/.test(theme)) return 0.1;
  return 0.2;
}

/** Glicko-2's volatility iteration (Illinois algorithm), from Glickman's paper. */
function newVolatility(phi: number, sigma: number, v: number, delta: number): number {
  const a = Math.log(sigma * sigma);
  const tau = GLICKO_TAU;
  const phi2 = phi * phi;
  const delta2 = delta * delta;

  const f = (x: number): number => {
    const e = Math.exp(x);
    const numerator = e * (delta2 - phi2 - v - e);
    const denominator = 2 * (phi2 + v + e) ** 2;
    return (numerator / denominator) - ((x - a) / (tau * tau));
  };

  let A = a;
  let B: number;
  if (delta2 > phi2 + v) {
    B = Math.log(delta2 - phi2 - v);
  } else {
    let k = 1;
    while (f(a - k * tau) < 0 && k < 1000) k += 1;
    B = a - k * tau;
  }

  let fA = f(A);
  let fB = f(B);
  let guard = 0;
  while (Math.abs(B - A) > 1e-6 && guard < 1000) {
    const C = A + ((A - B) * fA) / (fB - fA);
    const fC = f(C);
    if (fC * fB <= 0) { A = B; fA = fB; } else { A = C; fA = fC; }
    B = C;
    fB = fC;
    guard += 1;
  }
  return Math.exp(A / 2);
}

/**
 * One rated result between a solver and a puzzle. `score` is 1 for a solve and 0
 * for a miss; the puzzle gets the opposite result, which is how its rating tracks
 * the people who actually try it.
 *
 * The rating comes back unrounded. A settled puzzle moves by a fraction of a
 * point per attempt, and rounding each step would freeze it; the caller keeps the
 * exact number and rounds only what it shows.
 */
export function updateGlicko(subject: Glicko, opponent: Glicko, score: 0 | 1): Glicko {
  const mu = (subject.rating - 1500) / GLICKO_SCALE;
  const phi = clamp(subject.deviation, MIN_DEVIATION, MAX_DEVIATION) / GLICKO_SCALE;
  const opponentMu = (opponent.rating - 1500) / GLICKO_SCALE;
  const opponentPhi = clamp(opponent.deviation, MIN_DEVIATION, MAX_DEVIATION) / GLICKO_SCALE;

  const g = gFactor(opponent.deviation);
  const expected = 1 / (1 + Math.exp(-g * (mu - opponentMu)));

  const variance = 1 / (g * g * expected * (1 - expected));
  const improvement = variance * g * (score - expected);
  const volatility = newVolatility(phi, subject.volatility, variance, improvement);

  const phiStar = Math.sqrt(phi * phi + volatility * volatility);
  const newPhi = 1 / Math.sqrt(1 / (phiStar * phiStar) + 1 / variance);
  const newMu = mu + newPhi * newPhi * g * (score - expected);

  return {
    rating: clamp(1500 + newMu * GLICKO_SCALE, MIN_RATING, MAX_RATING),
    deviation: clamp(newPhi * GLICKO_SCALE, MIN_DEVIATION, MAX_DEVIATION),
    volatility,
  };
}

/**
 * The rated move for one attempt. The solver's rating moves by the Glicko result,
 * scaled by the theme discount; the puzzle's rating moves in the opposite
 * direction. Returns integers so the database and the UI agree exactly.
 */
export function rateAttempt(input: {
  solver: Glicko;
  puzzle: Glicko;
  correct: boolean;
  theme?: string | null;
}): { solver: Glicko; puzzle: Glicko; delta: number; expected: number } {
  const score: 0 | 1 = input.correct ? 1 : 0;
  const solverAfter = updateGlicko(input.solver, input.puzzle, score);
  const puzzleAfter = updateGlicko(input.puzzle, input.solver, (input.correct ? 0 : 1) as 0 | 1);
  const factor = themeFactor(input.theme);
  const rawDelta = (solverAfter.rating - input.solver.rating) * factor;
  // A solve always pays at least a point and a miss always costs at least one, so
  // a themed stream is still worth playing — it just pays less.
  const delta = Math.round(rawDelta) || (input.correct ? 1 : -1) * Math.round(Math.abs(rawDelta) || 1);
  const scaled: Glicko = {
    ...solverAfter,
    rating: Math.round(clamp(input.solver.rating + delta, MIN_RATING, MAX_RATING)),
    // A player's rating and its deviation are whole numbers in the database and on
    // screen; only a puzzle needs the fraction, to keep drifting slowly.
    deviation: Math.round(solverAfter.deviation),
  };
  return {
    solver: scaled,
    puzzle: {
      ...puzzleAfter,
      // Two decimals is more than any single attempt can justify, and it keeps the
      // stored value stable enough to display.
      rating: Math.round(puzzleAfter.rating * 100) / 100,
      deviation: Math.round(puzzleAfter.deviation * 100) / 100,
    },
    delta: scaled.rating - input.solver.rating,
    expected: expectedScore(input.solver.rating, input.puzzle.rating),
  };
}

// ---------------------------------------------------------------- difficulty

export type DifficultyKey = 'beginner' | 'easy' | 'intermediate' | 'advanced' | 'expert';

export interface Difficulty {
  key: DifficultyKey;
  label: string;
  /** One line a player can act on. */
  hint: string;
}

const BANDS: Array<{ upTo: number; value: Difficulty }> = [
  { upTo: 900, value: { key: 'beginner', label: 'Beginner', hint: 'One clear move, often a mate.' } },
  { upTo: 1300, value: { key: 'easy', label: 'Easy', hint: 'Spot the tactic quickly.' } },
  { upTo: 1700, value: { key: 'intermediate', label: 'Intermediate', hint: 'Two or three moves of calculation.' } },
  { upTo: 2100, value: { key: 'advanced', label: 'Advanced', hint: 'Quiet moves and long lines.' } },
  { upTo: Infinity, value: { key: 'expert', label: 'Expert', hint: 'Expect to miss it the first time.' } },
];

/**
 * Difficulty from the puzzle's own rating, nudged up for long solutions — a
 * four-move line at 1400 plays harder than a one-mover at the same number.
 */
export function difficultyOf(rating: number, solverMoves = 1): Difficulty {
  const adjusted = rating + (solverMoves >= 4 ? 150 : solverMoves >= 3 ? 60 : 0);
  return BANDS.find((band) => adjusted < band.upTo)?.value ?? BANDS[BANDS.length - 1]!.value;
}

/**
 * A starting rating for a position that has no Lichess rating of its own.
 * Solution length dominates — on the Lichess database a one-move puzzle sits
 * around 950, two moves around 1350 and every extra move adds about 250 — and the
 * theme shifts it: a quiet defensive move is harder than a fork, while being told
 * "mate in 1" makes it easier.
 */
export function ratingFromShape(theme: string, solverMoves: number): number {
  const moves = Math.max(1, Math.min(8, solverMoves));
  const base = 950 + (moves - 1) * 250;
  const themeShift: Record<string, number> = {
    mateIn1: -80, mateIn2: 0, mateIn3: 60, mateIn4: 120,
    fork: -20, pin: 0, skewer: 20, hangingPiece: -40, discoveredAttack: 40,
    sacrifice: 60, deflection: 60, quietMove: 220, defensiveMove: 200,
    zugzwang: 200, endgame: 150, opening: -60,
  };
  const shift = themeShift[theme] ?? 0;
  return Math.round(clamp(base + shift, MIN_RATING, MAX_RATING));
}
