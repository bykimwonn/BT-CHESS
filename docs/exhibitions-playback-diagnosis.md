# Phase 1 — Exhibition playback diagnosis (evidence)

Scope: `web/src/features/bots/useExhibitions.ts`, `ExhibitionBoard.tsx`, `ExhibitionsPage.tsx`,
`server/bots/exhibitions.ts`, `GET /api/exhibitions/live`, migrations 026–028, the pool
generator, and the browser/dock layout.

## Confirmed root cause

**The feed only ever carries moves that have already happened, and the client is only allowed
to subtract clock time between polls.** There is no future timeline anywhere in the system, so
playback resolution is exactly the poll interval. Any pause longer than the interval — a slow
request, a cold start, a 5xx + retry, a backgrounded tab — is invisible until the next payload
lands, and that payload contains every move missed, which is drawn in one frame.

Measured against a fresh PGlite instance (`ctx.exhibitions.live()` twice, 12 s apart):

```
fetch 1   bullet: moves=0  future-move fields in payload: none
fetch 2   bullet: moves 0 -> 16  (+16 in one payload, 0 future moves)
          blitz : moves 0 -> 14  (+14 in one payload)
          rapid : moves 0 -> 10  (+10 in one payload)
client between fetches (advanceClocks only): fen unchanged = true, clock 59997 -> 59994 ms
```

That is the reported symptom exactly: a frozen board with a running clock, then 9+ moves
appearing together. On a 1+0 bullet board (a move every ~0.9 s) a 2 s poll cannot even keep
up with the games; anything slower than that is guaranteed to freeze.

## Contributing causes

1. `useExhibitions` polls every 2 000 ms with `staleTime: 0`, `retry: 1` and
   `refetchIntervalInBackground: false`. In a background tab the poll stops entirely, so on
   return the whole break is applied as one batch. (Measured locally at 2.2 KB / 10–17 ms per
   poll, so the cost is not the issue — the *rate* is.)
2. `catchUp(board, serverNow)` calls `advanceClocks()`, which only subtracts time from the
   side to move. It cannot change the FEN, ply or last move, so the board cannot advance
   locally even when the next move is already recorded on the server.
3. There is no server-side host and no browser publisher: `liveOne()` derives the position
   from `exhibition_cycles.anchor_at` on every request. So closing a browser does not stop the
   schedule — but it *does* stop what that viewer sees, and a stalled poll stops it for
   everyone on that viewer's screen.
4. `view()` returns `ply: game.ply` — the length of the whole game (measured 156 / 101 / 145 at
   ply 0), not the current ply. Anything that reads `ply` from a board is wrong today.
5. The payload has no clock configuration (`baseMs`/`incrementMs`), no `initialFen`, no
   authoritative server timestamp per move, and no `nextStartsAt`-driven rollover for a client
   that is not polling — so a client cannot reconstruct clocks or rollover on its own.
6. Result rollover is only visible on the next poll: a viewer whose requests fail sees
   "LIVE" forever on a game that ended minutes ago.

## Not the cause (checked)

- **HTTP 500s / cold starts**: they widen the gap but are not required to reproduce it; the
  same jump happens with two healthy polls 12 s apart.
- **A publishing browser**: none exists in this codebase (`server/bots/exhibitions.ts` is
  read-only over the pre-generated pool).
- **Scheduler too slow / two competing systems**: there is one scheduler
  (`exhibition_cycles`) and the pool is pre-generated data. The generator is offline.
- **Server-side Stockfish**: the server never starts an engine for exhibitions today
  (`server/bots/exhibitions.ts` imports only `chess.js` for FENs). It must stay that way.

## Affected files

- `web/src/features/bots/useExhibitions.ts` — the polling-only playback.
- `web/src/components/ExhibitionBoard.tsx` — no per-move animation control, replays SAN on
  every render, renders `ChessBoard` with its editing toolbar.
- `web/src/pages/ExhibitionsPage.tsx` — featured card is board-only; three boards including
  1+0 bullet.
- `server/bots/exhibitions.ts` — `view()` / `live()` build a "now" snapshot with no timeline.
- `shared/exhibitions.ts` — no timeline/clocks helper, bullet in the control list.
- `scripts/generate-exhibitions.ts` — writes UCI + think time only, and generates bullet.

## Second, independent complaint — mobile dock overlap (measured, 390×844, Chromium)

```
/             hero board y=759..1129   dock top y=784   -> 2 boards under the bar
/play         live board y=450..786    dock top y=784   -> overlaps by 2px, flush
/exhibitions  featured   y=514..850    dock top y=784   -> 66px under the bar
```

The dock is `position: fixed`, the shell reserves 62 px only at the end of the document, and
the page has no `scroll-padding-bottom`, so `scrollIntoView({ block: 'center' })` (used when a
board takes focus) centres a board *behind* the bar. Nothing can be scrolled off-screen
permanently (document height 7 704 px), so this is a spacing/anchor problem, not a clipping
one.

## Recommended approach (Phase 2–8)

1. Keep the pre-generated pool and the shared `exhibition_cycles` schedule. Drop 1+0 bullet.
2. Have the server publish the *whole* timeline of the current game: absolute `atMs`, SAN,
   per-move clocks, `initialFen`, correct current ply, `endsAt`, `nextStartsAt`, clock config.
   Cached per instance; no engine, no extra DB round trips.
3. Make the client a timeline player: server-time offset from `performance.now()`, one
   `setTimeout` per scheduled move, rAF clocks, snapshot on first load / long background, one
   animated move for a single missed ply. Poll only on rollover, on visibility/online, when the
   buffer is short, and every 60 s for drift.
