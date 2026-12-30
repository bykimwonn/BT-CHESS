# Tournaments with prizes, Money Berserk, identity and fraud review

This document records what was built for phases 2–5 of the master specification, the
defaults that were chosen where the specification left a choice, and how to turn any
of it on. It is the companion to `docs/SPEC-AUDIT.md`, which describes what existed
before any of this.

Nothing here replaces an existing system:

| Need | Existing system reused | Not built |
| --- | --- | --- |
| Balances, holds, payouts | `wallet_accounts`, `ledger_transactions`, `ledger_entries`, `LedgerService.postTransaction` | a second wallet or ledger |
| Staked games | `games.terms`, `terms_hash`, `settlements`, `SettlementService` | a tournament-only settlement engine |
| Pairing and results | `games` as the sole authority, `tournament_entries.points`, `tournament_pairings` | a second engine |
| Fair play | `server/fairplay/*`, `player_fair_play_state` | a second fair-play service |
| Identity | `users.identity_verified`, `server/kyc/*` | a second identity system |
| Notifications | `notify()` from `server/services/audit.ts` | new notification plumbing |

## What is behind a flag

| Flag | Default | Effect when off |
| --- | --- | --- |
| `TOURNAMENT_STAKED_ENABLED` | **off** | Creating or joining a tournament with `stakeCents > 0` is refused with `403`. |
| `TOURNAMENT_SPONSORED_ENABLED` | **off** | Creating a sponsored tournament is refused with `403`. |

Free tournaments — the ones that existed before this work — are unaffected by both
flags and still create no ledger entries. `tests/integration/international-modes.test.ts`
asserts that, and `tests/integration/tournament-money-defaults.test.ts` asserts that a
deployment cannot create either money shape by accident.

`GET /api/tournaments` returns `capabilities: { staked, sponsored }` so the interface
never offers a form the server will refuse.

## Formats and scoring

| Format | Pairing | Points | End |
| --- | --- | --- | --- |
| Arena | Score groups, repeat opponents only when unavoidable | Win 2, draw 1, loss 0, **+1 for each consecutive win from the second** (capped at +3) | Director finishes |
| Swiss | Score groups, no rematches while an alternative exists, colours balanced | Win 2, draw 1, loss 0 | After `totalRounds`, or the director finishes |

Tie-breaks are computed from pairings, never stored: **Buchholz**, then
**Sonneborn-Berger**, then rating. A bye is worth `byePoints` (default 2) and charges
nothing; it goes to the lowest-scoring player who has not already had one.

Scoring is applied by `server/tournament/scoring.ts`, which flips
`tournament_pairings.result` from `NULL` in the same statement that awards points. A
retried finish, a duplicate socket event or a settlement sweep therefore cannot score a
game twice — a hazard that existed in the pre-existing code and is now closed.

## Money shapes

### Staked

- Registration is **free** in every configuration. The board is what escrows.
- Each game reserves `stakeCents` from each player through the ordinary
  `stake_reservation` journal, with the same `terms` and `termsHash` a challenge uses.
- Settlement runs through `SettlementService` exactly once (`UNIQUE(settlements.game_id)`).
- A player whose available balance cannot cover the next board is **paused, not
  charged**: they keep their points, the round is paired without them, and they are
  notified.

### Sponsored

- Players never stake anything; the prize pool is sponsor money.
- Finance-admin records the inbound transfer with its bank or wallet **reference**
  (`POST /api/admin/tournaments/:id/sponsor-funds`). Recording creates a pending claim
  and **no** ledger entry.
- Confirming posts a balanced `sponsor_funding` journal (external → sponsor pool).
- Locking fails if confirmed money is below what the listing advertises, so an
  advertised pool can never be paid from player stakes.
- Prize splits must add up exactly (largest-remainder to the cent). The split is
  validated when the tournament is created, not at payout time.
- Cancelling returns confirmed money to the sponsor, recorded as `sponsor_return`.

### Prize lifecycle

`pending → eligible → paid`, with `pending_fair_play` as a hold and
`disqualified → redistributed | returned`. On finish, a clean finisher's prize is
`eligible`; a player under fair-play review starts `pending_fair_play` so the money is
visibly held. A disqualification moves the prize **down the standings**, never to the
platform; if nobody is left, it returns to the sponsor.

## Money Berserk

- **Consent is mutual and separate from activation.** Both players must agree before
  the option exists at all (tournament registration opt-in, or the challenge's
  `allowBerserk` plus `berserkConsent` at accept).
- Activation is each player's own act and must happen before their first move. The
  server checks the move table; the browser is not trusted.
- The reserve is **30¢ per consenting player**, held at game start with the stake — the
  stake is never reserved twice, and only the *additional* exposure is added.
- The published table is the whole table:

