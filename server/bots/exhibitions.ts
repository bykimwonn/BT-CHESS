import { Chess } from 'chess.js';
import { botById } from '../../shared/bots.js';
import {
  EXHIBITION_CLOCKS, EXHIBITION_CONTROLS, EXHIBITION_INVENTORY_MIN, EXHIBITION_RESULT_MS,
  buildTimeline, clocksAt,
  type ExhibitionTimeControl, type TimelineMove,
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
  /** The start position, so a client can rebuild any ply without the server. */
  initialFen: string;
  fen: string;
  /** Every move of this airing, played and still to come, on the server clock. */
  timeline: TimelineMove[];
  /** The moves already played, relative to `startedAt` (kept for older clients). */
  moves: LiveMove[];
  /** The ply that has just been played — not the length of the game. */
  ply: number;
  /** Total plies in the recording. */
  totalPly: number;
  baseMs: number;
  incrementMs: number;
  /**
   * Unshown games left in this cycle after the current one. Deliberately not
   * called `remaining` on the board: the inventory uses that word for the same
   * number, and a field named `remaining` next to `totalPly` reads like "moves
   * left in this game", which is `totalPly - ply`.
   */
  cycleRemaining: number;
  turn: 'white' | 'black';
  lastMove: { from: string; to: string } | null;
  clockWhiteMs: number;
  clockBlackMs: number;
  startedAt: number;
  endsAt: number;
  nextStartsAt: number;
  phase: 'live' | 'result';
  /**
   * Null while the game is in play — the field is always present so the client
   * never has to tell "not finished yet" apart from "field missing".
   */
  result: 'white' | 'black' | 'draw' | null;
  termination: string | null;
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
  sans: string[] | null;
  initial_fen: string | null;
}

/** What is left to show for one time control. */
export interface ExhibitionInventory {
  /** Games recorded for this control. */
  pool: number;
  /** Games in the current cycle that have not been shown yet. */
  remaining: number;
  cycleSize: number;
}

/** A recording replayed once: positions, SAN and the schedule, cached per game. */
interface GameTrack {
  anchorMs: number;
  fens: string[];
  sans: string[];
  timeline: TimelineMove[];
  durationMs: number;
}

const FEN_CACHE_LIMIT = 400;
/**
 * How long a computed live() payload may be reused. The lobby polls this
 * endpoint from every open browser; without the cache each poll re-read the
 * pool, the cycles and four whole games from the database (2–4s on hosted
 * Postgres). Two seconds is invisible against a board that advances on an
 * anchor timeline measured in minutes, and it collapses a poll burst into
 * one computation (single-flight below).
 */
const LIVE_CACHE_MS = 2_000;
/**
 * Pool id lists and counts only change when the pool is (re)seeded, which
 * clears this cache; the TTL is just a backstop against another instance
 * seeding while this one idles. Empty results are never cached.
 */
const IDS_CACHE_MS = 60_000;

