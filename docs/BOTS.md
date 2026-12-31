# Bots, exhibitions and the opening book

Three related features that all reuse what the app already had: the same board,
the same `chess.js` rules, the same sessions and profiles, the same vendored
Stockfish worker, and the same design system. Nothing here starts an engine on
the server, and nothing here can move money, rating, tournament entry or prizes.

- **Bot ladder** — twenty bots, levels 1–20, one crown per bot per player.
- **Bot exhibitions** — pre-played bot games replayed on one shared schedule,
  three time controls, always live.
- **Opening book** — anonymous opening statistics learned from finished human
  games, which stronger bots follow more closely.

## The ladder

| Piece | Where |
| --- | --- |
| Bot profiles, move choice, engine request | `shared/bots.ts` |
| Ladder, game start/finish, crown award | `server/bots/service.ts` |
| Browser game loop | `web/src/features/bots/useBotGame.ts` |
| Screens | `web/src/pages/BotsPage.tsx`, `web/src/pages/BotGamePage.tsx` |

### Levels, not ratings

Bots are presented as **levels 1–20**. Any number the interface shows about a
bot is a ladder position or a search depth, never a rating. The legacy practice
ladder in `web/src/features/engine/levels.ts` (eight levels with notional Elo
anchors, used only by `TrainPage.tsx`) is untouched: it is an analysis aid, not
a competitor, and folding the two ladders together would break both.

### How a bot chooses a move

1. The browser asks the **local** Stockfish worker for the top N candidate moves
   (`MultiPV` up to 6) at a **fixed depth and node count** from the profile, so
   two devices reach the same decision quality and a slow phone does not become
   a weaker opponent.
2. `selectBotMove` picks among those candidates with weights that depend on the
   bot's `sharpness`: a sharper bot concentrates on the best line, a blunter one
   spreads its choices.
3. Weak bots also carry a `slipChance`: with that probability the choice is made
   from the **worse half of its own shortlist**. A deliberate mistake is still a
   legal, engine-considered move — the bot misjudges, it does not hallucinate.
4. A mate for the mover always outranks any centipawn score, and walking into a
   mate is all but never chosen (see `candidateWeight`, which returns fixed
   extremes for mate lines rather than competing on the centipawn scale).
5. When the opening book has enough games for the position, a bot may play the
   book move instead; see below.

### Crowns

`POST /api/bots/games` opens a game row; `POST /api/bots/games/:id/finish` sends
the move list. The server replays it with the shared rules and decides:

- the move list must be legal from the first ply;
- the final position must be **terminal** (a game that stops mid-board is
  refused with a plain message, not silently called a draw);
- the result is from the player's side;
- a **win** inserts one crown (`bot_crowns` primary key `(user_id, bot_id)`), a
  draw or a loss inserts nothing, and replaying the same game returns
  `alreadyFinished` with no second crown.

`bot_games` and `bot_crowns` are the only tables a bot game writes. There is no
ledger entry, no rating history row, no tournament pairing, no prize. The
integration tests assert exactly that by comparing the wallet, rating,
games-played count and rating history before and after a crown.

Play is advisory on the client (no takebacks, no hints in a crown game) and
authoritative on the server (the game must have ended). A bot's moves are
produced in the player's own browser, so the server can verify the game but
never the opponent — which is precisely why a crown is a trophy and nothing
more.

## Exhibitions

| Piece | Where |
| --- | --- |
| Pool format and clocks | `shared/exhibitions.ts` |
| Generator (offline, dev-only) | `scripts/generate-exhibitions.ts` |
| Pool data | `server/seed/exhibitions.json`, compiled into `server/seed/exhibitions.generated.ts` |
| Scheduling | `server/bots/exhibitions.ts` |
| Screens | `web/src/components/ExhibitionBoard.tsx`, `web/src/pages/ExhibitionsPage.tsx` |
| Lobby strip | `web/src/pages/PlayPage.tsx` |

Games are played once, offline, by the developer tool, and stored as a list of
`{uci, ms}` moves with a duration. The server then answers one question — "what
is happening on each board right now?" — from those stored games and one shared
cycle row per time control. The client subtracts the thinking time of the side
to move from the server's anchor, so a board never runs ahead of the server and
every viewer sees the same position and the same clocks.

There is no player, no scrubber, no pause: an exhibition is a board that
happens to be running. When a game ends the result is shown for eight seconds
and the next game in the cycle takes the board. A game cannot repeat until every
game in its pool has been shown (a shuffled cycle, not an independent random
pick).

Current pool (`npm run exhibitions:generate`, 300 games):

| Control | Games | Duration range |
| --- | --- | --- |
| Bullet 1+0 | 100 | ~60 s |
| Blitz 3+2 | 100 | ~180 s + 2 s/move |
| Rapid 10+0 | 100 | ~600 s |

