import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bucketKeyOf,
  CURATED_THEMES,
  parseCsvLine,
  passesQuality,
  preparePuzzle,
  primaryTheme,
  RATING_BUCKETS,
  selectBalanced,
  toRow,
  type ImportRow,
  type LichessRow,
} from '../../scripts/lib/lichess-puzzles.js';
import { DEFAULT_QUALITY } from '../../scripts/lib/lichess-puzzles.js';

/**
 * A synthetic slice of the Lichess dump. The real file cannot be downloaded in
 * CI, so the fixtures below use real positions and real UCI move lists: the point
 * of these tests is the *convention* (blunder applied, solution only) and the
 * curation maths, not the contents of the 6M-row database.
 */

// Black blunders a pawn, then white mates with Ra8#.
const MATE_FEN = '6k1/1p3ppp/8/8/8/8/5PPP/R5K1 b - - 0 1';
const MATE_ROW = `mate-1,${MATE_FEN},b7b6 a1a8,900,80,95,1200,mateIn1 short mate,https://lichess.org/abc,`;

// Ordinary opening position: legal two-move line that is not mate.
const QUIET_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w - - 0 1';
const QUIET_ROW = `quiet-1,${QUIET_FEN},a2a3 a7a6,1450,70,88,600,fork opening,https://lichess.org/def,`;

const rowFrom = (line: string): LichessRow => {
  const row = toRow(parseCsvLine(line));
  assert.ok(row, `fixture must parse: ${line}`);
  return row;
};

test('the CSV parser respects quoted fields and commas inside them', () => {
  const fields = parseCsvLine('a,b,"c,d",e');
  assert.deepEqual(fields, ['a', 'b', 'c,d', 'e']);
  assert.deepEqual(parseCsvLine('x,,z'), ['x', '', 'z']);
  assert.deepEqual(parseCsvLine('"he said ""go"""'), ['he said "go"']);
});

test('a row is parsed into typed fields', () => {
  const row = rowFrom(MATE_ROW);
  assert.equal(row.id, 'mate-1');
  assert.equal(row.rating, 900);
  assert.equal(row.ratingDeviation, 80);
  assert.equal(row.popularity, 95);
  assert.equal(row.nbPlays, 1200);
  assert.deepEqual(row.themes, ['mateIn1', 'short', 'mate']);
});

test('quality thresholds are inclusive and a missing metric fails closed', () => {
  const row = rowFrom(MATE_ROW);
  assert.equal(passesQuality(row), true);
  assert.equal(passesQuality({ ...row, popularity: 79 }), false);
  assert.equal(passesQuality({ ...row, nbPlays: 199 }), false);
  assert.equal(passesQuality({ ...row, ratingDeviation: 101 }), false);
  assert.equal(passesQuality({ ...row, themes: ['opening'] }), true, 'opening is curated');
  assert.equal(passesQuality({ ...row, themes: ['attraction'] }), false, 'uncurated theme only');
  assert.equal(passesQuality(row, { ...DEFAULT_QUALITY, minRating: 1000 }), false);
});

test('the primary theme follows the curated priority order, not file order', () => {
  assert.equal(primaryTheme(rowFrom(MATE_ROW)), 'mateIn1');
  // `fork` outranks `opening` regardless of how Lichess ordered the tags.
  assert.equal(primaryTheme(rowFrom(QUIET_ROW)), 'fork');
  assert.equal(primaryTheme({ ...rowFrom(MATE_ROW), themes: ['attraction', 'deflection'] }), null);
});

test("the opponent's blunder is applied and excluded from the solution", () => {
  const prepared = preparePuzzle(rowFrom(MATE_ROW));
  assert.ok(prepared, 'a legal mate line must be importable');
  // The stored position is *after* h7h6, so white (the solver) is to move.
  assert.match(prepared!.fen, / w /);
  assert.notEqual(prepared!.fen, MATE_FEN, 'the raw Lichess FEN must not be stored');
  assert.equal(prepared!.fen, '6k1/5ppp/1p6/8/8/8/5PPP/R5K1 w - - 0 2', 'the board the solver actually faces');
  assert.deepEqual(prepared!.solution, ['a1a8'], 'the blunder is not part of the solution');
  assert.equal(prepared!.theme, 'mateIn1');
  assert.equal(prepared!.source, 'lichess-cc0');
  assert.equal(prepared!.rating, 900);
});

test('a non-mate puzzle is accepted without requiring checkmate', () => {
  const prepared = preparePuzzle(rowFrom(QUIET_ROW));
  assert.ok(prepared);
  assert.deepEqual(prepared!.solution, ['a7a6']);
  assert.equal(prepared!.theme, 'fork');
});

test('a mate puzzle whose line does not mate is rejected', () => {
  // Same position, but the "solution" is a quiet rook move: the server would
  // require checkmate for mateIn1, so importing it would guarantee a false verdict.
  const row = rowFrom(`mate-2,${MATE_FEN},b7b6 a1a2,900,80,95,1200,mateIn1,https://lichess.org/ghi,`);
  assert.equal(preparePuzzle(row), null);
});

