/**
 * Import a curated pack of Lichess puzzles into `puzzles`.
 *
 *   npx tsx scripts/import-lichess-puzzles.ts --file lichess_db_puzzle.csv.zst
 *   npx tsx scripts/import-lichess-puzzles.ts --file puzzles.csv --target 3500 --dry-run
 *
 * The dump is far too large for a free-tier database (6M rows, hundreds of MB),
 * so this imports a few thousand *good* puzzles spread evenly across difficulty
 * and theme, and nothing else. Legality is verified against chess.js before a row
 * is written: a puzzle that cannot be played is worse than no puzzle.
 *
 * Idempotent by construction — `ON CONFLICT (id) DO NOTHING` — so re-running after
 * an interruption resumes cleanly and never duplicates a row.
 *
 * The whole file is streamed once. Cheap numeric/theme filters run first, a
 * bounded reservoir per (bucket, theme) keeps memory flat, and only those few
 * thousand candidates are validated move-by-move.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import pg from 'pg';
import {
  CURATED_THEMES,
  DEFAULT_QUALITY,
  RATING_BUCKETS,
  bucketKeyOf,
  isHeaderRow,
  parseCsvLine,
  passesQuality,
  preparePuzzle,
  primaryTheme,
  selectBalanced,
  skipSkippableFrames,
  toRow,
  type ImportRow,
  type LichessRow,
  type QualityFilter,
} from './lib/lichess-puzzles.js';

interface Options {
  file: string;
  target: number;
  dryRun: boolean;
  quality: QualityFilter;
}

function parseArgs(argv: string[]): Options {
  const options: Options = { file: '', target: 4000, dryRun: false, quality: { ...DEFAULT_QUALITY } };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[i + 1] ?? '';
    if (arg === '--file' || arg === '-f') { options.file = next(); i += 1; }
    else if (arg === '--target') { options.target = Math.max(1, Number.parseInt(next(), 10) || 4000); i += 1; }
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--min-popularity') { options.quality.minPopularity = Number.parseInt(next(), 10); i += 1; }
    else if (arg === '--min-plays') { options.quality.minPlays = Number.parseInt(next(), 10); i += 1; }
    else if (arg === '--max-deviation') { options.quality.maxDeviation = Number.parseInt(next(), 10); i += 1; }
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: npx tsx scripts/import-lichess-puzzles.ts --file <csv|csv.gz|csv.zst> [--target 4000] [--dry-run]');
      process.exit(0);
    }
  }
  if (!options.file) {
    console.error('Missing --file. Download https://database.lichess.org/lichess_db_puzzle.csv.zst first.');
    process.exit(2);
  }
  return options;
}

/** Decompress by extension; `.zst` needs Node's built-in zstd (22.15+) or `zstd -d` first. */
function inputStream(file: string): NodeJS.ReadableStream {
  const stream = fs.createReadStream(file);
  const ext = path.extname(file).toLowerCase();
  if (ext === '.gz') return stream.pipe(zlib.createGunzip());
  if (ext === '.zst') {
    const factory = (zlib as unknown as { createZstdDecompress?: () => NodeJS.ReadWriteStream }).createZstdDecompress;
    if (typeof factory !== 'function') {
      console.error(
        'This Node build has no zstd support. Either run on Node 22.15+ or decompress first:\n'
        + `  zstd -d "${file}" -o "${file.replace(/\.zst$/, '')}"`,
      );
      process.exit(2);
    }
    return stream.pipe(skipSkippableFrames()).pipe(factory());
  }
  return stream;
}

