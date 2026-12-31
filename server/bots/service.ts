import { Chess } from 'chess.js';
import {
  BOTS, BOT_LADDER_SIZE, FIRST_BOT_LEVEL, LAST_BOT_LEVEL,
  botById, botByLevel, nextBot,
  type BotProfile, type BotState, type BotView, type LadderView,
} from '../../shared/bots.js';
import type { Database, Row } from '../db/client.js';
import { badRequest, forbidden, notFound } from '../services/errors.js';
import type { AppLogger } from '../services/logger.js';
import { replayMoves } from '../games/rules.js';
import { randomUUID } from 'node:crypto';

/**
 * The bot ladder.
 *
 * Everything a crown depends on happens here, and everything it must never
 * touch is deliberately absent: no ratings, no ledger, no tournament entry, no
 * prizes. A bot's moves are produced in the player's browser, so the server can
 * verify the *game* (legal moves, a real terminal position, the right player, a
 * game it started itself) but never the *opponent*. That asymmetry is why the
 * ladder is a trophy cabinet and nothing more.
 */

export type { BotState, BotView, LadderView };

export interface StartBotGame {
  gameId: string;
  bot: BotProfile;
  playerColor: 'white' | 'black';
}

export interface FinishBotGame {
  gameId: string;
  result: 'win' | 'draw' | 'loss';
  crownAwarded: boolean;
  alreadyFinished: boolean;
  ladder: LadderView;
}

/** A game older than this without a finish request is treated as abandoned. */
const STALE_GAME_HOURS = 12;
const MAX_PLIES = 600;

export class BotService {
  constructor(private db: Database, private log: AppLogger) {}

  /** Max consecutive crowned level, therefore the next level to unlock. */
  private async progress(userId: string): Promise<{ crowned: Map<number, string>; unlockedThrough: number }> {
    const result = await this.db.query<Row>(
      'SELECT bot_id, bot_level FROM bot_crowns WHERE user_id = $1 ORDER BY bot_level',
      [userId],
    );
    const crowned = new Map<number, string>();
    let highest = 0;
    for (const row of result.rows) {
      crowned.set(Number(row.bot_level), String(row.bot_id));
      highest = Math.max(highest, Number(row.bot_level));
    }
    // Level 1 is always open; each win opens exactly one more door.
    const unlockedThrough = Math.min(LAST_BOT_LEVEL, Math.max(FIRST_BOT_LEVEL, highest + 1));
    return { crowned, unlockedThrough };
  }

  async ladder(userId: string | null): Promise<LadderView> {
    const progress = userId ? await this.progress(userId) : { crowned: new Map<number, string>(), unlockedThrough: FIRST_BOT_LEVEL };
    const bots: BotView[] = BOTS.map((profile) => {
      const { request, ...rest } = profile;
      const state: BotState = progress.crowned.has(profile.level)
        ? 'crowned'
        : profile.level <= progress.unlockedThrough ? 'unlocked' : 'locked';
      return {
        ...rest,
        state,
        think: `${request.depth} ${request.depth === 1 ? 'move' : 'moves'} ahead`,
      };
    });
    const next = botByLevel(progress.unlockedThrough);
    return {
      bots,
      defeated: progress.crowned.size,
      total: BOT_LADDER_SIZE,
      unlockedThrough: progress.unlockedThrough,
      nextLevel: next ? next.level : null,
      nextBotId: next ? next.id : null,
    };
  }

  async start(userId: string, botId: string, playerColor: 'white' | 'black'): Promise<StartBotGame> {
    const bot = botById(botId);
    if (!bot) throw notFound('No such bot');
    if (playerColor !== 'white' && playerColor !== 'black') throw badRequest('Choose a colour first');

    const { unlockedThrough } = await this.progress(userId);
    if (bot.level > unlockedThrough) {
      throw forbidden(`Beat the bots before this one to unlock Level ${bot.level}`);
    }

    // An abandoned tab should not leave a permanently "active" row behind.
    await this.db.query(
      `UPDATE bot_games SET status = 'abandoned'
        WHERE user_id = $1 AND status = 'active' AND started_at < now() - interval '${STALE_GAME_HOURS} hours'`,
      [userId],
    );

    const gameId = randomUUID();
    await this.db.query(
      `INSERT INTO bot_games (id, user_id, bot_id, bot_level, player_color)
       VALUES ($1, $2, $3, $4, $5)`,
      [gameId, userId, bot.id, bot.level, playerColor],
    );
    return { gameId, bot, playerColor };
  }

