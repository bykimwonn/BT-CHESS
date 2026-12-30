# Phase 1 — Architecture audit for the final master specification

Scope: everything the specification asks for, measured against what this repository
already does. **No application code has been changed.** This document is the map;
it ends with the questions that must be answered before any money moves.

Read against: branch `arena/26e048a6-bt-chess` at `a21401e`. Migrations 001–022,
90 integration tests, 260 unit tests, 190 UI tests, 79 browser, 21 e2e — all green
at the time of writing.

---

## 1. What already exists and must be reused, not rebuilt

| Capability | Where it lives | State | Decision |
| --- | --- | --- | --- |
| Authentication, sessions, CSRF, MFA | `server/auth/service.ts`, `auth/session.ts` | Complete; cookie sessions, CSRF, MFA, recovery | Reuse unchanged. No second auth. |
| Admin authorisation + step-up | `server/http/routes.ts` (`adminMiddleware`, `privileged`), `auth_sessions`, `admin_passkeys*` | Production mutations require a passkey approval token bound to the exact request | Reuse for every new admin action. |
| Game lifecycle (authoritative moves, clocks, draw/resign, abandonment, ratings) | `server/games/service.ts` (814 lines) | Complete; single authority for legality, clocks, results | Extend only. Berserk activation gate and tournament scoring hooks belong here. |
| Real-time transport | `server/games/realtime.ts`, Socket.IO in `server/index.ts`; `game_presence` | Full duplex on a Node server; **not available on the Vercel function** (`api/index.ts`) | Keep; tournament views must poll (they already do, 20 s). |
| Double-entry ledger | `server/finance/ledger.ts` | Complete: `ledger_transactions` + `ledger_entries`, per-currency system accounts, `idempotency_key` uniqueness, per-user `available`/`reserved` accounts, `reconcile()` for trial balance | **The only** ledger. All new money uses `postTransaction`. |
| Settlement | `server/finance/settlement.ts` | Deterministic `entriesFor`, one `settlements` row per game (`UNIQUE game_id`), blocked by open disputes, `settlement_corrections` for post-hoc fixes, `settlePending` retry sweep | Extend with a Berserk settlement keyed by `berserk:{gameId}`. |
| Stake reservation | `server/competition/service.ts` → `reserveStakes()` posts `available −stake / reserved +stake` for both players under `reservation:{challengeId}` | Complete and atomic; reservations are ledger balances, not a mutable counter | **Extend, do not replace.** Berserk adds a second reservation line only for the extra exposure. |
| Games' terms / agreement hashes | `competition_agreements`, `games.terms`, `games.terms_hash`, `quoteTerms` | Both players must accept a hash; terms validated again at settlement | Berserk consent is a second, separate agreement on the same game. |
| Payments: EcoCash / InnBucks manual rails, cash agents, deposits, withdrawals | `server/payments/{service,manual}.ts`, `server/cash/service.ts`, `deposit_requests`, `withdrawal_requests`, `payment_provider_events` | Complete; admin confirmation, provider events, limits | Sponsor money must land through the **existing** deposit rails or a recorded manual transfer — never a typed amount. |
| Fair play (screen + enforce + appeal-less status) | `server/fairplay/{model,automation,signals,service,store}.ts`, migrations 021–022 | Live: per-account scoring, `player_fair_play_state`, payout holds via `match_reviews`, `restricted` blocks staked play only | Extend. One fair-play service; prizes consult it. |
| Tournaments (free only) | `server/tournament/service.ts`, `tournaments` / `tournament_entries` / `tournament_pairings`, `TournamentsPage.tsx` | Registration → pair → play → standings; score-group pairing with repeat avoidance; bye = +2 points; points written by `games/service.ts` on finish | Reuse the tables and the join/start/pair journey; replace the pairing/scoring core, add format/money. |
| Admin tools + audit | `server/admin/service.ts`, `admin_actions`, `audit_events`, `AdminPage.tsx` | Users, games, disputes, fair play, ledger, reconciliation, payouts, KYC, system | Extend with tournament, sponsor, prize, ID and fraud sections. |
| Notifications + email | `services/audit.ts` (`notify`), `notifications` table, `services/mailer.ts`, `email-templates.ts` | In-app notifications and SMTP/provider email | Reuse. No second notification system. |
| KYC (age / identity / jurisdiction) | `server/kyc/*`, `kyc_sessions`, `DIDIT_*` env | Vendor-driven verification; `identity_verified` boolean on `profiles` | **Reuse the flags**, add National ID capture as a separate, narrower gate. |
| Ratings | `server/games/service.ts` (`updateRatings`), migration 004, `rating_history` | FIDE-style, per category | Untouched. |
| Config / flags / compliance gating | `server/config/env.ts`, `config/compliance.ts`, `config/preflight.ts` | Boolean env flags, operating mode gating, activation file, preflight for go-live | Add exactly two tournament money flags here, default false. |
| Migrations | `server/db/migrate.ts`, run at boot in `server/index.ts` | Forward-only, checksummed | New files from `023`. Never edit an applied migration. |
| Design system | `web/src/index.css` classes (`.card`, `.pill`, `.btn`), `components/*`, pages | Dark mobile-first, consistent | Extend; no new visual language. |

