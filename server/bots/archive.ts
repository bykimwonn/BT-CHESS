import crypto from 'node:crypto';
import { Chess } from 'chess.js';
import { BOOK_MAX_PLY, BOOK_MIN_GAMES } from '../../shared/bots.js';
import type { Database, Row } from '../db/client.js';
import type { AppLogger } from '../services/logger.js';

/**
 * The anonymous opening book.
 *
 * Two rules shape everything here:
 *
 *   Only finished human games teach it. Bot games never reach this table (they
 *   live in `bot_games`), exhibitions live in their own table, abandoned and
 *   void games are excluded, and anything under review — or belonging to a
 *   player under a fair-play restriction — is skipped entirely.
 *
 *   The archived copy cannot identify anyone. It keeps the first sixteen plies,
 *   the result, and a salted hash of the game id so a retry cannot count the
 *   same game twice. No names, no ids, no PGN tags, no timestamps, no comments
 *   and no original row is touched.
 */

const SALT = 'unichess-opening-book-v1';
/** Too short to say anything about an opening. */
const MIN_PLIES = 6;

export interface ArchiveRun { scanned: number; archived: number; skipped: number; already: number }

export interface BookSuggestion { move: string | null; games: number; source: 'book' | 'none' }

export class ArchiveService {
  constructor(private db: Database, private log: AppLogger) {}

  /** md5 of the id plus a salt: collides for retries, resolves to nobody. */
  static sourceHash(gameId: string): string {
    return crypto.createHash('md5').update(`${gameId}${SALT}`).digest('hex');
  }

  /**
   * Process a batch of finished games the archive has not seen yet.
   *
   * The candidate query repeats every eligibility rule in SQL so a slow pass
   * cannot wander into a game that is still under review.
   */
  async ingestPending(limit = 25): Promise<ArchiveRun> {
    const candidates = await this.db.query<Row>(
      `SELECT g.id
         FROM games g
        WHERE g.status = 'finished'
          AND g.result IN ('white', 'black', 'draw')
          AND g.ended_at IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM game_archive a
             WHERE a.source_hash = md5(g.id::text || $1)
          )
          AND NOT EXISTS (
            SELECT 1 FROM match_reviews r
             WHERE r.game_id = g.id
               AND (
                 r.status IN ('open', 'reviewing')
                 OR (r.decision IS NOT NULL AND r.decision !~* '^(clean|no[ _-]?action|dismiss|closed|reject)')
               )
          )
          AND NOT EXISTS (
            SELECT 1 FROM player_fair_play_state s
             WHERE s.user_id IN (g.white_id, g.black_id) AND s.status = 'restricted'
          )
          AND NOT EXISTS (
            SELECT 1 FROM users u
             WHERE u.id IN (g.white_id, g.black_id) AND u.allow_game_archive = FALSE
          )
        ORDER BY g.ended_at ASC
        LIMIT $2`,
      [SALT, Math.min(Math.max(limit, 1), 200)],
    );

    const run: ArchiveRun = { scanned: candidates.rows.length, archived: 0, skipped: 0, already: 0 };
    for (const row of candidates.rows) {
      const outcome = await this.archiveGame(String(row.id));
      if (outcome === 'archived') run.archived += 1;
      else if (outcome === 'already') run.already += 1;
      else run.skipped += 1;
    }
    if (run.archived) this.log.info(run, 'opening book updated');
    return run;
  }

