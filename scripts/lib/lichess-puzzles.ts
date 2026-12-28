/**
 * Lichess open puzzle database → this application's `puzzles` table.
 *
 * The source is the official CC0 dump (`database.lichess.org/lichess_db_puzzle.csv.zst`),
 * 6M+ rows and several hundred megabytes compressed. None of that belongs in a
 * free-tier Postgres, so the importer curates: quality thresholds, a balanced
 * spread of rating buckets and themes, and a hard target of a few thousand rows.
 *
 * Everything except the streaming and the SQL lives here as pure functions, which
 * is what makes the curation testable without a 400 MB download.
 *
 * ## The one convention that bites
 *
 * Lichess FEN + Moves are *not* a ready-to-play puzzle:
 *   - `FEN`  is the position **before** the opponent's blunder.
 *   - `Moves[0]` is that blunder, played automatically.
 *   - `Moves[1..]` is the solution the solver must find.
 *
 * This app's `puzzles` row expects `fen` to be the position the solver sees and
 * `solution` to be their moves only. So the importer applies `Moves[0]` to the
 * FEN and stores what remains. Getting that wrong produces puzzles that look
 * fine and are unsolvable, which is why it is asserted in the tests.
 */
import * as streamModule from 'node:stream';
import { Chess } from 'chess.js';

/** Curated themes, in priority order: the first present becomes `puzzles.theme`. */
export const CURATED_THEMES = [
  'mateIn1', 'mateIn2', 'mateIn3', 'fork', 'pin', 'skewer',
  'hangingPiece', 'discoveredAttack', 'sacrifice', 'endgame', 'opening',
] as const;

export type CuratedTheme = (typeof CURATED_THEMES)[number];

export interface RatingBucket {
  key: string;
  min: number;
  max: number;
}

/** Six buckets, deliberately — the widest useful spread of difficulty per puzzle imported. */
export const RATING_BUCKETS: RatingBucket[] = [
  { key: '600-999', min: 600, max: 999 },
  { key: '1000-1299', min: 1000, max: 1299 },
  { key: '1300-1599', min: 1300, max: 1599 },
  { key: '1600-1899', min: 1600, max: 1899 },
  { key: '1900-2199', min: 1900, max: 2199 },
  { key: '2200+', min: 2200, max: Number.POSITIVE_INFINITY },
];

export interface QualityFilter {
  minPopularity: number;
  minPlays: number;
  maxDeviation: number;
  minRating: number;
  maxRating: number;
}

export const DEFAULT_QUALITY: QualityFilter = {
  minPopularity: 80,
  minPlays: 200,
  maxDeviation: 100,
  minRating: 600,
  maxRating: 3000,
};

export interface LichessRow {
  id: string;
  fen: string;
  /** Raw UCI move list: `[0]` is the opponent's blunder. */
  moves: string[];
  rating: number;
  ratingDeviation: number;
  popularity: number;
  nbPlays: number;
  themes: string[];
  gameUrl: string;
  openingTags: string;
  dailyDate: string;
}

export interface ImportRow {
  id: string;
  fen: string;
  solution: string[];
  theme: CuratedTheme;
  rating: number;
  source: 'lichess-cc0';
}

/**
 * CSV split that respects double quotes, which is all the Lichess dump uses.
 * (Opening tags and game URLs never contain raw newlines.)
 */
export function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (char === '"') {
      if (quoted && line[i + 1] === '"') { current += '"'; i += 1; }
      else quoted = !quoted;
      continue;
    }
    if (char === ',' && !quoted) { fields.push(current); current = ''; continue; }
    current += char;
  }
  fields.push(current);
  return fields.map((field) => field.trim());
}

export function isHeaderRow(fields: string[]): boolean {
  return (fields[0] ?? '').toLowerCase() === 'puzzleid';
}

const toInt = (value: string | undefined): number => {
  const parsed = Number.parseInt((value ?? '').trim(), 10);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
};