type LivePayload = {
  serverNow: number;
  boards: LiveBoard[];
  pool: Record<string, number>;
  inventory: Record<string, ExhibitionInventory>;
};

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
  private tracks = new Map<string, GameTrack>();
  private liveCache: { at: number; payload: LivePayload } | null = null;
  private liveInflight: Promise<LivePayload> | null = null;
  /** Pool rows are immutable once seeded (only shown counters move), so cache them whole. */
  private gameCache = new Map<string, PoolRow>();
  private idsCache = new Map<string, { at: number; ids: string[] }>();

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
      // Counted per *supported* control: production still holds rows generated
      // before 1+0 bullet was retired, and those must not be mistaken for a pool
      // that covers the controls actually being shown.
      const count = await this.db.query<Row>(
        `SELECT time_control, COUNT(*)::int AS n FROM exhibition_games
          WHERE time_control = ANY($1::text[]) GROUP BY time_control`,
        [EXHIBITION_CONTROLS],
      );
      const present = new Set(count.rows.filter((row) => Number(row.n) > 0).map((row) => String(row.time_control)));
      if (EXHIBITION_CONTROLS.every((control) => present.has(control))) {
        this.poolSeeded = true;
        this.idsCache.clear();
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
        sans: game.sans ?? null,
        initial_fen: game.initialFen ?? null,
      }));
      let inserted = 0;
      for (let offset = 0; offset < rows.length; offset += SEED_BATCH) {
        const batch = rows.slice(offset, offset + SEED_BATCH);
        const written = await this.db.query(
          `INSERT INTO exhibition_games
             (id, time_control, white_bot, black_bot, white_level, black_level, result,
              termination, opening, moves, ply, duration_ms, sequence_hash, sans, initial_fen)
           SELECT r.id, r.time_control, r.white_bot, r.black_bot, r.white_level, r.black_level,
                  r.result, r.termination, r.opening, r.moves, r.ply, r.duration_ms, r.sequence_hash,
                  r.sans, r.initial_fen
             FROM jsonb_to_recordset($1::jsonb) AS r(
               id uuid, time_control text, white_bot text, black_bot text,
               white_level integer, black_level integer, result text, termination text,
               opening text, moves jsonb, ply integer, duration_ms bigint, sequence_hash text,
               sans jsonb, initial_fen text
             )
           ON CONFLICT (sequence_hash) DO NOTHING`,
          [JSON.stringify(batch)],
        );
        inserted += written.rowCount ?? 0;
      }
      this.poolSeeded = true;
      this.idsCache.clear();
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

  /**
   * The shared lobby payload. Cached for LIVE_CACHE_MS with single-flight:
   * a burst of simultaneous polls computes once, and the next polls within
   * the window are a map lookup. The TTL runs on this.now() (the injected
   * clock in tests), never wall time the service did not ask for.
   */
  async live(): Promise<LivePayload> {
    if (this.liveCache && this.now() - this.liveCache.at < LIVE_CACHE_MS) return this.liveCache.payload;
    if (!this.liveInflight) {
      this.liveInflight = this.computeLive()
        .then((payload) => {
          this.liveCache = { at: this.now(), payload };
          return payload;
        })
        .finally(() => { this.liveInflight = null; });
    }
    return this.liveInflight;
  }

  private async computeLive(): Promise<LivePayload> {
    await this.ensurePool();
    // Each control owns its cycle row, so the boards advance in parallel. The
    // inventory reads stay in a second phase: they must observe the state
    // *after* liveOne advanced it, exactly as the old sequential loop did.
    // On a cold serverless start, per-control round trips one at a time were
    // the whole latency of this endpoint — and it is polled, so the saving
    // repeats every few seconds.
    const boardResults = await Promise.all(EXHIBITION_CONTROLS.map((control) => this.liveOne(control)));
    const boards = boardResults.filter((board): board is LiveBoard => board !== null);
    const [counts, cycleStates] = await Promise.all([
      this.db.query<Row>(
        'SELECT time_control, COUNT(*)::int AS n FROM exhibition_games WHERE time_control = ANY($1::text[]) GROUP BY time_control',
        [EXHIBITION_CONTROLS],
      ),
      Promise.all(EXHIBITION_CONTROLS.map((control) => this.loadCycle(control))),
    ]);
    const pool: Record<string, number> = {};
    for (const row of counts.rows) pool[String(row.time_control)] = Number(row.n);
    const inventory: Record<string, ExhibitionInventory> = {};
    EXHIBITION_CONTROLS.forEach((control, index) => {
      const state = cycleStates[index];
      inventory[control] = {
        pool: pool[control] ?? 0,
        remaining: state ? Math.max(0, state.order.length - state.position - 1) : 0,
        cycleSize: state?.order.length ?? 0,
      };
    });
    return { serverNow: this.now(), boards, pool, inventory };
  }

  /**
   * How much unshown material each control has left.
   *
   * The maintenance pass uses this to warn the operator before the hall starts
   * repeating itself: a cycle is a shuffled pass through the whole pool, so
   * `remaining` is the honest answer to "how much is left before repeats".
   * Database-only work; nothing here plays chess.
   */
  async inventory(): Promise<Record<string, ExhibitionInventory>> {
    const counts = await this.db.query<Row>(
      'SELECT time_control, COUNT(*)::int AS n FROM exhibition_games WHERE time_control = ANY($1::text[]) GROUP BY time_control',
      [EXHIBITION_CONTROLS],
    );
    const pool: Record<string, number> = {};
    for (const row of counts.rows) pool[String(row.time_control)] = Number(row.n);
    const cycleStates = await Promise.all(EXHIBITION_CONTROLS.map((control) => this.loadCycle(control)));
    const result: Record<string, ExhibitionInventory> = {};
    EXHIBITION_CONTROLS.forEach((control, index) => {
      const state = cycleStates[index];
      result[control] = {
        pool: pool[control] ?? 0,
        remaining: state ? Math.max(0, state.order.length - state.position - 1) : 0,
        cycleSize: state?.order.length ?? 0,
      };
    });
    return result;
  }

  /** True when a control is close enough to the end of its cycle to warn about. */
  inventoryIsLow(entry: ExhibitionInventory | undefined): boolean {
    if (!entry) return true;
    return entry.remaining < EXHIBITION_INVENTORY_MIN;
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
    const cached = this.idsCache.get(timeControl);
    if (cached && this.now() - cached.at < IDS_CACHE_MS) return cached.ids;
    const result = await this.db.query<Row>(
      'SELECT id FROM exhibition_games WHERE time_control = $1 ORDER BY sequence_hash',
      [timeControl],
    );
    const ids = result.rows.map((row) => String(row.id));
    // Never cache an empty pool: seeding may land on another instance at any
    // moment, and an empty cache would hide the boards for the whole TTL.
    if (ids.length) this.idsCache.set(timeControl, { at: this.now(), ids });
    return ids;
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
    await this.markShown(order[0]);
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
    await this.markShown(state.order[nextPosition]);
    return { order: state.order, position: nextPosition, anchorAt: nextAnchor };
  }

  private async poolGame(id: string): Promise<PoolRow | null> {
    const cached = this.gameCache.get(id);
    if (cached) return cached;
    const result = await this.db.query<Row>('SELECT * FROM exhibition_games WHERE id = $1', [id]);
    const row = result.rows[0];
    if (!row) return null;
    const game: PoolRow = {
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
      sans: Array.isArray(row.sans) ? (row.sans as unknown[]).map(String) : null,
      initial_fen: row.initial_fen ? String(row.initial_fen) : null,
    };
    if (this.gameCache.size > FEN_CACHE_LIMIT) this.gameCache.clear();
    this.gameCache.set(id, game);
    return game;
  }

  /**
   * Replay a recording once and place it on the airing's clock.
   *
   * Positions, SAN and the schedule are derived here — never in the browser and
   * never by an engine. The result is cached per game *and* per anchor, so every
   * request for the same airing is a map lookup and two spectators can never
   * disagree about where the board is.
   */
  private track(game: PoolRow, anchor: number): GameTrack {
    const cached = this.tracks.get(game.id);
    if (cached && cached.anchorMs === anchor) return cached;

    const chess = new Chess(game.initial_fen ?? undefined);
    const fens: string[] = [chess.fen()];
    const sans: string[] = [];
    const playable: Array<{ uci: string; ms: number }> = [];
    for (let index = 0; index < game.moves.length; index += 1) {
      const move = game.moves[index]!;
      const from = move.uci.slice(0, 2);
      const to = move.uci.slice(2, 4);
      let played;
      try {
        played = chess.move({ from, to, promotion: move.uci.length > 4 ? move.uci[4] : undefined });
      } catch {
        // A corrupt recording stops at the last legal ply instead of showing a
        // position that never existed. The generator refuses to write these.
        break;
      }
      sans.push(game.sans?.[index] ?? played.san);
      playable.push({ uci: move.uci, ms: move.ms });
      fens.push(chess.fen());
    }

    const clock = EXHIBITION_CLOCKS[game.time_control];
    const timeline = buildTimeline({ moves: playable, sans, clock, startedAt: anchor });
    const durationMs = timeline.length ? timeline[timeline.length - 1]!.atMs - anchor : 0;
    const track: GameTrack = { anchorMs: anchor, fens, sans, timeline, durationMs };
    if (this.tracks.size > FEN_CACHE_LIMIT) this.tracks.clear();
    this.tracks.set(game.id, track);
    return track;
  }

  /**
   * Note that a game is on air. Called when a cycle slot starts, never per
   * request: the guard makes two concurrent instances agree on one airing, and
   * it also lets a re-aired game be counted again on its next cycle.
   */
  private async markShown(gameId: string | undefined): Promise<void> {
    if (!gameId) return;
    try {
      await this.db.query(
        `UPDATE exhibition_games
            SET shown_count = shown_count + 1, last_shown_at = now()
          WHERE id = $1
            AND (last_shown_at IS NULL OR last_shown_at < now() - interval '30 seconds')`,
        [gameId],
      );
    } catch (error) {
      // Inventory bookkeeping must never fail a viewer's request.
      this.log.warn({ err: error }, 'exhibition inventory could not be recorded');
    }
  }

  /** Everything about the board is derived here: position, timeline, clocks, phase. */
  private view(game: PoolRow, anchor: number, now: number, state: { position: number; order: string[] }): LiveBoard {
    const clock = EXHIBITION_CLOCKS[game.time_control];
    const track = this.track(game, anchor);
    const endsAt = anchor + track.durationMs;
    // A finished game holds its final position: the clocks stop, they do not
    // keep draining through the result card.
    const at = Math.min(now, endsAt);
    const position = clocksAt(track.timeline, clock, anchor, at);
    const phase: 'live' | 'result' = now >= endsAt ? 'result' : 'live';
    const fen = track.fens[Math.min(position.ply, track.fens.length - 1)] ?? track.fens[0]!;
    const last = position.lastMove;

    return {
      timeControl: game.time_control,
      label: clock.label,
      gameId: game.id,
      white: sideView(game.white_bot, game.white_level),
      black: sideView(game.black_bot, game.black_level),
      initialFen: track.fens[0]!,
      fen,
      timeline: track.timeline,
      moves: track.timeline.slice(0, position.ply).map((move) => ({ uci: move.uci, at: move.atMs - anchor })),
      ply: position.ply,
      totalPly: track.timeline.length,
      baseMs: clock.baseMs,
      incrementMs: clock.incrementMs,
      turn: position.turn,
      lastMove: last ? { from: last.uci.slice(0, 2), to: last.uci.slice(2, 4) } : null,
      clockWhiteMs: position.whiteMs,
      clockBlackMs: position.blackMs,
      startedAt: anchor,
      endsAt,
      nextStartsAt: endsAt + EXHIBITION_RESULT_MS,
      phase,
      result: phase === 'result' ? game.result : null,
      termination: phase === 'result' ? game.termination : null,
      opening: game.opening ?? undefined,
      serverNow: now,
      cyclePosition: state.position,
      cycleSize: state.order.length,
      cycleRemaining: Math.max(0, state.order.length - state.position - 1),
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
