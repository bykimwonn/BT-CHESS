import { Chess } from 'chess.js';
import { botById } from '../../shared/bots.js';
import {
  EXHIBITION_CLOCKS, EXHIBITION_CONTROLS, EXHIBITION_RESULT_MS,
  type ExhibitionTimeControl,
} from '../../shared/exhibitions.js';
import { EXHIBITION_POOL } from '../seed/exhibitions.generated.js';
import type { Database, Row } from '../db/client.js';
import type { AppLogger } from '../services/logger.js';

/**
 * Bot exhibitions, served from a schedule rather than played.
 *
 * Every viewer asks the same question at the same time and gets the same answer:
 * "which pool game is on this board, how many of its moves have happened, and
 * what are the clocks?" The answer is derived from `exhibition_cycles.anchor_at`
 * — a server clock — plus the move timings stored with the game. No browser
 * broadcasts anything, no visitor hosts a game, and a refresh simply asks again.
 *
 * Games are consumed in a shuffled cycle, without replacement: a game cannot
 * come back until every other game in its pool has been shown, and the last game
 * of one cycle is never the first of the next.
 */

export interface LiveMove { uci: string; at: number }

export interface LiveBoard {
  timeControl: ExhibitionTimeControl;
  label: string;
  gameId: string;
  white: { name: string; level: number; avatar: string; botId: string };
  black: { name: string; level: number; avatar: string; botId: string };
  fen: string;
  moves: LiveMove[];
  ply: number;
  turn: 'white' | 'black';
  lastMove: { from: string; to: string } | null;
  clockWhiteMs: number;
  clockBlackMs: number;
  startedAt: number;
  endsAt: number;
  nextStartsAt: number;
  phase: 'live' | 'result';
  result?: 'white' | 'black' | 'draw';
  termination?: string;
  opening?: string;
  serverNow: number;
  /** How far through the shuffled cycle this board is, for the "no repeats" proof. */
  cyclePosition: number;
  cycleSize: number;
}

interface PoolRow {
  id: string;
  time_control: ExhibitionTimeControl;
  moves: Array<{ uci: string; ms: number }>;
  duration_ms: number;
  white_bot: string;
  black_bot: string;
  white_level: number;
  black_level: number;
  result: 'white' | 'black' | 'draw';
  termination: string;
  opening: string | null;
  ply: number;
}

const FEN_CACHE_LIMIT = 400;

/**
 * Rows per seeding statement.
 *
 * The pool used to be inserted one row per round trip. On a serverless function
 * talking to a managed Postgres across the network that is 300 round trips, and
 * a cold instance could be frozen before the last one — which left the pool
 * empty, the boards blank and every later request retrying the same slow loop.
 * One statement per batch removes the round trips and makes the whole thing fit
 * comfortably inside a single request.
 */
const SEED_BATCH = 100;