## 2. Gaps against the specification

1. **No tournament money of any kind.** No sponsor, prize, pool or payout records; `tournaments.mode` today means ledger mode (`free|test|real`), not *staked*.
2. **No Money Berserk anywhere.** Zero occurrences in code, schema, tests or docs. Both the financial table and the "non-financial Berserk effects already defined" must be supplied (see Q2).
3. **No prize state machine**, no `pending_fair_play`, no redistribution, no 7-day alerting.
4. **No sponsor funding verification**: nothing prevents an admin from typing a number and calling it money.
5. **No arena format, no streak scoring, no tie-breakers, no colour history, no configurable bye value, no round-completion guard beyond "all games finished".**
6. **No $2.00 eligibility threshold** and no low-balance pause/rejoin: today only `available >= stake` is checked at challenge time.
7. **No National ID capture.** KYC is a vendor boolean; there is no image store, no HMAC, no deletion job.
8. **No fraud/smurf layer.** `fairplay/automation.ts` detects a shared browser as *cheat corroboration*; nothing scores multi-accounting across a tournament for a prize decision.
9. **No appeal workflow.** A player sees `clear|watch|restricted` and nothing else.

## 3. Files that must change, and why

| File | Change | Requirement |
| --- | --- | --- |
| `shared/contracts.ts` | `TournamentFormat`, `TournamentMode`, sponsor/prize views, `BerserkConsent`, prize states, extend `WalletView` with `heldPrizeCents` | Parts 4, 5, 7 |
| `shared/validation.ts` | Tournament create/patch schema (format, mode, isSponsored, sponsorTotalCents, allowBerserk, stakeCents, minEntryCents, prize structure), consent + activation schemas | Parts 3, 4 |
| `server/config/env.ts` | `TOURNAMENT_STAKED_ENABLED` (false), `TOURNAMENT_SPONSORED_ENABLED` (false), `ID_HASH_SECRET`, object-storage config | Parts 0, 8 |
| `server/db/migrations/023+` | See §5 | Parts 3–9 |
| `server/competition/service.ts` | Berserk consent record per player per game; reserve the **additional** exposure only; activation checked server-side before the actor's first move | Part 3 |
| `server/finance/settlement.ts` | `entriesForBerserk(terms, result, activated[] )`, idempotent under `berserk:{gameId}`, `releaseReservation` balance | Part 3.3 |
| `server/games/service.ts` | Berserk activation gate; tournament scoring by format (arena streak vs Swiss); prize eligibility hook after fair-play screening; abandonment must not charge | Parts 3.2, 5.3, 7 |
| `server/tournament/service.ts` | Format/mode/sponsor fields; arena lifecycle; Swiss rounds with colour history and tie-breakers; byes that never charge; recovery | Parts 4, 5 |
| `server/tournament/*` (new modules) | Pairing engines, prize state machine, sponsor funding, reconciliation | Parts 4, 5, 7 |
| `server/admin/service.ts` | Prize pool builder, sponsor confirmation, ID review, fraud cards, tournament reconciliation | Parts 4.2, 7.4, 8.4, 9.2 |
| `server/http/routes.ts` | Player endpoints (register, consent, berserk, prizes, appeal) and admin endpoints, all behind existing middleware | Parts 3–9 |
| `server/fairplay/service.ts` | Tournament context in screening; appeal open/review; prize hold ↔ `pending_fair_play` | Parts 7.2, 10 |
| `web/src/pages/{TournamentsPage,WalletPage,ProfilePage,AdminPage}.tsx` | Formats, prize tables, held/pending labels, verification, admin sections | Parts 2, 5, 7, 8, 9 |
| `web/src/components/CreateGameCard.tsx` | Berserk consent toggle with the full payout table, default OFF | Part 3.1 |
| `docs/*` | API, ARCHITECTURE, ACCEPTANCE (the "tournaments create no ledger entries" invariant is being deliberately superseded), FAIR-PLAY, KYC, GO-LIVE | Part 0 |