4. Inventory: track `shown_count`/`last_shown_at`, expose remaining games per cycle, and alert
   the operator (existing alert outbox, hourly dedupe) when a cycle is nearly exhausted.

## Risks / compatibility

- The payload grows from ~2.2 KB to ~20–30 KB per fetch, but fetches drop from 30/min to ~1/min.
- `LiveBoard` gains fields; existing fields stay so the three consumers and current tests keep
  working. `ply` becomes the *current* ply, which is the documented meaning.
- Old `bullet` rows stay in `exhibition_games` (non-destructive migration); the service simply
  stops scheduling them, and an old `exhibition_cycles` bullet row is ignored.
- Device clocks no longer matter: offsets are taken from `performance.now()` pairs.

## What was actually built

The four recommendations above became the implementation; this section records the shape it
took, so the next person does not have to reverse-engineer it from the diff.

### Server: publish, never play

- `shared/exhibitions.ts` owns the model: `TimelineMove { uci, san, ply, atMs, whiteClockMs,
  blackClockMs }`, `buildTimeline(recording, clock, startedAt)` and `clocksAt(timeline, clock,
  startedAt, now)`. `clocksAt` is a binary search and the only clock arithmetic in the system,
  so the server and the browser cannot disagree about a clock.
- `server/bots/exhibitions.ts` replays a recording once per (game, anchor) into a `GameTrack`
  (FEN per ply, SAN list, timeline, end time) and caches it. `view()` publishes
  `initialFen`, the whole `timeline`, the *current* `ply` (the old code returned the length of
  the game), `totalPly`, `baseMs`/`incrementMs`, `cycleRemaining` (games left before the
  shuffle repeats — not moves: a field called `remaining` beside `totalPly` reads like moves),
  `endsAt`, `nextStartsAt` and a clock clamped at `endsAt`, so a finished board stops draining. Nothing here starts an engine.
- Inventory: `shown_count` / `last_shown_at` on `exhibition_games`, a shuffled cycle per time
  control, `inventory()` reporting `{ pool, remaining, cycleSize }`, and
  `sweepExhibitionInventory()` in the maintenance pass warning the operator through the existing
  alert outbox (6 h cooldown) when a cycle is nearly exhausted.
- 1+0 bullet is retired: `EXHIBITION_CONTROLS` is `['blitz', 'rapid']`. Legacy bullet rows stay in
  the table untouched and are simply never scheduled.

### Client: a player, not a poller

- `web/src/features/bots/playback.ts` is pure: `buildTrack` (replay to positions),
  `duePosition`, `advancePlayhead` (one animated ply when one move was missed, a silent snap for
  a burst), `animationForMove` (0.55 × the gap, 120–220 ms), `playheadAt`, `isShowingResult`.
- `web/src/features/bots/useExhibitions.ts` owns the timers: one `setTimeout` per scheduled
  move, one `requestAnimationFrame` clock loop at 10 Hz, a server-time estimate from the
  lowest-RTT sample (`performance.now()`, never `Date.now()`), re-sync every 45 s, on
  visibility/online, when fewer than six moves are buffered, and on rollover. A failed re-sync
  keeps the boards and the buffered timeline; only a first load with nothing to show reports an
  error.
- `ExhibitionsPage` shows one featured board (opponent above, player below, score sheet beside
  it) plus the other control as a compact card; `ExhibitionBoard` is the compact card.
  `ChessBoard` gained `showControls={false}` (no Flip/Keyboard on a spectator board) and
  `animationMs` so a recording decides its own animation length.

### Measured after the change (390×844 and 1280×900, real Chromium)

| What | Before | After |
| --- | --- | --- |
| Payload per fetch | 2.2–2.5 KB, every 2 s | ~18 KB, once a minute (plus event-driven) |
| Future moves exposed | 0 (the board waited for the next poll) | the whole game, absolute timestamps |
| `ply` | whole-game length (156 at ply 0) | the ply on screen (verified against the API) |
| Move latency | up to one poll interval (2 s) | median 40 ms from `atMs` (sampling-limited) |
| Clocks | frozen between polls | driven by the timeline, 10 Hz redraw |
| Hero board on `/` at 390×844 | started at y=759, dock at y=784 | y=87..625, dock at y=784 |
| `/exhibitions` focus board | 66 px under the bar when centred | clear at load and when centred |

Server engine use for exhibitions: zero. The browser never keeps a match alive: if every tab
closes the cycle continues from `exhibition_cycles`.

### Flakiness the first CI run exposed

Two merge-commit CI runs failed `Integration tests` while the identical branch commit had passed.
Both causes were in the *tests*, not the app.

1. The new "live board" assertions required `phase === 'live'` and `result === null`, but a board
   spends eight seconds in its result window between games, so a run could land inside it. The
   window is now branched on explicitly, and the result phase, the stopped clocks, the rollover
   into the next game and a restart mid-game are asserted deterministically with an injected
   clock (`new ExhibitionService(db, log, { now })`) instead of hoping to catch the window by
   timing. The `?after=` probe that used to sit there was ignored by the route; it is gone.
2. `ply` was compared against the payload's *top-level* `serverNow`, which is stamped after both
   boards and the inventory queries have run. Measured locally the gap is 1–15 ms (median 4); on
   a slower runner it is tens to hundreds of milliseconds, and with a move every ~1.1 s a move
   lands in it often enough to fail one run in ten. The comparison now uses the board's own
   `serverNow`, which is the instant its view was built, so it is exact.

CI also now republishes failing `not ok` blocks as check-run annotations, because the runner's
log is not reachable from this environment and the second failure was only identifiable that way.