/** Column order: PuzzleId,FEN,Moves,Rating,RatingDeviation,Popularity,NbPlays,Themes,GameUrl,OpeningTags,DailyDate */
export function toRow(fields: string[]): LichessRow | null {
  if (fields.length < 8) return null;
  const [id, fen, moves, rating, deviation, popularity, plays, themes] = fields;
  const parsedRating = toInt(rating);
  if (!id || !fen || !moves || !Number.isFinite(parsedRating)) return null;
  return {
    id: id.trim(),
    fen: fen.trim(),
    moves: moves.trim().split(/\s+/).filter(Boolean),
    rating: parsedRating,
    ratingDeviation: toInt(deviation),
    popularity: toInt(popularity),
    nbPlays: toInt(plays),
    themes: (themes ?? '').trim().split(/\s+/).filter(Boolean),
    gameUrl: (fields[8] ?? '').trim(),
    openingTags: (fields[9] ?? '').trim(),
    dailyDate: (fields[10] ?? '').trim(),
  };
}

export function curatedThemesOf(row: LichessRow): CuratedTheme[] {
  const present = new Set(row.themes);
  return CURATED_THEMES.filter((theme) => present.has(theme));
}

/** One puzzle per row: the highest-priority curated theme it carries. */
export function primaryTheme(row: LichessRow): CuratedTheme | null {
  return curatedThemesOf(row)[0] ?? null;
}

export function passesQuality(row: LichessRow, filter: QualityFilter = DEFAULT_QUALITY): boolean {
  if (curatedThemesOf(row).length === 0) return false;
  if (!(row.rating >= filter.minRating && row.rating <= filter.maxRating)) return false;
  // A missing deviation/plays/popularity is treated as failing the quality bar
  // rather than sneaking through as zero-by-absence.
  if (!(row.popularity >= filter.minPopularity)) return false;
  if (!(row.nbPlays >= filter.minPlays)) return false;
  if (!(row.ratingDeviation <= filter.maxDeviation)) return false;
  if (row.moves.length < 2) return false;
  return true;
}

export function bucketIndexOf(rating: number): number {
  return RATING_BUCKETS.findIndex((bucket) => rating >= bucket.min && rating <= bucket.max);
}

export function bucketKeyOf(rating: number): string {
  const index = bucketIndexOf(rating);
  return index === -1 ? 'out-of-range' : RATING_BUCKETS[index]!.key;
}

const UCI = /^[a-h][1-8][a-h][1-8][qrbn]?$/;

/**
 * Turn a Lichess row into a playable puzzle: apply the opponent's blunder, keep
 * the solver's moves, and prove the line is legal from the resulting position.
 *
 * Returns `null` for anything that would be broken on the board — an illegal
 * blunder, an illegal or absent solution, or a mate puzzle whose line does not
 * actually mate (the server requires mate for those themes, so shipping one would
 * guarantee a "wrong" verdict no matter what the player did).
 */
export function preparePuzzle(row: LichessRow): ImportRow | null {
  const theme = primaryTheme(row);
  if (!theme) return null;
  if (row.moves.length < 2) return null;
  if (!row.moves.every((move) => UCI.test(move))) return null;

  const chess = new Chess();
  try {
    chess.load(row.fen);
  } catch {
    return null;
  }

  // Moves[0]: the opponent's blunder, which the solver never has to play.
  const blunder = row.moves[0]!;
  try {
    const played = chess.move({
      from: blunder.slice(0, 2),
      to: blunder.slice(2, 4),
      promotion: blunder[4] ?? undefined,
    });
    if (!played) return null;
  } catch {
    return null;
  }

  // The solver's board is the position *after* that blunder.
  const startFen = chess.fen();
  const solution = row.moves.slice(1);
  for (const uci of solution) {
    try {
      const played = chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] ?? undefined });
      if (!played) return null;
    } catch {
      return null;
    }
  }

  const isMateTheme = theme === 'mateIn1' || theme === 'mateIn2' || theme === 'mateIn3';
  if (isMateTheme && !chess.isCheckmate()) return null;

  return {
    id: row.id,
    fen: startFen,
    solution,
    theme,
    rating: row.rating,
    source: 'lichess-cc0',
  };
}

/** The position the solver starts from, after the automatic opponent move. */
export function fenAfterBlunder(fen: string, blunder: string): string {
  const chess = new Chess();
  chess.load(fen);
  chess.move({ from: blunder.slice(0, 2), to: blunder.slice(2, 4), promotion: blunder[4] ?? undefined });
  return chess.fen();
}

export interface BalancedSelection {
  rows: ImportRow[];
  perBucket: Record<string, number>;
  perTheme: Record<string, number>;
  shortfall: { bucket: string; wanted: number; got: number }[];
}