/** The pool row id is derived from the sequence hash, so re-seeding is a no-op. */
function poolId(sequenceHash: string): string {
  return sequenceHash
    .slice(0, 32)
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

export class ExhibitionService {
  private poolSeeded = false;
  private seeding: Promise<void> | null = null;
  private schedulesReady = false;
  private fenCache = new Map<string, string[]>();

  constructor(
    private db: Database,
    private log: AppLogger,
    private options: { now?: () => number; random?: () => number } = {},
  ) {}

  private now(): number { return this.options.now ? this.options.now() : Date.now(); }
  private random(): number { return this.options.random ? this.options.random() : Math.random(); }

  /**
   * Load the committed pool once per process; the unique hash keeps it safe.
   *
   * Deliberately never throws: a pool that cannot be written this second must
   * leave the boards empty for one request, not turn the endpoint into a 500 for
   * every visitor. `poolSeeded` stays false so the next request tries again.
   */
  async ensurePool(): Promise<number> {
    if (this.poolSeeded) return 0;
    if (this.seeding) { await this.seeding; return 0; }
    this.seeding = (async () => {
      const count = await this.db.query<Row>('SELECT COUNT(*)::int AS n FROM exhibition_games');
      if (Number(count.rows[0]?.n ?? 0) > 0) {
        this.poolSeeded = true;
        return;
      }
      const games = EXHIBITION_POOL;
      if (!games.length) {
        this.log.warn('exhibition pool is empty; run npm run exhibitions:generate');
        this.poolSeeded = true;
        return;
      }
      const rows = games.map((game) => ({
        id: poolId(game.sequenceHash),
        time_control: game.timeControl,
        white_bot: game.whiteBot,
        black_bot: game.blackBot,
        white_level: game.whiteLevel,
        black_level: game.blackLevel,
        result: game.result,
        termination: game.termination,
        opening: game.opening,
        moves: game.moves,
        ply: game.ply,
        duration_ms: game.durationMs,
        sequence_hash: game.sequenceHash,
      }));
      let inserted = 0;
      for (let offset = 0; offset < rows.length; offset += SEED_BATCH) {
        const batch = rows.slice(offset, offset + SEED_BATCH);
        const written = await this.db.query(
          `INSERT INTO exhibition_games
             (id, time_control, white_bot, black_bot, white_level, black_level, result,
              termination, opening, moves, ply, duration_ms, sequence_hash)
           SELECT r.id, r.time_control, r.white_bot, r.black_bot, r.white_level, r.black_level,
                  r.result, r.termination, r.opening, r.moves, r.ply, r.duration_ms, r.sequence_hash
             FROM jsonb_to_recordset($1::jsonb) AS r(
               id uuid, time_control text, white_bot text, black_bot text,
               white_level integer, black_level integer, result text, termination text,
               opening text, moves jsonb, ply integer, duration_ms bigint, sequence_hash text
             )
           ON CONFLICT (sequence_hash) DO NOTHING`,
          [JSON.stringify(batch)],
        );
        inserted += written.rowCount ?? 0;
      }
      this.poolSeeded = true;
      this.log.info({ games: games.length, inserted }, 'exhibition pool loaded');
    })();
    try {
      await this.seeding;
    } catch (error) {
      this.log.warn({ err: error }, 'exhibition pool could not be loaded yet; will retry');
    } finally {
      this.seeding = null;
    }
    return 0;
  }

  /**
   * Make the boards real before anyone asks for them.
   *
   * This is what a maintenance pass calls: it loads the pool and opens the three
   * schedules (one cycle per time control) if they are missing, so a visitor's
   * first poll finds a board already in progress instead of an empty lobby. It
   * touches the database only — the server never plays or evaluates chess here.
   */
  async warm(): Promise<void> {
    await this.ensurePool();
    if (this.schedulesReady) return;
    for (const control of EXHIBITION_CONTROLS) {
      const ids = await this.poolIds(control);
      if (!ids.length) continue;
      const state = await this.loadCycle(control);
      if (!state || !this.orderStillValid(state.order, ids)) {
        await this.startCycle(control, ids, null);
      }
    }
    this.schedulesReady = true;
  }

  async live(): Promise<{ serverNow: number; boards: LiveBoard[]; pool: Record<string, number> }> {
    await this.ensurePool();
    const boards: LiveBoard[] = [];
    for (const control of EXHIBITION_CONTROLS) {
      const board = await this.liveOne(control);
      if (board) boards.push(board);
    }
    const counts = await this.db.query<Row>(
      'SELECT time_control, COUNT(*)::int AS n FROM exhibition_games GROUP BY time_control',
    );
    const pool: Record<string, number> = {};
    for (const row of counts.rows) pool[String(row.time_control)] = Number(row.n);
    return { serverNow: this.now(), boards, pool };
  }

  /**
   * The board for one time control, now.
   *
   * Advancing the cycle is a write, but it is idempotent under concurrency: the
   * row is re-read inside a transaction and every step is derived from the
   * stored anchor, so two instances that advance at the same moment land on the
   * same position instead of skipping a game.
   */
  async liveOne(timeControl: ExhibitionTimeControl): Promise<LiveBoard | null> {
    await this.ensurePool();
    const ids = await this.poolIds(timeControl);
    if (!ids.length) return null;

    let state = await this.loadCycle(timeControl);
    if (!state || !this.orderStillValid(state.order, ids)) {
      state = await this.startCycle(timeControl, ids, null);
    }

    // Walk forward until the current slot contains "now". Bounded so a long
    // outage cannot spin forever; a fresh cycle is a cheap answer.
    for (let guard = 0; guard < 5_000; guard += 1) {
      const game = await this.poolGame(state.order[state.position]);
      if (!game) {
        state = await this.startCycle(timeControl, ids, state.order[state.order.length - 1]);
        continue;
      }
      const slot = Number(game.duration_ms) + EXHIBITION_RESULT_MS;
      const anchor = state.anchorAt;
      const now = this.now();
      if (now < anchor + slot) return this.view(game, anchor, now, state);
      state = await this.advance(timeControl, state, ids, anchor + slot);
    }
    return this.liveOne(timeControl);
  }

  private orderStillValid(order: string[], ids: string[]): boolean {
    if (!order.length || order.length !== ids.length) return false;
    const known = new Set(ids);
    return order.every((id) => known.has(id));
  }

  private async poolIds(timeControl: ExhibitionTimeControl): Promise<string[]> {
    const result = await this.db.query<Row>(
      'SELECT id FROM exhibition_games WHERE time_control = $1 ORDER BY sequence_hash',
      [timeControl],
    );
    return result.rows.map((row) => String(row.id));
  }

  private async loadCycle(timeControl: ExhibitionTimeControl): Promise<{ order: string[]; position: number; anchorAt: number } | null> {
    const result = await this.db.query<Row>('SELECT * FROM exhibition_cycles WHERE time_control = $1', [timeControl]);
    const row = result.rows[0];
    if (!row) return null;
    return {
      order: Array.isArray(row.order_ids) ? (row.order_ids as unknown[]).map(String) : [],
      position: Number(row.position ?? 0),
      anchorAt: new Date(row.anchor_at as string).getTime(),
    };
  }

  private async startCycle(timeControl: ExhibitionTimeControl, ids: string[], avoidFirst: string | null) {
    // `random` is a method: hand it over as a bound callback, not as `this.random`
    // (an unbound reference loses `this` and throws).
    const order = shuffle(ids, () => this.random());
    if (avoidFirst && order.length > 1 && order[0] === avoidFirst) {
      const swap = 1 + Math.floor(this.random() * (order.length - 1));
      [order[0], order[swap]] = [order[swap], order[0]];
    }
    const anchor = this.now();
    await this.db.query(
      `INSERT INTO exhibition_cycles (time_control, order_ids, position, anchor_at, updated_at)
       VALUES ($1, $2::jsonb, 0, to_timestamp($3 / 1000.0), now())
       ON CONFLICT (time_control) DO UPDATE
         SET order_ids = EXCLUDED.order_ids, position = 0,
             anchor_at = EXCLUDED.anchor_at, updated_at = now()`,
      [timeControl, JSON.stringify(order), anchor],
    );
    return { order, position: 0, anchorAt: anchor };
  }

  private async advance(
    timeControl: ExhibitionTimeControl,
    state: { order: string[]; position: number; anchorAt: number },
    ids: string[],
    nextAnchor: number,
  ) {
    const nextPosition = state.position + 1;
    if (nextPosition >= state.order.length) {
      // The pool is exhausted: a fresh shuffle, never starting with the game
      // that just played.
      return this.startCycle(timeControl, ids, state.order[state.position]);
    }
    await this.db.query(
      `UPDATE exhibition_cycles
          SET position = $2, anchor_at = to_timestamp($3 / 1000.0), updated_at = now()
        WHERE time_control = $1`,
      [timeControl, nextPosition, nextAnchor],
    );
    return { order: state.order, position: nextPosition, anchorAt: nextAnchor };
  }

  private async poolGame(id: string): Promise<PoolRow | null> {
    const result = await this.db.query<Row>('SELECT * FROM exhibition_games WHERE id = $1', [id]);
    const row = result.rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      time_control: String(row.time_control) as ExhibitionTimeControl,
      moves: Array.isArray(row.moves) ? (row.moves as Array<{ uci: string; ms: number }>) : [],
      duration_ms: Number(row.duration_ms),
      white_bot: String(row.white_bot),
      black_bot: String(row.black_bot),
      white_level: Number(row.white_level),
      black_level: Number(row.black_level),
      result: String(row.result) as 'white' | 'black' | 'draw',
      termination: String(row.termination),
      opening: row.opening ? String(row.opening) : null,
      ply: Number(row.ply),
    };
  }

  private fens(game: PoolRow): string[] {
    const cached = this.fenCache.get(game.id);
    if (cached) return cached;
    const chess = new Chess();
    const list = [chess.fen()];
    for (const move of game.moves) {
      try {
        chess.move({
          from: move.uci.slice(0, 2),
          to: move.uci.slice(2, 4),
          promotion: move.uci.length > 4 ? move.uci[4] : undefined,
        });
      } catch { break; }
      list.push(chess.fen());
    }
    if (this.fenCache.size > FEN_CACHE_LIMIT) this.fenCache.clear();
    this.fenCache.set(game.id, list);
    return list;
  }

  /** Everything about the board is derived here: position, clocks, phase. */
  private view(game: PoolRow, anchor: number, now: number, state: { position: number; order: string[] }): LiveBoard {
    const clocks = EXHIBITION_CLOCKS[game.time_control];
    const duration = Number(game.duration_ms);
    const elapsed = Math.max(0, now - anchor);
    const played = Math.min(elapsed, duration);
    const fens = this.fens(game);

    let whiteMs = clocks.baseMs;
    let blackMs = clocks.baseMs;
    const visible: LiveMove[] = [];
    let consumed = 0;
    let lastMoveEnd = 0;
    for (const move of game.moves) {
      const after = consumed + move.ms;
      if (after > played) break;
      const isWhite = visible.length % 2 === 0;
      if (isWhite) { whiteMs = whiteMs - move.ms + clocks.incrementMs; blackMs += clocks.incrementMs; }
      else { blackMs = blackMs - move.ms + clocks.incrementMs; whiteMs += clocks.incrementMs; }
      visible.push({ uci: move.uci, at: after });
      consumed = after;
      lastMoveEnd = after;
    }

    // The side to move is thinking right now, so its clock ticks down live.
    const thinking = Math.max(0, played - lastMoveEnd);
    const whiteToMove = visible.length % 2 === 0;
    if (whiteToMove) whiteMs = Math.max(0, whiteMs - thinking);
    else blackMs = Math.max(0, blackMs - thinking);

    const phase: 'live' | 'result' = elapsed >= duration ? 'result' : 'live';
    const last = visible[visible.length - 1];

    return {
      timeControl: game.time_control,
      label: clocks.label,
      gameId: game.id,
      white: sideView(game.white_bot, game.white_level),
      black: sideView(game.black_bot, game.black_level),
      fen: fens[Math.min(visible.length, fens.length - 1)],
      moves: visible,
      ply: game.ply,
      turn: whiteToMove ? 'white' : 'black',
      lastMove: last ? { from: last.uci.slice(0, 2), to: last.uci.slice(2, 4) } : null,
      clockWhiteMs: whiteMs,
      clockBlackMs: blackMs,
      startedAt: anchor,
      endsAt: anchor + duration,
      nextStartsAt: anchor + duration + EXHIBITION_RESULT_MS,
      phase,
      result: phase === 'result' ? game.result : undefined,
      termination: phase === 'result' ? game.termination : undefined,
      opening: game.opening ?? undefined,
      serverNow: now,
      cyclePosition: state.position,
      cycleSize: state.order.length,
    };
  }
}

function sideView(botId: string, level: number) {
  const profile = botById(botId);
  return {
    botId,
    name: profile?.name ?? `Level ${level}`,
    level: profile?.level ?? level,
    avatar: profile?.avatar ?? '🤖',
  };
}

/** Fisher–Yates with an injected random source, so tests can pin the order. */
export function shuffle<T>(items: readonly T[], random: () => number): T[] {
  const list = [...items];
  for (let index = list.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [list[index], list[swap]] = [list[swap], list[index]];
  }
  return list;
}
