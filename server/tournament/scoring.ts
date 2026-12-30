/**
 * Tournament points, written once and applied idempotently.
 *
 * The write hangs off the pairing row: it flips `result` from NULL to the actual
 * result, and only the request that flips it awards points. A retried finish, a
 * duplicate socket event or the settlement sweep therefore cannot score a game
 * twice — a pre-existing hazard in the old code, fixed here rather than carried
 * into money tournaments.
 */
import type { Queryable, Row } from '../db/client.js';

export interface ScoredGame {
  gameId: string;
  tournamentId: string;
  whiteId: string;
  blackId: string;
  result: 'white' | 'black' | 'draw' | 'void';
}

export interface PointsAward {
  whitePoints: number;
  blackPoints: number;
  whiteStreak: number;
  blackStreak: number;
  bonus: boolean;
}

/**
 * Win 2, draw 1, loss 0 in both formats. Arena adds one bonus point for every
 * consecutive win after the first; Swiss does not, because its rounds are fixed.
 */
export function pointsFor(
  format: 'arena' | 'swiss',
  result: 'white' | 'black' | 'draw' | 'void',
  streaks: { white: number; black: number },
): PointsAward {
  if (result === 'void') {
    return { whitePoints: 0, blackPoints: 0, whiteStreak: streaks.white, blackStreak: streaks.black, bonus: false };
  }
  const base = (won: boolean, drew: boolean): number => (won ? 2 : drew ? 1 : 0);
  const whiteWon = result === 'white';
  const blackWon = result === 'black';
  const drew = result === 'draw';
  let whitePoints = base(whiteWon, drew);
  let blackPoints = base(blackWon, drew);
  let whiteStreak = whiteWon ? streaks.white + 1 : 0;
  let blackStreak = blackWon ? streaks.black + 1 : 0;
  let bonus = false;
  if (format === 'arena') {
    // The second consecutive win already earns the bonus, and it grows by one
    // for each further win.
    if (whiteWon && streaks.white >= 1) {
      whitePoints += Math.min(streaks.white, 3);
      bonus = true;
    }
    if (blackWon && streaks.black >= 1) {
      blackPoints += Math.min(streaks.black, 3);
      bonus = true;
    }
  }
  return { whitePoints, blackPoints, whiteStreak, blackStreak, bonus };
}

/**
 * Apply a finished game to the tournament tables. Returns null when the game had
 * already been scored (or was not a tournament game at all).
 */
export async function applyGameResult(tx: Queryable, game: ScoredGame): Promise<PointsAward | null> {
  const tournament = await tx.query<Row>('SELECT format FROM tournaments WHERE id = $1', [game.tournamentId]);
  if (!tournament.rows.length) return null;
  const format = (String(tournament.rows[0].format) === 'arena' ? 'arena' : 'swiss') as 'arena' | 'swiss';

  const claimed = await tx.query<Row>(
    `UPDATE tournament_pairings SET result = $2
      WHERE game_id = $1 AND result IS NULL
      RETURNING id`,
    [game.gameId, game.result],
  );
  if (!claimed.rows.length) return null;

  const entries = await tx.query<Row>(
    `SELECT user_id, streak FROM tournament_entries WHERE tournament_id = $1 AND user_id IN ($2,$3)`,
    [game.tournamentId, game.whiteId, game.blackId],
  );
  const streakOf = (userId: string): number =>
    Number(entries.rows.find((row) => String(row.user_id) === userId)?.streak ?? 0);
  const award = pointsFor(format, game.result, { white: streakOf(game.whiteId), black: streakOf(game.blackId) });

  for (const [userId, points, streak] of [
    [game.whiteId, award.whitePoints, award.whiteStreak],
    [game.blackId, award.blackPoints, award.blackStreak],
  ] as const) {
    await tx.query(
      `UPDATE tournament_entries SET points = points + $3, streak = $4
        WHERE tournament_id = $1 AND user_id = $2`,
      [game.tournamentId, userId, points, streak],
    );
  }
  return award;
}

/** Record a bye: points from the tournament's own configuration, never a charge. */
export async function awardBye(
  tx: Queryable,
  input: { tournamentId: string; userId: string; roundNo: number; points: number },
): Promise<boolean> {
  const inserted = await tx.query<Row>(
    `INSERT INTO tournament_byes (id, tournament_id, round_no, user_id, points)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (tournament_id, round_no) DO NOTHING
     RETURNING id`,
    [crypto.randomUUID(), input.tournamentId, input.roundNo, input.userId, input.points],
  );
  if (!inserted.rows.length) return false;
  await tx.query(
    `UPDATE tournament_entries
        SET points = points + $3, byes = byes + 1, streak = 0
      WHERE tournament_id = $1 AND user_id = $2`,
    [input.tournamentId, input.userId, input.points],
  );
  return true;
}