/**
 * Spread `target` rows across the six rating buckets and, inside each bucket,
 * evenly across the curated themes. Round-robin rather than random: the same
 * input file must always produce the same pack, so a re-run is a no-op rather
 * than a reshuffle.
 */
export function selectBalanced(rows: ImportRow[], target: number): BalancedSelection {
  const buckets = new Map<string, Map<string, ImportRow[]>>();
  for (const row of rows) {
    const bucket = bucketKeyOf(row.rating);
    if (!buckets.has(bucket)) buckets.set(bucket, new Map());
    const perTheme = buckets.get(bucket)!;
    if (!perTheme.has(row.theme)) perTheme.set(row.theme, []);
    perTheme.get(row.theme)!.push(row);
  }

  const bucketKeys = RATING_BUCKETS.map((bucket) => bucket.key).filter((key) => buckets.has(key));
  const selected: ImportRow[] = [];
  const perBucket: Record<string, number> = {};
  const shortfall: BalancedSelection['shortfall'] = [];
  if (bucketKeys.length === 0) {
    return { rows: [], perBucket, perTheme: {}, shortfall: [{ bucket: 'all', wanted: target, got: 0 }] };
  }

  const quota = Math.ceil(target / bucketKeys.length);
  const cursors = new Map<string, number>();

  for (const bucket of bucketKeys) {
    const perTheme = buckets.get(bucket)!;
    const themes = CURATED_THEMES.filter((theme) => (perTheme.get(theme)?.length ?? 0) > 0);
    const taken: ImportRow[] = [];
    // Keep cycling themes so a bucket rich in `fork` cannot crowd out `endgame`.
    let progress = true;
    while (taken.length < quota && progress) {
      progress = false;
      for (const theme of themes) {
        if (taken.length >= quota) break;
        const list = perTheme.get(theme)!;
        const cursor = cursors.get(`${bucket}|${theme}`) ?? 0;
        const row = list[cursor];
        if (!row) continue;
        cursors.set(`${bucket}|${theme}`, cursor + 1);
        taken.push(row);
        progress = true;
      }
    }
    if (taken.length < quota) shortfall.push({ bucket, wanted: quota, got: taken.length });
    perBucket[bucket] = taken.length;
    selected.push(...taken);
  }

  // Top up any shortfall from buckets that still have spare puzzles, so the pack
  // lands as close to `target` as the file allows.
  if (selected.length < target) {
    const chosen = new Set(selected.map((row) => row.id));
    for (const bucket of bucketKeys) {
      const perTheme = buckets.get(bucket)!;
      for (const theme of CURATED_THEMES) {
        const list = perTheme.get(theme) ?? [];
        for (const row of list) {
          if (selected.length >= target) break;
          if (chosen.has(row.id)) continue;
          chosen.add(row.id);
          selected.push(row);
          perBucket[bucket] = (perBucket[bucket] ?? 0) + 1;
        }
      }
    }
  }

  const perTheme: Record<string, number> = {};
  for (const row of selected) perTheme[row.theme] = (perTheme[row.theme] ?? 0) + 1;

  return { rows: selected.slice(0, target), perBucket, perTheme, shortfall };
}

/**
 * Lichess ships the dump with a leading zstd *skippable* frame (magic
 * 0x184D2A50–0x184D2A5F) holding metadata. libzstd ignores those frames, but
 * Node's zstd stream refuses them with "Unknown frame descriptor" — which is
 * what killed the first four CI import attempts on a file that was, in fact,
 * a perfect 311,006,374-byte archive. Strip the leading skippable frames so the
 * decompressor only ever sees a real frame.
 *
 * Frame layout: magic(4) · payload size(4, little-endian) · payload(size).
 */
export function skipSkippableFrames(): NodeJS.ReadWriteStream {
  const { Transform } = streamModule;
  let pending = Buffer.alloc(0);
  let passedThrough = false;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (passedThrough) { this.push(chunk); callback(); return; }
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        if (pending.length < 4) break;
        const magic = pending.readUInt32LE(0);
        if (magic < 0x184d2a50 || magic > 0x184d2a5f) { passedThrough = true; break; }
        if (pending.length < 8) break;
        const size = pending.readUInt32LE(4);
        if (pending.length < 8 + size) break;
        pending = pending.subarray(8 + size);
      }
      if (passedThrough) { this.push(pending); pending = Buffer.alloc(0); }
      callback();
    },
    flush(callback) { if (pending.length) this.push(pending); callback(); },
  });
}
