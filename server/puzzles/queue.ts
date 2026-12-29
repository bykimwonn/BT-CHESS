/**
 * Which puzzle comes next.
 *
 * Lichess serves the next puzzle from a band around your rating and never hands
 * you a position you have already tried; an unfinished puzzle stays "current" (on
 * their board you get the same one back) so walking away is not a free skip. This
 * module does the same three things for us:
 *
 *  - resume the puzzle a player already has in front of them,
 *  - never serve one they have attempted,
 *  - widen the band (100 → 250 → 600 → anything) instead of repeating.
 *
 * When a theme runs out, the answer is "exhausted" rather than a repeat: the whole
 * point is that the number of puzzles you have done only ever grows.
 */
import type { Queryable } from '../db/client.js';

export interface QueuePuzzle extends Record<string, unknown> {
  id: string;
  fen: string;
  theme: string;
  rating: number;
  source: string;
  deviation: number;
  plays: number;
  /** Length of the stored line, including the opponent's answers. */
  solution_len: number;
}

export interface NextPuzzle {
  item: QueuePuzzle | null;
  targetRating: number;
  band: number | null;
  /** True when the server handed back the puzzle this player already had. */
  resumed: boolean;
  /** Puzzles in this theme (or overall) this player has not attempted yet. */
  remaining: number;
  /** Nothing left to serve in this filter — the player has seen them all. */
  exhausted: boolean;
}

const SELECT_COLUMNS =
  'p.id, p.fen, p.theme, p.rating, p.source, p.rd AS deviation, p.plays, COALESCE(cardinality(p.solution), 0) AS solution_len';
const BANDS: Array<number | null> = [100, 250, 600, null];

async function fetchAttempted(db: Queryable, userId: string | null, puzzleId: string): Promise<boolean> {
  if (!userId) return false;
  const rows = await db.query<{ ok: boolean }>(
    'SELECT TRUE AS ok FROM puzzle_attempts WHERE user_id = $1 AND puzzle_id = $2 LIMIT 1',
    [userId, puzzleId],
  );
  return rows.rows.length > 0;
}

async function saveProgress(db: Queryable, userId: string, puzzleId: string, theme: string | null): Promise<void> {
  await db.query(
    `INSERT INTO puzzle_progress (user_id, current_puzzle_id, current_theme, served_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (user_id) DO UPDATE
       SET current_puzzle_id = EXCLUDED.current_puzzle_id,
           current_theme = EXCLUDED.current_theme,
           served_at = now()`,
    [userId, puzzleId, theme],
  );
}

async function countRemaining(db: Queryable, userId: string | null, theme: string | null): Promise<number> {
  const rows = await db.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM puzzles p
      WHERE ($1::text IS NULL OR p.theme = $1)
        AND ($2::uuid IS NULL OR NOT EXISTS (
          SELECT 1 FROM puzzle_attempts a WHERE a.puzzle_id = p.id AND a.user_id = $2::uuid))`,
    [theme, userId],
  );
  return Number(rows.rows[0]?.n ?? 0);
}

export interface PickOptions {
  userId: string | null;
  /** Where this player's rating sits; the band is built around it. */
  rating: number;
  theme: string | null;
  /** The puzzle the client already has on screen, when it wants a different one. */
  exclude: string | null;
}

export async function pickNextPuzzle(db: Queryable, options: PickOptions): Promise<NextPuzzle> {
  const { userId, rating, theme, exclude } = options;

  // 1. Resume. The current puzzle comes back until it is attempted or the player
  //    asks explicitly for a different one by theme.
  if (userId && !exclude) {
    const progress = await db.query<{ current_puzzle_id: string | null }>(
      'SELECT current_puzzle_id FROM puzzle_progress WHERE user_id = $1', [userId],
    );
    const currentId = progress.rows[0]?.current_puzzle_id ?? null;
    if (currentId) {
      const rows = await db.query<QueuePuzzle>(
        `SELECT ${SELECT_COLUMNS} FROM puzzles p WHERE p.id = $1`, [currentId],
      );
      const held = rows.rows[0];
      if (held && (!theme || held.theme === theme) && !(await fetchAttempted(db, userId, held.id))) {
        await saveProgress(db, userId, held.id, theme);
        return {
          item: held, targetRating: rating, band: null, resumed: true,
          remaining: await countRemaining(db, userId, theme), exhausted: false,
        };
      }
    }
  }

  // 2. Fresh pick: nearest unattempted puzzle, widening the band until one exists.
  for (const band of BANDS) {
    const rows = await db.query<QueuePuzzle>(
      `SELECT ${SELECT_COLUMNS} FROM puzzles p
        WHERE ($1::int IS NULL OR abs(p.rating - $2) <= $1)
          AND ($3::text IS NULL OR p.theme = $3)
          AND ($4::text IS NULL OR p.id <> $4)
          AND ($5::uuid IS NULL OR NOT EXISTS (
            SELECT 1 FROM puzzle_attempts a WHERE a.puzzle_id = p.id AND a.user_id = $5::uuid))
        ORDER BY abs(p.rating - $2) ASC, p.rating ASC, p.id ASC
        LIMIT 1`,
      [band, rating, theme, exclude, userId],
    );
    const item = rows.rows[0];
    if (item) {
      if (userId) await saveProgress(db, userId, item.id, theme);
      return {
        item, targetRating: rating, band, resumed: false,
        remaining: await countRemaining(db, userId, theme), exhausted: false,
      };
    }
  }

  // 3. Everything in this filter has been attempted. Never repeat: say so, and
  //    let the player pick another theme or review the ones they missed.
  return {
    item: null, targetRating: rating, band: null, resumed: false,
    remaining: 0, exhausted: true,
  };
}