  async archiveGame(gameId: string): Promise<'archived' | 'skipped' | 'already'> {
    const hash = ArchiveService.sourceHash(gameId);
    const exists = await this.db.query<Row>('SELECT 1 FROM game_archive WHERE source_hash = $1', [hash]);
    if (exists.rows.length) return 'already';

    const gameRow = await this.db.query<Row>(
      `SELECT g.id, g.result, g.termination, g.rated, g.white_id, g.black_id
         FROM games g
        WHERE g.id = $1 AND g.status = 'finished' AND g.result IN ('white', 'black', 'draw')`,
      [gameId],
    );
    const game = gameRow.rows[0];
    if (!game) return 'skipped';

    // The same exclusions as the candidate query, re-asked for this one game.
    const blocked = await this.db.query<Row>(
      `SELECT 1 AS blocked
         FROM games g
        WHERE g.id = $1
          AND (
            EXISTS (
              SELECT 1 FROM match_reviews r
               WHERE r.game_id = g.id
                 AND (
                   r.status IN ('open', 'reviewing')
                   OR (r.decision IS NOT NULL AND r.decision !~* '^(clean|no[ _-]?action|dismiss|closed|reject)')
                 )
            )
            OR EXISTS (
              SELECT 1 FROM player_fair_play_state s
               WHERE s.user_id IN (g.white_id, g.black_id) AND s.status = 'restricted'
            )
            OR EXISTS (
              SELECT 1 FROM users u
               WHERE u.id IN (g.white_id, g.black_id) AND u.allow_game_archive = FALSE
            )
          )`,
      [gameId],
    );
    if (blocked.rows.length) return 'skipped';

    const moves = await this.db.query<Row>(
      'SELECT uci FROM moves WHERE game_id = $1 ORDER BY ply ASC LIMIT $2',
      [gameId, BOOK_MAX_PLY],
    );
    const uci = moves.rows.map((row) => String(row.uci)).filter((move) => /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(move));
    if (uci.length < MIN_PLIES) return 'skipped';

    const chess = new Chess();
    const positions: Array<{ key: string; move: string; side: 'white' | 'black'; ply: number }> = [];
    for (let index = 0; index < uci.length; index += 1) {
      const key = positionKey(chess.fen());
      const side: 'white' | 'black' = chess.turn() === 'w' ? 'white' : 'black';
      const move = uci[index];
      try {
        chess.move({
          from: move.slice(0, 2), to: move.slice(2, 4),
          promotion: move.length > 4 ? move[4] : undefined,
        });
      } catch {
        // A move that does not replay means the row is not trustworthy.
        return 'skipped';
      }
      positions.push({ key, move, side, ply: index + 1 });
    }

    const result = String(game.result) as 'white' | 'black' | 'draw';
    return this.db.transaction(async (tx) => {
      const inserted = await tx.query(
        `INSERT INTO game_archive (source_hash, plies, result, termination, rated)
         VALUES ($1, $2::jsonb, $3, $4, $5)
         ON CONFLICT (source_hash) DO NOTHING`,
        [hash, JSON.stringify(uci), result, game.termination ?? null, Boolean(game.rated)],
      );
      if (!inserted.rowCount) return 'already';

      for (const position of positions) {
        const win = result !== 'draw' && result === position.side ? 1 : 0;
        const loss = result !== 'draw' && result !== position.side ? 1 : 0;
        const draw = result === 'draw' ? 1 : 0;
        await tx.query(
          `INSERT INTO opening_book (position_key, move_uci, ply, games, wins, draws, losses)
           VALUES ($1, $2, $3, 1, $4, $5, $6)
           ON CONFLICT (position_key, move_uci) DO UPDATE
             SET games = opening_book.games + 1,
                 wins = opening_book.wins + EXCLUDED.wins,
                 draws = opening_book.draws + EXCLUDED.draws,
                 losses = opening_book.losses + EXCLUDED.losses,
                 updated_at = now()`,
          [position.key, position.move, position.ply, win, draw, loss],
        );
      }
      return 'archived' as const;
    });
  }

  /** Whether this player's finished games may be learned from. */
  async preference(userId: string): Promise<{ archiveGames: boolean }> {
    const result = await this.db.query<Row>('SELECT allow_game_archive FROM users WHERE id = $1', [userId]);
    // A missing row is answered as "no" rather than "yes": never learn from an
    // account we cannot see.
    return { archiveGames: result.rows[0] ? Boolean(result.rows[0].allow_game_archive) : false };
  }

  async setPreference(userId: string, allow: boolean): Promise<{ archiveGames: boolean }> {
    await this.db.query('UPDATE users SET allow_game_archive = $2 WHERE id = $1', [userId, allow]);
    return this.preference(userId);
  }

  /**
   * The book's answer for a position, or nothing.
   *
   * A move is only offered once `BOOK_MIN_GAMES` games support it. Stronger bots
   * follow the best score more closely; weaker ones lean on popularity and keep
   * more variety, which is also what stops every bot playing the same twelve
   * moves.
   */
  async bookMove(fen: string, level: number, random: () => number = Math.random): Promise<BookSuggestion> {
    let key: string;
    try { key = positionKey(new Chess(fen).fen()); } catch { return { move: null, games: 0, source: 'none' }; }
    const rows = await this.db.query<Row>(
      `SELECT move_uci, games, wins, draws, losses
         FROM opening_book
        WHERE position_key = $1 AND games >= $2
        ORDER BY games DESC
        LIMIT 12`,
      [key, BOOK_MIN_GAMES],
    );
    const options = rows.rows.map((row) => {
      const games = Number(row.games);
      const score = (Number(row.wins) + 0.5 * Number(row.draws)) / Math.max(1, games);
      return { move: String(row.move_uci), games, score };
    });
    if (!options.length) return { move: null, games: 0, source: 'none' };

    const followResults = 0.4 + 0.6 * Math.min(1, Math.max(0, (level - 1) / 19));
    const weights = options.map((option) => {
      const popularity = Math.log(1 + option.games);
      const quality = 0.25 + option.score;
      return Math.pow(popularity, 1 - followResults * 0.5) * Math.pow(quality, 1 + 4 * followResults);
    });
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    let roll = random() * total;
    let chosen = options[options.length - 1];
    for (let index = 0; index < options.length; index += 1) {
      roll -= weights[index];
      if (roll <= 0) { chosen = options[index]; break; }
    }
    return { move: chosen.move, games: chosen.games, source: 'book' };
  }
}

/** FEN without the halfmove/fullmove counters: the position, and nothing else. */
export function positionKey(fen: string): string {
  return fen.split(' ').slice(0, 4).join(' ');
}
