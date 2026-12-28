# Puzzles

## Where they come from

Two sources, both legal to redistribute:

1. **Original compositions** shipped in `server/db/migrations/001_init.sql` (id prefix
   `back-rank-…`, `rook-capture`, …). These are authored for this application and are
   all mate-in-one positions.
2. **The Lichess open puzzle database** — <https://database.lichess.org/lichess_db_puzzle.csv.zst>,
   released under **CC0 (public domain)**. No API key, no rate limit, no attribution
   required, no scraping of a paid service.

The dump is ~6.2M puzzles and several hundred megabytes compressed. None of it is
committed and none of it is imported wholesale: `scripts/import-lichess-puzzles.ts`
curates a few thousand positions, which is what a free-tier Postgres can hold without
bloating.

## Importing

```bash
# 1. Download once (not into the repo)
curl -L -o /tmp/lichess_db_puzzle.csv.zst https://database.lichess.org/lichess_db_puzzle.csv.zst

# 2. Dry run: shows the curation summary and writes nothing
npx tsx scripts/import-lichess-puzzles.ts --file /tmp/lichess_db_puzzle.csv.zst --dry-run

# 3. Import into the database this process is pointed at
DATABASE_URL='postgresql://…' npx tsx scripts/import-lichess-puzzles.ts \
  --file /tmp/lichess_db_puzzle.csv.zst --target 4000

# or, with the repo script
DATABASE_URL='…' npm run puzzles:import -- --file /tmp/lichess_db_puzzle.csv.zst
```

`.csv`, `.csv.gz` and `.csv.zst` are all accepted. `.zst` needs Node 22.15+ (built-in
zstd); otherwise decompress first with `zstd -d file.zst -o file.csv`.

**Production run:** point `DATABASE_URL` at the Supabase **session pooler** URL (port
5432) and use the same value as Vercel. The script opens a single connection and writes
in batches of 200, so it cannot exhaust the pooler's connection budget while players are
online. It prints the host, port and database it is writing to — never the password.

#### Zero-install route: run it from GitHub Actions

`.github/workflows/import-lichess-puzzles.yml` does the whole job on a GitHub runner, so
nothing has to be installed locally:

1. GitHub → **Settings → Secrets and variables → Actions → New repository secret**
   → name `DATABASE_URL`, value = the Supabase **session pooler** URL (port 5432).
2. GitHub → **Actions → Import Lichess puzzles → Run workflow**.
   Leave `target` at `4000`; tick `dry run` first if you want the counts before any write.
3. Read the step log — it prints the per-bucket and per-theme table, and how many rows
   were inserted vs already present.

The workflow is manual-only (`workflow_dispatch`) on purpose: a fork or a pull request
must never be able to reach the database with that secret. The dump is cached between
runs, so only the first run pays the ~400 MB download.

## What the importer selects

| Filter | Value |
| --- | --- |
| Popularity | ≥ 80 |
| Plays | ≥ 200 |
| Rating deviation | ≤ 100 |
| Rating | 600 – 3000, spread over six buckets: 600-999, 1000-1299, 1300-1599, 1600-1899, 1900-2199, 2200+ |
| Themes | mateIn1, mateIn2, mateIn3, fork, pin, skewer, hangingPiece, discoveredAttack, sacrifice, endgame, opening |
| Target | 4000 (configurable; the brief asks for 3,000–5,000) |

Selection is round-robin across themes inside each bucket, so a file rich in `fork`
cannot crowd out `endgame`. It is deterministic: the same file always produces the same
pack, so re-running is a no-op rather than a reshuffle.

### Idempotent by construction

Every insert is `ON CONFLICT (id) DO NOTHING RETURNING id`, and the summary reports
inserted vs already-present. Interrupting and re-running is safe.

## The convention that bites

Lichess `FEN` is the position **before** the opponent's blunder, and `Moves[0]` is that
blunder, played automatically. This application stores the position the **solver** faces,
with `solution` containing only their moves. The importer therefore:

1. loads the FEN,
2. plays `Moves[0]`,
3. stores the resulting FEN,
4. stores `Moves[1..]` as `solution`.

Each line is replayed move-by-move with chess.js before the row is written. Anything
illegal is dropped, and a `mateIn*` puzzle whose line does not actually mate is dropped
too — the server requires mate for those themes, so importing one would guarantee a
"wrong" verdict no matter what the player did.

## Verification rule

`POST /api/puzzles/:id/attempt` compares the submitted UCI moves to the stored solution
exactly. **Checkmate is required only for mate themes** (`mateIn1`, `mateIn2`, …).
Requiring it everywhere — the previous behaviour — made every fork, pin and endgame
puzzle impossible to solve.

Correct: +8 puzzle rating. Incorrect: −5. Both are stored in `puzzle_attempts`, and the
rating lives on `profiles.puzzle_rating`.

## Endpoints

| Endpoint | Query | Notes |
| --- | --- | --- |
| `GET /api/puzzles` | `theme`, `minRating`, `maxRating`, `limit` (≤ 50) | ordered by rating, `side`-agnostic |
| `GET /api/puzzles/next` | `rating`, `theme`, `exclude` | nearest to the player's puzzle rating (±150, widening to ±400, then unbounded), skipping attempted puzzles; `exclude` guarantees "Next" moves |

`/api/puzzles/next` returns `{ item, targetRating, band, repeated }`. `repeated: true`
means every puzzle in the filter has been attempted and the server offered a repeat
rather than an empty board.

## Tests

- `tests/unit/lichess-puzzles.test.ts` — CSV parsing, quality thresholds, theme
  priority, bucket maths, balanced selection, and the blunder-applied convention with
  real positions (no download needed).
- `tests/integration/puzzles-curation.test.ts` — filters, `exclude`, the oversized-limit
  rejection, and a non-mate puzzle being accepted while a non-mating "solution" for a
  mate puzzle is still refused.
