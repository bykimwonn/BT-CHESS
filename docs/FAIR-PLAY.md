# Fair play

Chess is only worth stakes if the result means something. This document says how
UniChess screens games, what the system settles on its own, what still needs a
person, and what it deliberately does not do.

## Why it changed

Phase 1 asked an administrator to read every staked game that raised a signal. That
does not scale — a person cannot watch every match — and it is not what the large
platforms do. Both of them publish the shape of the answer:

- **Chess.com** says its Fair Play system weighs more than a hundred gameplay
  factors, that around **85% of closures are fully automatic**, and that humans
  take the cases that are less clear or involve titled players. It is explicit that
  its Accuracy score is *not* cheat detection.
- **Lichess** runs two models: **Irwin**, which evaluates a player's moves with
  Stockfish and feeds move quality, move time, board features and branching into a
  network, and **Kaladin**, which works from aggregated player statistics rather
  than a fresh engine pass. Blatant cases are marked automatically; borderline
  cases go to moderators; every appeal is read by a person. Lichess also places
  detected accounts in a separate pool instead of telling them immediately.

The research literature and the platforms agree on the mechanics: compare the moves
with an engine, weight by **how hard the move was to find**, compare against **what
a player of that rating would do**, use **move timing** and **focus** as independent
signals, look at the **account's history** rather than one game, and only act when
several independent signals agree.

That is what this module now does.

## How a game is scored

For each player, after the opening (ply 12), in every position that was not forced:

1. **Difficulty** — how many moves were legal, and how far the engine's second
   choice fell behind its first. A quiet move that is the only one keeping the
   advantage is hard; a recapture in a position with two legal moves is not.
2. **Expected match probability** — the chance a human of that rating finds the
   engine's first choice *in that position*. It rises with rating and falls with
   difficulty. A sub-second answer to a hard position is discounted, because that
   is not how people think.
3. **Evidence per move** — a log-likelihood ratio, in bits, between "a human of
   this rating" and "someone reading an engine": matching a move the player would
   rarely find is positive, missing a move they would almost always find is
   negative. Honest accounts therefore drift *down* over time, which is what stops
   a long account from slowly accumulating suspicion from noise.
4. **Critical positions** — the hardest, most open positions are scored and tested
   separately, because selective help hides in exactly those moments.

The account's whole history (last 40 staked games) is then aggregated. Two tests
are applied to the aggregate: the **bits per move** (how engine-like) and a
**z-score on the match count** against the expected-match curve (how surprising).
Both matter: a long account can drift to a modest total with nothing unusual about
it, and a short one can look loud by luck.

### Independent signals

| Signal | What it sees | Used as |
| --- | --- | --- |
| Timing | Moves answered at a flat cadence, or instantly in hard positions | corroboration |
| Focus | Tab/blur switches concentrated on the player's own turn (Phase 1) | corroboration |
| Sandbagging | Quick losses to much weaker opponents, in runs, with stakes on the line | review on its own |
| Collusion | The same two accounts settling stakes in one direction, repeatedly | review on its own |
| Shared device | Two accounts used from the same browser and network that then play each other | corroboration |
| New account | A few-day-old account winning staked games far above its rating | corroboration |

## What the system does by itself

| Tier | Reached when | Consequence |
| --- | --- | --- |
| `none` | nothing unusual | none |
| `monitor` | mild evidence over a real sample | none visible; the account is watched |
| `review` | strong evidence, or sandbagging/collusion | staked payouts on that account are held; the case is in the operator queue |
| `restrict` | strong evidence **plus** an independent signal, or evidence beyond the range honest play reaches | staked play is paused and payouts are held until a person decides |

`restrict` never depends on a shared device or a new account alone — households
share devices and juniors improve fast. Those two hold the money and route the
case; only assistance signals or stake farming pause play.

Free games, puzzles, bot practice and analysis are **never** affected. An innocent
player who is paused can keep playing chess while the case is settled.

Nothing is confiscated, no rating is removed, and no account is closed
automatically. Results already settled stay settled; the hold applies to what has
not been paid yet.

## What still needs a person

- Every `review` and `restrict` decision can be overruled from
  **Admin → Fair play → Account screening** ("Clear account", "Keep watching",
  "Pause staked play"). The decision, the administrator and the note are audited.
- Appeals: a player can ask support to look again; `/api/me/fair-play` tells them
  where their account stands without exposing the evidence.
- Clearing an account closes the holds the automation opened for it, so payouts
  resume immediately.

## Endpoints

| Endpoint | Who | What |
| --- | --- | --- |
| `GET /api/me/fair-play` | player | own status only: `clear` / `watch` / `restricted` |
| `POST /api/games/:id/fair-play/telemetry` | player | phased focus telemetry |
| `POST /api/games/:id/report` | player | report a finished game |
| `GET /api/admin/fair-play/players` | admin | the account queue, worst first |
| `POST /api/admin/fair-play/players/:userId/decision` | admin | `clear` / `watch` / `restrict`, audited |
| `POST /api/admin/fair-play/:gameId/review` | admin | re-score one game on demand |

## Loopholes this closes

- *"A human reviews every game"* — no they don't; the model does, and a person sees
  only the cases that need judgement.
- *"I'll only consult it in the hard positions"* — critical positions are scored
  separately, at a lower threshold than the game average.
- *"One good game proves nothing"* — true, and the system is built that way: a
  single game cannot restrict an account.
- *"I'll answer instantly so my clock looks normal"* — an instant answer to a hard
  position is discounted, and counted separately as `instant-critical`.
- *"I'll dump rating to meet weaker opponents"* — sandbagging is a tier of its own.
- *"We'll just pay each other"* — repeated one-way staked results between two
  accounts, and two accounts on one browser, are both signals.
- *"I'll play on a fresh account"* — new-account performance corroborates; it is
  never the verdict.

## Tuning

Thresholds live in `server/fairplay/model.ts` and are all expressed per screened
move, not per game:

```
MONITOR_AVG_BITS 0.15   REVIEW_AVG_BITS 0.35
RESTRICT_AVG_BITS 0.55  RESTRICT_AVG_BITS_UNCORROBORATED 0.75
EXTREME_Z 7  REVIEW_Z 3.5  MONITOR_Z 2
MIN_PLIES 24 / 40 / 80
```

The unit tests pin the calibration with simulated players: honest accounts at 900,
1400, 1900 and 2400 ratings drift negative and never leave `none`; a full-engine
game is loud but only reaches `review` on its own; sustained engine play reaches
`restrict`; selective help shows up in the critical subset.

Tune in this order: watch the false-positive rate on real accounts first, and only
then lower a threshold. Bump `MODEL_VERSION` whenever the arithmetic changes — it
is stored with every screening.

## Limitations, stated plainly

- **No model proves intent.** Every tier is evidence, not a verdict, which is why a
  person can always clear an account and the log keeps the trail.
- **Bullet is noisy.** Very fast games give the sampler little to work with; the
  model needs a real sample before it says anything.
- **The engine must be available.** If Stockfish is disabled or a game cannot be
  read, nothing is concluded — silence is not evidence.
- **Selective, low-dose help is the hardest case** in chess, on every platform. It
  takes many games, which is exactly why the system accumulates across the account
  and why the payouts on a suspicious account are held rather than paid instantly.
- **Not automated:** rating refunds for opponents, account closure, or confiscation
  of settled funds. Those stay human decisions, with the audit trail behind them.
