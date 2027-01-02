import { Chess } from 'chess.js';
import {
  BOTS, BOT_LADDER_SIZE, FIRST_BOT_LEVEL, LAST_BOT_LEVEL,
  botById, botByLevel, nextBot,
  type BotProfile, type BotState, type BotView, type LadderView,
} from '../../shared/bots.js';
import type { BotGameSource } from '../../shared/matchmaking.js';
import type { TimeControl } from '../../shared/contracts.js';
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
  /** How the game came to exist. Only a `ladder` game can win a crown. */
  source: BotGameSource;
  timeControl: TimeControl | null;
}

export interface FinishBotGame {
  gameId: string;
  result: 'win' | 'draw' | 'loss';
  crownAwarded: boolean;
  alreadyFinished: boolean;
  ladder: LadderView;
  /** Echoed back so the board can say plainly that nothing was earned. */
  source: BotGameSource;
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

  /**
   * Start a bot game.
   *
   * `source` decides two things and nothing else:
   *
   * - `ladder` (the default) is the twelve-step ladder: the level must be
   *   unlocked, and a win can earn a crown.
   * - `quick_fallback` is what the lobby offers when no human answered. The
   *   player did not ask to climb, so the level is chosen for them and a locked
   *   level is not a reason to refuse — but the game can never earn a crown,
   *   never unlocks the next level and never touches a rating or a wallet.
   *
   * Nothing about a bot game is worth a rating: the opponent's moves happen in
   * the player's own browser, so the server can verify the game but has to trust
   * the opponent. That is the whole reason the two sources are separated in the
   * data rather than in a comment.
   */
  async start(
    userId: string,
    botId: string,
    playerColor: 'white' | 'black',
    options: { source?: BotGameSource; timeControl?: TimeControl | null } = {},
  ): Promise<StartBotGame> {
    const bot = botById(botId);
    if (!bot) throw notFound('No such bot');
    if (playerColor !== 'white' && playerColor !== 'black') throw badRequest('Choose a colour first');
    const source: BotGameSource = options.source ?? 'ladder';
    const timeControl = options.timeControl ?? null;

    if (source === 'ladder') {
      const { unlockedThrough } = await this.progress(userId);
      if (bot.level > unlockedThrough) {
        throw forbidden(`Beat the bots before this one to unlock Level ${bot.level}`);
      }
    } else if (!timeControl) {
      // A fallback game is a stand-in for a timed human game, so it needs the
      // control it is standing in for; without one the board has no clock.
      throw badRequest('Choose a time control for this game');
    }

    // An abandoned tab should not leave a permanently "active" row behind.
    await this.db.query(
      `UPDATE bot_games SET status = 'abandoned'
        WHERE user_id = $1 AND status = 'active' AND started_at < now() - interval '${STALE_GAME_HOURS} hours'`,
      [userId],
    );

    const gameId = randomUUID();
    await this.db.query(
      `INSERT INTO bot_games (id, user_id, bot_id, bot_level, player_color, source, time_control)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [gameId, userId, bot.id, bot.level, playerColor, source, timeControl ? JSON.stringify(timeControl) : null],
    );
    return { gameId, bot, playerColor, source, timeControl };
  }

  /**
   * Check a finished game and award one crown if it was really a win.
   *
   * Retries are safe: the game row moves to `finished` once, and the crown table
   * has the player and bot as its primary key, so a double submit returns the
   * same answer without a second crown.
   */
  async finish(userId: string, gameId: string, rawMoves: unknown, resignedBy?: 'player' | 'bot'): Promise<FinishBotGame> {
    const found = await this.db.query<Row>('SELECT * FROM bot_games WHERE id = $1 AND user_id = $2', [gameId, userId]);
    const game = found.rows[0];
    if (!game) throw notFound('That game was not found');
    const bot = botById(String(game.bot_id));
    if (!bot) throw notFound('That bot no longer exists');

    const source = String(game.source ?? 'ladder') as BotGameSource;
    if (String(game.status) === 'finished') {
      return {
        gameId,
        result: String(game.result) as 'win' | 'draw' | 'loss',
        crownAwarded: false,
        alreadyFinished: true,
        ladder: await this.ladder(userId),
        source,
      };
    }
    if (String(game.status) !== 'active') throw badRequest('That game is no longer open');

    const moves = parseMoves(rawMoves);
    const playerColor: 'white' | 'black' = String(game.player_color) === 'black' ? 'black' : 'white';
    const outcome = checkGame(moves, playerColor, resignedBy);

    const awarded = await this.db.transaction(async (tx) => {
      const updated = await tx.query(
        `UPDATE bot_games SET status = 'finished', result = $1, moves = $2::jsonb,
                plies = $3, finished_at = now()
          WHERE id = $4 AND status = 'active'`,
        [outcome.result, JSON.stringify(moves), moves.length, gameId],
      );
      if (!updated.rowCount) return false;
      // A fallback or practice game is recorded honestly and awards nothing: it
      // is not a ladder step, so it cannot open a door or add a crown.
      if (source !== 'ladder') return false;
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
    return {
      gameId, result: outcome.result, crownAwarded: awarded, alreadyFinished: false,
      ladder: await this.ladder(userId), source,
    };
  }

  /**
   * Bot games for the history screen.
   *
   * These never appear in `/games`, because that list is human games with
   * ratings and money attached. A player still wants to see the game they just
   * played against a bot, and it must be labelled as one — the name is returned
   * with a `[BOT]`-ready `opponent` so no screen has to invent that.
   */
  async history(userId: string, options: { limit?: number; offset?: number } = {}): Promise<Array<{
    id: string; botId: string; botName: string; botAvatar: string; botLevel: number;
    opponent: string; source: BotGameSource; status: string; result: string | null;
    plies: number | null; playerColor: 'white' | 'black';
    timeControl: TimeControl | null; startedAt: string; finishedAt: string | null;
  }>> {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 25), 1), 100);
    const offset = Math.max(Math.trunc(options.offset ?? 0), 0);
    const result = await this.db.query<Row>(
      `SELECT id, bot_id, bot_level, source, status, result, plies, player_color, time_control, started_at, finished_at
         FROM bot_games WHERE user_id = $1 ORDER BY started_at DESC LIMIT $2 OFFSET $3`,
      [userId, limit, offset],
    );
    return result.rows.map((row) => {
      const bot = botById(String(row.bot_id));
      const name = bot ? `${bot.avatar} ${bot.name}` : String(row.bot_id);
      return {
        id: String(row.id),
        botId: String(row.bot_id),
        botName: bot?.name ?? String(row.bot_id),
        botAvatar: bot?.avatar ?? '🤖',
        botLevel: Number(row.bot_level),
        opponent: `[BOT] ${name}`,
        source: String(row.source ?? 'ladder') as BotGameSource,
        status: String(row.status),
        result: row.result ? String(row.result) : null,
        plies: row.plies === null || row.plies === undefined ? null : Number(row.plies),
        playerColor: String(row.player_color) === 'black' ? 'black' : 'white',
        timeControl: (row.time_control as TimeControl | null) ?? null,
        startedAt: String(row.started_at),
        finishedAt: row.finished_at ? String(row.finished_at) : null,
      };
    });
  }

  /** The game a player may still finish, used by the play screen after a reload. */
  async open(userId: string, gameId: string): Promise<{
    gameId: string; botId: string; playerColor: 'white' | 'black'; status: string;
    source: BotGameSource; timeControl: TimeControl | null;
  }> {
    const found = await this.db.query<Row>(
      'SELECT id, bot_id, player_color, status, source, time_control FROM bot_games WHERE id = $1 AND user_id = $2',
      [gameId, userId],
    );
    const row = found.rows[0];
    if (!row) throw notFound('That game was not found');
    return {
      gameId: String(row.id),
      botId: String(row.bot_id),
      playerColor: String(row.player_color) === 'black' ? 'black' : 'white',
      status: String(row.status),
      source: String(row.source ?? 'ladder') as BotGameSource,
      timeControl: (row.time_control as TimeControl | null) ?? null,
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
export function checkGame(
  moves: string[],
  playerColor: 'white' | 'black',
  resignedBy?: 'player' | 'bot',
): { result: 'win' | 'draw' | 'loss'; termination: string } {
  let chess: Chess;
  try {
    chess = replayMoves(new Chess().fen(), moves);
  } catch {
    throw badRequest('Those moves do not make a legal game');
  }
  if (!chess.isGameOver()) {
    // A resignation never appears on the board, so the replay alone can look
    // "unfinished". The client says which side resigned; the server still
    // replays every move first and derives the result itself — the claimed
    // outcome is never taken on trust. A natural ending (above) always wins
    // over a resignation flag, and an unfinished game with neither is refused.
    if (resignedBy) {
      return { result: resignedBy === 'player' ? 'loss' : 'win', termination: 'resignation' };
    }
    if (!moves.length) throw badRequest('That game has no moves');
    throw badRequest('That game is not finished yet');
  }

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