  /**
   * Check a finished game and award one crown if it was really a win.
   *
   * Retries are safe: the game row moves to `finished` once, and the crown table
   * has the player and bot as its primary key, so a double submit returns the
   * same answer without a second crown.
   */
  async finish(userId: string, gameId: string, rawMoves: unknown): Promise<FinishBotGame> {
    const found = await this.db.query<Row>('SELECT * FROM bot_games WHERE id = $1 AND user_id = $2', [gameId, userId]);
    const game = found.rows[0];
    if (!game) throw notFound('That game was not found');
    const bot = botById(String(game.bot_id));
    if (!bot) throw notFound('That bot no longer exists');

    if (String(game.status) === 'finished') {
      return {
        gameId,
        result: String(game.result) as 'win' | 'draw' | 'loss',
        crownAwarded: false,
        alreadyFinished: true,
        ladder: await this.ladder(userId),
      };
    }
    if (String(game.status) !== 'active') throw badRequest('That game is no longer open');

    const moves = parseMoves(rawMoves);
    const playerColor: 'white' | 'black' = String(game.player_color) === 'black' ? 'black' : 'white';
    const outcome = checkGame(moves, playerColor);

    const awarded = await this.db.transaction(async (tx) => {
      const updated = await tx.query(
        `UPDATE bot_games SET status = 'finished', result = $1, moves = $2::jsonb,
                plies = $3, finished_at = now()
          WHERE id = $4 AND status = 'active'`,
        [outcome.result, JSON.stringify(moves), moves.length, gameId],
      );
      if (!updated.rowCount) return false;
      if (outcome.result !== 'win') return false;
      const crown = await tx.query(
        `INSERT INTO bot_crowns (user_id, bot_id, bot_level, game_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, bot_id) DO NOTHING`,
        [userId, bot.id, bot.level, gameId],
      );
      return Boolean(crown.rowCount);
    });

    if (awarded) this.log.info({ userId, botId: bot.id, level: bot.level }, 'bot crown awarded');
    return { gameId, result: outcome.result, crownAwarded: awarded, alreadyFinished: false, ladder: await this.ladder(userId) };
  }

  /** The game a player may still finish, used by the play screen after a reload. */
  async open(userId: string, gameId: string): Promise<{ gameId: string; botId: string; playerColor: 'white' | 'black'; status: string }> {
    const found = await this.db.query<Row>(
      'SELECT id, bot_id, player_color, status FROM bot_games WHERE id = $1 AND user_id = $2',
      [gameId, userId],
    );
    const row = found.rows[0];
    if (!row) throw notFound('That game was not found');
    return {
      gameId: String(row.id),
      botId: String(row.bot_id),
      playerColor: String(row.player_color) === 'black' ? 'black' : 'white',
      status: String(row.status),
    };
  }
}

function parseMoves(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw badRequest('Send the moves of the finished game');
  if (raw.length > MAX_PLIES) throw badRequest('That game is too long to check');
  const moves = raw.map((entry) => String(entry ?? '').trim().toLowerCase());
  for (const move of moves) {
    if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(move)) throw badRequest('That move list contains a move that is not a move');
  }
  return moves;
}

/**
 * Replay the game and decide it.
 *
 * Illegal moves, an unfinished position, or a list that could not have produced
 * the claimed result are all refusals: a crown is only ever awarded for a game
 * that really ended.
 */
export function checkGame(moves: string[], playerColor: 'white' | 'black'): { result: 'win' | 'draw' | 'loss'; termination: string } {
  if (!moves.length) throw badRequest('That game has no moves');
  let chess: Chess;
  try {
    chess = replayMoves(new Chess().fen(), moves);
  } catch {
    throw badRequest('Those moves do not make a legal game');
  }
  if (!chess.isGameOver()) throw badRequest('That game is not finished yet');

  if (chess.isCheckmate()) {
    const winner: 'white' | 'black' = chess.turn() === 'w' ? 'black' : 'white';
    return { result: winner === playerColor ? 'win' : 'loss', termination: 'checkmate' };
  }
  const termination = chess.isStalemate()
    ? 'stalemate'
    : chess.isInsufficientMaterial()
      ? 'insufficient-material'
      : chess.isThreefoldRepetition() ? 'threefold-repetition' : 'fifty-move';
  return { result: 'draw', termination };
}

/** Next challenge copy for the ladder screen. */
export function nextChallengeText(ladder: LadderView): string {
  const next = ladder.nextLevel ? nextBot(ladder.nextLevel) : null;
  if (!next) return 'Every bot is crowned. Nothing left to beat — for now.';
  if (ladder.defeated === 0) return 'Start with Pip, Level 1.';
  return `Next: ${next.name}, Level ${next.level}.`;
}