## 4. New files that are genuinely necessary

Only where existing modules would otherwise grow a second responsibility:

- `server/tournament/pairing.ts` — pure, deterministic Swiss/arena pairers (unit-testable without a database).
- `server/tournament/scoring.ts` — one function per format, called from `games/service.ts`.
- `server/tournament/prizes.ts` — the state machine and transition enforcement.
- `server/tournament/sponsor.ts` — funding, locking, cancellation return.
- `server/finance/reservations.ts` — expiry sweep and controlled recovery for orphaned reservations (settlement stays where it is).
- `server/kyc/nationalId.ts` — normalise + HMAC + duplicate check; `server/kyc/idStorage.ts` — private object storage adapter with deletion.
- `server/fraud/service.ts` — evidence collection and confidence levels.
- Tests: `tests/unit/{pairing,berserk-settlement,prize-machine,national-id}.test.ts`, `tests/integration/{tournament-money,tournament-arena,identity-verification,fraud-flags}.test.ts`.

## 5. Database changes (new migration files, forward-only)

**023_tournament_config.sql** — `tournaments` gains `format` (`arena|swiss`), `mode` semantics split so money lives in `is_sponsored`/`stake_cents`/`min_entry_cents`/`allow_berserk`, `sponsor_total_cents`, `round_seconds` (arena), `total_rounds` (swiss), `bye_points`, `berserk_enabled`. Backfill existing rows as free, unsponsored, swiss.

**024_tournament_money.sql** — `sponsorship_funds` (sponsor identity, source, amount, currency, reference, confirmed_by, confirmed_at, status `pending|confirmed|locked|returned`), `prize_pools` + `prize_allocations` (position, kind `percent|fixed`, value, computed cents, `CHECK` total = pool), `tournament_prizes` (winner state machine, `UNIQUE(tournament_id, user_id, position)`, `CHECK status IN (...)`, `state_changed_by/at`).

**025_berserk.sql** — `game_berserk` (`game_id`, `user_id`, `consented_at`, `activated_at`, `UNIQUE(game_id, user_id)`), plus `challenges.allow_berserk` / `terms->'berserk'`.

**026_identity_national_id.sql** — `national_id_verifications` (`user_id`, `id_hash` `UNIQUE`, `storage_key`, `status`, `reviewed_by`, `reviewed_at`, `image_deleted_at`), partial unique index for one hash per account, and a constraint that a hash cannot be linked to two accounts.

**027_fraud.sql** — `fraud_flags` (`tournament_id`, `user_id`, `categories jsonb`, `confidence`, `evidence jsonb`, `status`, `decision`, `decided_by`), `fraud_evidence` links to games.

**028_tournament_rounds.sql** — `tournament_rounds` (round, opens/closes), `tournament_colours` (colour history per player), `tournament_byes`, `tournament_tiebreaks` cached per entry.

Every money table carries: an idempotency/reference column, `created_by`, and a reason field. No column stores a National ID number.

## 6. Dependencies between the work