| Case | Payer → payee | Cents |
| --- | --- | --- |
| Nobody activates | — | 0 |
| Only you activate, you win | opponent → you | 30 |
| Only you activate, draw | opponent → you | 5 |
| Only you activate, you lose | you → opponent | 10 |
| Both activate, a winner | loser → winner | 30 |
| Both activate, draw | — | 0 |
| Void game | — | 0 |

- Settlement is its own journal (`berserk_settlement`, key `berserk:<gameId>`) posted
  after the stake. It releases **the whole reserve** and returns whatever was not owed,
  so the reserved account is left exactly where it started and the lines always sum to
  zero. A failure of one journal cannot corrupt the other.

## National ID verification

- Required only for tournaments with prizes. Free chess, rated games, puzzles and bot
  practice never ask for it.
- The number is normalised (case, spaces, dashes) and hashed with HMAC-SHA256 using
  `ID_HASH_SECRET`. The raw number is never written. The hash is **unique**, so one
  document cannot open two accounts — enforced by the database, not by a read-then-write
  check.
- The image is identified by its bytes (JPEG, PNG, WebP; 4 MB cap); a PDF, a ZIP or an
  executable is refused whatever it claims to be.
- Production storage is a private Supabase Storage bucket (`SUPABASE_URL`,
  `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ID_BUCKET`). Without it, uploads **fail closed**
  in production and use a temporary directory in development.
- Approving or rejecting **deletes the image** and records the deletion. Administrators
  open an image through a five-minute signed link.

## Fraud review

Patterns, not verdicts. `POST /api/admin/tournaments/:id/fraud-scan` files one card per
player per tournament with evidence and a confidence level:

| Signal | Weight | Corroborating |
| --- | --- | --- |
| Same payout destination (mobile money number) | 30 | yes |
| Same network **and** browser | 25 | yes |
| Similar email (Gmail dots and plus tags normalised) | 20 | yes |
| Repeated short resignations (≤ 8 plies, twice or more) | 15 | yes |
| Same network only | 10 | no |
| New account (≤ 14 days) | 10 | no |
| Repeated opponent | 10 | no |

`high` needs 60 points **and** a corroborating signal. A `high` card holds the player's
prize as `pending_fair_play`. An administrator decides `approve-release`, `dismiss` or
`disqualify` with a written reason; a decided card is never silently reopened by a later
scan.

## Operations

- **No scheduler exists** on the serverless deployment, so deadlines are computed on
  demand. `GET /api/admin/tournaments/:id/money` returns `alerts`: prize holds older
  than seven days, sponsor transfers recorded but unconfirmed after 24 hours, and
  finished boards still holding reserved money.
- `reconcile()` derives every figure from ledger rows and reports discrepancies rather
  than trusting cached totals. Every journal must net to zero across the whole ledger.
- Every tournament, prize, identity and fraud action writes an audit record. Money
  decisions in the admin interface go through the existing confirm + written-reason
  gate.

## Defaults chosen (and why)

The specification allowed a choice on these; each is implemented one way and tested.

1. **30¢ per-side Berserk reserve** — it is the maximum either side can lose, so the
   reserve covers the worst case and consent is never under-collateralised.
2. **Sponsor money via record → confirm → lock** — there is no new deposit rail; the
   money is already held when it is confirmed, so no player money can ever back a prize.
3. **Prizes down the standings, then back to the sponsor** — an unclaimed or
   disqualified prize never becomes platform revenue.
4. **Registration free; per-board escrow for staked events** — matches the existing
   staked-game flow and keeps the "$2.00" figure an eligibility rule, not a charge.
5. **$2.00 minimum available balance, staked events only** — the threshold exists so a
   player can cover the boards they are paired into. Sponsored events ask for nothing.
6. **Identity images in private object storage, hash retained, image deleted on
   decision** — minimum data, maximum fraud resistance.
7. **Arena 2/1/0 with +1 per consecutive win from the second; bye = 2 points; Swiss
   tie-breaks Buchholz then Sonneborn-Berger** — Lichess-standard arena rules, which is
   what players already expect.
8. **Berserk available only where money is at stake**, and only with mutual consent —
   a side bet needs a stake, and no player is charged for a choice they did not make.

## Tests

- `tests/unit/tournament-money.test.ts` — the Berserk table and journal, exact-cent
  prize splits, state transitions, Swiss pairing and byes, arena scoring, tie-breaks,
  ID normalisation and hashing, image sniffing, email normalisation, confidence bands.
- `tests/integration/tournament-money.test.ts` — sponsored money in and prizes out
  (with a whole-ledger zero-sum check and a duplicate-payment check), staked per-board
  escrow through the real settlement path, the eligibility message, cancellation and
  refund, Berserk consent/activation/settlement, and a fraud card with a decision.
- `tests/integration/tournament-money-defaults.test.ts` — both flags off, the sponsor
  pool account, and the migrated tables and constraints.
- `tests/integration/international-modes.test.ts` — free tournaments still create no
  ledger entries, and a staked tournament is refused while the flag is off.