/** Describe the database without ever printing credentials. */
function safeTarget(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}:${parsed.port || '5432'}${parsed.pathname}`;
  } catch {
    return 'configured database';
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(options.file)) {
    console.error(`File not found: ${options.file}`);
    process.exit(2);
  }

  const slots = RATING_BUCKETS.length * CURATED_THEMES.length;
  const capPerSlot = Math.max(120, Math.ceil((options.target / slots) * 3));

  console.log(`Reading ${options.file}`);
  console.log(`Quality: popularity >= ${options.quality.minPopularity}, plays >= ${options.quality.minPlays}, `
    + `deviation <= ${options.quality.maxDeviation}, rating ${options.quality.minRating}-${options.quality.maxRating}`);
  console.log(`Target: ${options.target} puzzles, reservoir ${capPerSlot} per (bucket, theme) slot`);

  type Slot = { seen: number; kept: LichessRow[] };
  const reservoir = new Map<string, Slot>();
  const slotKey = (rating: number, theme: string) => `${bucketKeyOf(rating)}|${theme}`;

  let lines = 0;
  let considered = 0;
  const reader = readline.createInterface({ input: inputStream(options.file), crlfDelay: Infinity });
  for await (const line of reader) {
    if (!line) continue;
    lines += 1;
    const fields = parseCsvLine(line);
    if (lines === 1 && isHeaderRow(fields)) continue;
    const row = toRow(fields);
    if (!row || !passesQuality(row, options.quality)) continue;
    const theme = primaryTheme(row);
    if (!theme) continue;
    considered += 1;

    const key = slotKey(row.rating, theme);
    let slot = reservoir.get(key);
    if (!slot) { slot = { seen: 0, kept: [] }; reservoir.set(key, slot); }
    slot.seen += 1;
    if (slot.kept.length < capPerSlot) slot.kept.push(row);
    else {
      // Reservoir sampling: uniform over the whole file, bounded memory.
      const index = Math.floor(Math.random() * slot.seen);
      if (index < capPerSlot) slot.kept[index] = row;
    }
    if (lines % 500_000 === 0) process.stderr.write(`  ${(lines / 1000).toFixed(0)}k lines · ${considered} candidates\r`);
  }
  process.stderr.write('\n');

  const candidates = [...reservoir.values()].flatMap((slot) => slot.kept);
  console.log(`Scanned ${lines.toLocaleString()} lines · ${considered.toLocaleString()} passed the quality filter · ${candidates.length.toLocaleString()} sampled`);

  const playable: ImportRow[] = [];
  let rejected = 0;
  for (const row of candidates) {
    const prepared = preparePuzzle(row);
    if (prepared) playable.push(prepared);
    else rejected += 1;
  }
  console.log(`Validated ${playable.length.toLocaleString()} playable · rejected ${rejected.toLocaleString()} (illegal line, missing mate, or bad FEN)`);

  const selection = selectBalanced(playable, options.target);
  console.log(`Selected ${selection.rows.length.toLocaleString()} puzzles`);
  for (const bucket of RATING_BUCKETS) {
    console.log(`  ${bucket.key.padEnd(10)} ${String(selection.perBucket[bucket.key] ?? 0).padStart(5)}`);
  }
  for (const theme of CURATED_THEMES) {
    console.log(`  ${theme.padEnd(16)} ${String(selection.perTheme[theme] ?? 0).padStart(5)}`);
  }
  for (const gap of selection.shortfall) {
    console.log(`  ! ${gap.bucket}: wanted ${gap.wanted}, only ${gap.got} available in the file`);
  }

  if (options.dryRun) {
    console.log(JSON.stringify({ dryRun: true, sample: selection.rows.slice(0, 3) }, null, 2));
    return;
  }

  const databaseUrl = process.env.DATABASE_URL ?? '';
  if (!databaseUrl) {
    console.error('DATABASE_URL is required unless --dry-run is passed.');
    process.exit(2);
  }
  console.log(`Writing to ${safeTarget(databaseUrl)}`);

  // One connection, small batches: this is a one-off maintenance task and must
  // not compete with players for the pooler's connection budget.
  //
  // TLS is not optional here. The Supabase pooler refuses unencrypted sessions,
  // and the first version of this script connected in plaintext and died with a
  // bare exit code. The rule now: remote hosts always get TLS; the URL's own
  // sslmode wins when it is explicit, and only a local socket is exempt. A
  // maintenance script should never be the thing that downgrades the transport.
  const parsedUrl = (() => { try { return new URL(databaseUrl); } catch { return null; } })();
  const host = parsedUrl?.hostname ?? '';
  const sslmode = parsedUrl?.searchParams.get('sslmode') ?? null;
  const localHost = host === '' || host === 'localhost' || host === '127.0.0.1' || host === '::1';
  const ssl = sslmode === 'disable' || localHost
    ? undefined
    : { rejectUnauthorized: /^(require|verify-ca|verify-full)$/.test(sslmode ?? '') };
  if (ssl) console.log(`TLS: on${sslmode ? ` (sslmode=${sslmode})` : ' (defaulted; add ?sslmode=require to pin the CA)'}`);
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1, ssl, connectionTimeoutMillis: 15_000 });
  let client;
  try {
    client = await pool.connect();
  } catch (error) {
    console.error(`Could not connect to ${safeTarget(databaseUrl)}: ${error instanceof Error ? error.message : String(error)}`);
    console.error('Check that DATABASE_URL is the Supabase session-pooler URL (host aws-0-<region>.pooler.supabase.com, port 5432), that the password is current, and that the project is not paused.');
    await pool.end().catch(() => undefined);
    throw error;
  }
  let inserted = 0;
  let duplicates = 0;
  try {
    const batchSize = 200;
    for (let start = 0; start < selection.rows.length; start += batchSize) {
      const batch = selection.rows.slice(start, start + batchSize);
      await client.query('BEGIN');
      try {
        for (const row of batch) {
          const result = await client.query(
            // A Lichess rating is already settled by thousands of attempts, so it
            // arrives with a confident deviation (80) and the exact value recorded.
            // From here the trainer keeps updating both, which is what makes a
            // puzzle's number a measurement of difficulty rather than a label.
            `INSERT INTO puzzles (id, fen, solution, theme, rating, source, rd, rating_real, volatility)
             VALUES ($1,$2,$3,$4,$5,$6,80,$5,0.06)
             ON CONFLICT (id) DO NOTHING
             RETURNING id`,
            [row.id, row.fen, row.solution, row.theme, row.rating, row.source],
          );
          if (result.rowCount) inserted += 1;
          else duplicates += 1;
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
      process.stderr.write(`  ${Math.min(start + batchSize, selection.rows.length)}/${selection.rows.length} written\r`);
    }
  } finally {
    client.release();
    await pool.end();
  }
  process.stderr.write('\n');
  console.log(`Inserted ${inserted.toLocaleString()} new puzzles · ${duplicates.toLocaleString()} already present (skipped)`);
  console.log('Done. Re-running is safe: every row uses ON CONFLICT (id) DO NOTHING.');
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