```
contracts + validation
        │
        ├── 023 config ─→ tournament/service (formats) ─→ pairing + scoring ─→ rounds
        │                                          │
        ├── 025 berserk ─→ competition (consent) ──┼─→ settlement (extra entries)
        │                                          │
        └── 024 money ─→ sponsor funding ─→ prize pool builder ─→ prize state machine
                                                                     │
                                             ┌───────────────────────┴──────────┐
                                    fair play (hold/release)            fraud flags
                                                                     │
                                                                reconciliation + admin UI
```

Order forced by dependencies: contracts → schema → berserk (Phase 2) → tournament
engine (Phase 3) → identity/fraud/fair-play hooks (Phase 4) → UI (Phase 5).

## 7. Security, financial and platform conflicts

1. **Serverless filesystem is not durable.** Vercel functions can only write `/tmp`. National ID images therefore cannot use "private storage" on disk — they need an object store with a private bucket (Supabase Storage is already connected to this workspace, S3 is the alternative). This changes §8.1's implementation, not its intent.
2. **No background jobs.** The 7-day unresolved-prize alert and reservation-expiry sweep need either a Vercel cron entry or a lazy sweep on admin load. Nothing in the repo schedules work today.
3. **Socket.IO is not available on the deployment.** Arena leaderboards must poll; the existing tournament page already polls every 20 s, so the UI pattern is settled.
4. **`docs/ACCEPTANCE.md` states "tournaments create no ledger entries".** The specification deliberately changes that. The acceptance document and `tests/integration/international-modes.test.ts` must be updated *in the same commit* that introduces tournament money, or the suite will encode two contradictory truths.
5. **Two hold mechanisms.** Fair play holds payouts through `match_reviews`; prizes add `pending_fair_play`. Left as-is, an account could be held twice and released once. The prize machine must read fair-play state and close both, or the review must own the prize row. This is a design decision, not a detail.
6. **Tournament games currently bypass terms.** `tournament/service.ts` creates games with `mode: 'free'` and no `terms`, so no money is reserved and `settleInTransaction` returns `skipped`. Staked tournament games must go through the same terms/agreement path as challenges, or the escrow is fiction.
7. **Points are written from the game service.** Arena streak bonuses change that write. It must stay idempotent when a finish is retried (`game.finished` can be replayed by the retry sweep).
8. **Admin step-up applies to every production mutation.** Sponsor confirmation and prize release will need passkey approval; tests run non-production where step-up is bypassed, so the production path needs an explicit test.
9. **KYC already means something.** `identity_verified` comes from a vendor. National ID verification is a second notion of "verified"; the specification must say which one gates prizes (§8 says money tournaments only) and what happens when they disagree.
10. **Two flags, off by default.** Staked and sponsored tournaments each need a server-side flag, and the API must refuse to create either when the flag is off — including for administrators.

## 8. Existing features at risk (regression list)

Free chess, rated chess, casual games, puzzles, bot/engine practice, profiles and
history, EcoCash and InnBucks deposits, manual withdrawals, cash agents, disputes,
fair-play automation, existing free tournaments, admin tools, boot/migration checks,
and the 90 + 260 + 190 + 79 + 21 tests that cover them.

Mitigation: every phase lands with its own tests, and Phase 6 re-runs the lot.

## 9. Proposed implementation sequence

**Phase 2 — Financial integrity.** Contracts → migration 025 (berserk) → consent +
activation → reservation extension → `entriesForBerserk` → tests (unit table test
for all six rows of §3.3, integration double-submit, retry, abandonment).
Gate: `TOURNAMENT_STAKED_ENABLED` untouched; berserk is available only on staked
games, which are already gated by operating mode.

**Phase 3 — Tournament engine.** Migration 023/028 → pure pairers → arena lifecycle
→ Swiss rounds, colours, byes, tie-breaks → staked/sponsored flags → tests.

**Phase 4 — Identity, fraud, fair play.** Migration 024/026/027 → sponsor funding →
prize machine → National ID (storage + HMAC + review + deletion) → fraud evidence →
fair-play prize integration → appeals → tests.

**Phase 5 — Experience.** Prize builder, tournament pages, wallet labels, profile
verification, admin sections, notifications → UI tests.