300 games total, **126 decisive (42 %)**, 14 of the 20 bots appearing. The first
generator pass was 17 % decisive; the chooser was tuned (mate bonus, repetition
avoidance, adjudication on a static evaluation at the move limit) because a hall
of draws is not worth watching. Everything is labelled **Bot exhibition** in the
interface — no bot game is ever presented as a human one.

## Opening book

| Piece | Where |
| --- | --- |
| Ingestion and lookup | `server/bots/archive.ts` |
| Tables | `server/db/migrations/028_opening_book.sql` |
| Maintenance hook | `server/services/maintenance.ts` (full pass) |
| Opt-out | Settings → Board & Play → **Game archive**, `GET/PATCH /api/me/privacy`, column `users.allow_game_archive` |

- Only the **first 16 plies** of a finished game are read, and only counts are
  kept: `opening_book` stores position, move, and games/wins/draws/losses **from
  the perspective of the side that played the move**.
- `game_archive` stores a salted hash of the game id (never the id), so a retried
  ingestion collides with exactly one row and a game is counted once.
- Excluded: games under an open fair-play review, games reviewed with a decision
  that is not a clean/no-action one, players under a fair-play restriction, and
  any player who turned the setting off.
- A move is only offered to a bot once **20 games** support it
  (`BOOK_MIN_GAMES`). Stronger bots weight the move's score more heavily;
  weaker ones lean on popularity, so the ladder does not all play the same
  twelve moves.
- Lookup is a primary-key hit on `(position_key, move_uci)` with an index on
  `(position_key, games DESC)`, cached for 30 seconds at the HTTP layer.
- A miss answers `{ move: null, source: 'none' }`. The bot then plays from the
  engine, exactly as before the book existed.

## Engine licence and what it means here

Stockfish is **GPL-3.0-or-later**, and we ship its WASM build in the browser
bundle. See `docs/THIRD_PARTY_LICENSES.md` and `docs/licenses/stockfish-GPL-3.0.txt`
for the notice that travels with the build; the app also links both from the
Licences page.

What that obliges us to do (and what it does not):

| Obligation | How it is met |
| --- | --- |
| Provide the licence text with the distributed engine | `docs/licenses/stockfish-GPL-3.0.txt`, linked from the Licences page |
| Provide the corresponding source | npm package `stockfish@19.0.1`, the WASM port `nmrugg/stockfish.js` and upstream `official-stockfish/Stockfish`, all named in `THIRD_PARTY_LICENSES.md`; the exact files are reproducible with `npm run vendor:engine` |
| State any modification | None. `scripts/vendor-engine.mjs` copies the distribution files byte for byte and adds nothing to them |
| Keep the engine's notices intact | The vendored file keeps its GPLv3 header and links |
| Not relicense the engine | The repository's MIT licence covers our code only; the engine and the piece sets are called out separately |

Two things that are *not* obligations here: GPLv3 is not AGPL, so serving the
engine to a browser over HTTP is distribution of the engine (covered above) and
does not require publishing our server code; and because nothing on the server
links against Stockfish, the engine's licence cannot reach `server/`.

## Server-side engine policy

`server/engine/service.ts` and `server/engine/analysis.ts` are untouched and
remain available for **analysis and fair play** only. Bot games, the ladder and
exhibitions never call them:

- a bot move is decided in the player's browser;
- an exhibition move was decided months earlier by the offline generator;
- the server verifies legality and terminal state with `chess.js`.

Loading states, failure states and retry are part of the bot screen: the engine
is only requested when a bot game actually starts, the worker is stopped when
the screen unmounts, and a failed start offers **Try again** rather than a dead
board.

## Measured strength

`scripts/bot-strength.ts` (dev-only) plays bot-vs-bot games in headless Chromium
through the shipped worker and the shipped `selectBotMove`, so it measures the
opponents players actually face:

```bash
npm run bots:strength -- --games 6 --pairs 2v6,6v10,10v14,14v18
```

Each pair is reported from the **stronger** bot's side; the script exits non-zero
if any pair scores 50 % or less. A run on 6 games per pair:

| Pair | Stronger bot's score |
| --- | --- |
| L6 vs L2 | 6–0 (100 %) |
| L10 vs L6 | 5–1 (83 %) |
| L14 vs L10 | 6–0 (100 %) |
| L18 vs L14 | 5–1 with one draw (92 %) |

22 of 24 games went to the higher level, and none of the four pairs went the
wrong way. That is a smoke test for monotonicity,
not a calibrated rating list — six games per pair cannot resolve a small edge,
and the harness says so. The first version of this table read the wrong way
round (it labelled the *lower* level "stronger" and so reported an inverted
ladder); the pair order is now normalised and the tool would have failed loudly
on that bug.