test('illegal lines and unusable FENs are rejected, not stored', () => {
  const illegalSolution = rowFrom(`bad-1,${MATE_FEN},b7b6 a1a8 a8h8,900,80,95,1200,fork,https://lichess.org/j,`);
  assert.equal(preparePuzzle(illegalSolution), null);
  const illegalBlunder = rowFrom(`bad-2,${MATE_FEN},a1a8 a1a8,900,80,95,1200,fork,https://lichess.org/m,`);
  assert.equal(preparePuzzle(illegalBlunder), null);
  const brokenFen = rowFrom('bad-3,not-a-fen a1a8,900,80,95,1200,fork,https://lichess.org/k,');
  assert.equal(preparePuzzle(brokenFen), null);
  const singleMove = rowFrom(`bad-4,${MATE_FEN},b7b6,900,80,95,1200,mateIn1,https://lichess.org/l,`);
  assert.equal(preparePuzzle(singleMove), null, 'a puzzle needs at least one solver move');
});

test('rating buckets cover the documented ranges and nothing else', () => {
  assert.equal(bucketKeyOf(600), '600-999');
  assert.equal(bucketKeyOf(999), '600-999');
  assert.equal(bucketKeyOf(1000), '1000-1299');
  assert.equal(bucketKeyOf(2200), '2200+');
  assert.equal(bucketKeyOf(3999), '2200+');
  assert.equal(bucketKeyOf(500), 'out-of-range');
  assert.equal(RATING_BUCKETS.length, 6);
});

function fakeRow(id: string, rating: number, theme: ImportRow['theme']): ImportRow {
  return { id, fen: MATE_FEN, solution: ['a1a8'], theme, rating, source: 'lichess-cc0' };
}

test('the selection spreads across buckets and themes, deterministically', () => {
  const rows: ImportRow[] = [];
  for (const bucket of RATING_BUCKETS) {
    const base = bucket.min === 2200 ? 2250 : bucket.min + 10;
    for (const theme of CURATED_THEMES) {
      for (let i = 0; i < 5; i += 1) rows.push(fakeRow(`${bucket.key}-${theme}-${i}`, base, theme));
    }
  }
  const first = selectBalanced(rows, RATING_BUCKETS.length * CURATED_THEMES.length);
  assert.equal(first.rows.length, RATING_BUCKETS.length * CURATED_THEMES.length);
  // Every bucket represented, and no theme starved inside a bucket.
  for (const bucket of RATING_BUCKETS) assert.ok((first.perBucket[bucket.key] ?? 0) > 0, bucket.key);
  for (const theme of CURATED_THEMES) assert.ok((first.perTheme[theme] ?? 0) >= RATING_BUCKETS.length, theme);
  // Same input, same pack: a re-run must be a no-op, not a reshuffle.
  const second = selectBalanced(rows, RATING_BUCKETS.length * CURATED_THEMES.length);
  assert.deepEqual(second.rows.map((row) => row.id), first.rows.map((row) => row.id));
});

test('a bucket short of puzzles is reported instead of silently under-filled', () => {
  const rows = [fakeRow('a', 700, 'fork'), fakeRow('b', 1100, 'fork')];
  const selection = selectBalanced(rows, 60);
  assert.equal(selection.rows.length, 2, 'takes everything available');
  assert.ok(selection.shortfall.length > 0, 'and says which buckets could not be filled');
  assert.ok(selection.shortfall.some((gap) => gap.got >= 1));
});

test('the selection never exceeds the requested target', () => {
  const rows: ImportRow[] = [];
  for (const theme of CURATED_THEMES) {
    for (let i = 0; i < 40; i += 1) rows.push(fakeRow(`${theme}-${i}`, 1500, theme));
  }
  const selection = selectBalanced(rows, 25);
  assert.equal(selection.rows.length, 25);
  assert.equal(new Set(selection.rows.map((row) => row.id)).size, 25, 'no duplicates');
});

test('leading zstd skippable frames are stripped before decompression', async () => {
  const { skipSkippableFrames } = await import('../../scripts/lib/lichess-puzzles.js');
  const zlib = await import('node:zlib');
  const { Readable } = await import('node:stream');

  const csv = 'PuzzleId,FEN,Moves,Rating\n00sHx,q3k1nr/1pp1nQpp/3p4/1P2p3/4P3/B1PP1b2/B5PP/5K1 b - - 0 17,e8d7 a2e6,1760\n';
  const compressed = zlib.zstdCompressSync(Buffer.from(csv));

  // A skippable frame exactly as Lichess writes it: magic, size, payload.
  const payload = Buffer.from('lichess metadata frame');
  const header = Buffer.alloc(8);
  header.writeUInt32LE(0x184d2a50, 0);
  header.writeUInt32LE(payload.length, 4);
  const file = Buffer.concat([header, payload, compressed]);

  const decompressed = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    Readable.from([file])
      .pipe(skipSkippableFrames())
      .pipe(zlib.createZstdDecompress())
      .on('data', (chunk: Buffer) => chunks.push(chunk))
      .on('end', () => resolve(Buffer.concat(chunks)))
      .on('error', reject);
  });
  assert.equal(decompressed.toString(), csv);
});

test('a stream that starts with a real frame passes through untouched', async () => {
  const { skipSkippableFrames } = await import('../../scripts/lib/lichess-puzzles.js');
  const zlib = await import('node:zlib');
  const { Readable } = await import('node:stream');
  const compressed = zlib.zstdCompressSync(Buffer.from('a,b,c\n1,2,3\n'));
  const out = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    Readable.from([compressed])
      .pipe(skipSkippableFrames())
      .pipe(zlib.createZstdDecompress())
      .on('data', (chunk: Buffer) => chunks.push(chunk))
      .on('end', () => resolve(Buffer.concat(chunks)))
      .on('error', reject);
  });
  assert.equal(out.toString(), 'a,b,c\n1,2,3\n');
});