**Phase 6 — Regression.** Full suite, typecheck, migration replay from empty,
preflight, security review, final report.

## 10. Questions that must be answered before Phase 2

The specification says not to guess how money moves. These are the places where it
cannot be followed literally without inventing something:

1. **The document is truncated.** It ends mid-sentence at Part 10 ("Performance
   compared with the player's rating"). Please send Parts 10 onward — I will not
   guess the remaining requirements.
2. **The "existing original tournament specification" is not in this repository.**
   There is no document defining arena scoring, streak bonuses, bye value, or the
   "non-financial Berserk effects". Current code awards 2 for a win, 1 for a draw,
   2 for a bye. If the original rules exist, please provide them; otherwise I will
   use Lichess-standard arena scoring (2/1/0, +1 per consecutive win from the
   second, bye = 1) and state it in the plan.
3. **Berserk reservation amount.** With the §3.3 table, a player's maximum extra
   loss is 30¢ (opponent activated and won) and 10¢ (self activated and lost).
   Confirming the safe reservation is **30¢ extra per player when both consent =
   60¢ per game, released unused**. Is that correct, or should each side reserve
   only what their own activation can cost them?
4. **The $2.00 threshold.** It does not exist today. Confirm it means *minimum
   available balance required to register and to keep playing a tournament* (not a
   fee), and whether it applies to all four configurations or only money ones.
5. **Where does sponsor money come from?** Options: (a) an approved inbound
   transfer recorded by a finance administrator against a new `sponsor` system
   account, with a bank/mobile-money reference; (b) the existing deposit rails with
   a sponsor reference. Also: in the current operating mode the platform is in test
   credits — should sponsored pools be real money, or test credits until go-live?
6. **National ID storage.** Supabase Storage (private bucket, signed URLs) or
   another provider? And confirm the retention rule: hash kept, image destroyed on
   decision — including any backup copy.
7. **Prize policy authority.** §7.3's defaults (down the standings, then back to the
   sponsor) are not contradicted by any existing document, so I will treat them as
   authoritative unless you say otherwise.
8. **Staked tournaments: per-game escrow or tournament entry pool?** §4.1 says
   registration is $0 in all four configurations, which implies each game's stake is
   escrowed per game (consistent with §3.2). Confirm that reading.

---

## Implementation status (phases 2–5)

Delivered on branch `arena/26e048a6-bt-chess`; see `docs/TOURNAMENT-MONEY.md` for the
full record, the eight chosen defaults and the operations notes.

| Phase | What landed | Gate |
| --- | --- | --- |
| 2 — financial integrity | Migration `023`, sponsor pool account `…0006`, `server/tournament/{money,prizes,scoring}.ts`, `server/finance/berserk.ts`, sponsor record→confirm→lock, exact-cent pools, prize lifecycle, reconciliation and alerts | `tests/unit/tournament-money.test.ts`, `tests/integration/tournament-money.test.ts` (whole-ledger zero-sum, duplicate-payment, cancellation refund) |
| 3 — tournament engine | Arena and Swiss pairing, Buchholz/Sonneborn-Berger tie-breaks, byes, streak scoring, idempotent result capture, per-board escrow for staked events, director start/pair/finish/cancel | Pairing, scoring and staked-board integration tests |
| 4 — identity, fraud, fair play | National ID service with HMAC hashing, byte-sniffed uploads, private storage, delete-on-decision, unique-document index; fraud scanning with evidence cards and human decisions | ID hashing/sniffing unit tests, fraud integration test, existing fair-play suites unchanged |
| 5 — player and admin experience | Tournament page (money panel, prize states, eligibility, director controls, Berserk opt-in), Berserk board panel, National ID card on the profile, admin Tournament money + National ID tabs, quote/accept consent on challenges | `npm run test:ui` (190), `npm run build:web` |
| 6 — regression | `npm run typecheck`, `test:unit` 273, `test:integration` 99, `test:ui` 190, `test:deploy` all green | — |

Both money shapes remain behind separate server-side flags, off by default, and a test
asserts a deployment cannot create either by accident.
