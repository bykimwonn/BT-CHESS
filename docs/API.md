# API summary

All endpoints are under `/api`. Cookies are first-party and state-changing requests require the `X-CSRF-Token` header equal to the `rs_csrf` cookie and an allowed `Origin`. Admin endpoints additionally require `role=admin`. In production, every state-changing admin request (including withdrawals, deposits, password changes and account removal) requires a fresh WebAuthn passkey approval bound to the exact method, route and body via `X-Admin-Approval`. Admin passkey setup requires the current password and verified admin email. A platform authenticator may use fingerprint, face unlock or device PIN according to the device/browser. The one exception is the bootstrapped administrator's first password rotation: with a temporary password and no device enrolled the prompt cannot be satisfied, so `/auth/change-password` is allowed once without an approval token; after the first rotation, and once any device is enrolled, the step-up applies again.

Device management: `GET /admin/passkeys` lists the administrator's credentials (label, fingerprint tail, enrolment and last-use timestamps), `POST /admin/passkeys/:credentialId/label` renames one (`{ label }`, 1–60 chars), and `POST /admin/passkeys/:credentialId/revoke` removes one (`{ password }` — the current password, not just the session). Renaming and removing are audited as `admin_passkey.relabelled` / `admin_passkey.revoked`; removal also clears any unspent approval tokens for that administrator. Registering an authenticator that is already enrolled returns `409` rather than a silent no-op.

## Errors

Errors use one envelope: `{"error": {"code": "...", "message": "...", ...}}`. `message` is written to be shown to the player directly.

Validation failures (`400`, code `validation_error`) also include the problem per field, so a form can highlight the exact input instead of showing a generic failure:

```json
{
  "error": {
    "code": "validation_error",
    "message": "Password: Include an uppercase letter",
    "fields": { "password": "Include an uppercase letter" },
    "detail": [{ "path": ["password"], "message": "Include an uppercase letter" }]
  }
}
```

`fields` is keyed by request field name and holds only the first problem per field; `detail` holds every issue for programmatic use. Other notable codes: `conflict` (email or username taken), `unauthorized`, `forbidden`, `csrf_failed`, `rate_limited`, `mfa_required`, `not_found`, `payment_provider_error`.

## Public

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | Database and process health |
| GET | `/status` | Platform mode, fee, compliance blockers, provider and engine health |
| GET | `/payments/providers` | Provider health and official documentation links |
| POST | `/payments/webhook/:provider` | Raw provider callback; signature/hash validated by adapter |
| POST | `/auth/register`, `/auth/login`, `/auth/forgot`, `/auth/reset`, `/auth/verify-email` | Account lifecycle |
| POST | `/auth/age-verification` | Signed 18+ provider integration point |
| POST | `/auth/kyc/session` | Start a hosted age/identity verification session (503 when no provider is configured) |
| GET | `/auth/kyc/sessions` | The caller's own recent verification sessions |
| POST | `/auth/kyc/webhook` | Provider callback; HMAC-SHA256 over the raw body, see docs/KYC.md |
| GET | `/games/:id`, `/games/:id/pgn` | Public replay snapshot and PGN download |
| GET | `/games/:id/analysis` | Authenticated, rate-limited server post-game analysis |
| POST | `/analysis` | Authenticated FEN/PGN position analysis |
| GET | `/leaderboard` | Real ratings from persisted games |
| GET | `/users/:username/profile`, `/users/:username/games` | Public profile and game history |
| GET | `/puzzles`, `/challenges`, `/invites/:token` | Public training and lobby data |
| POST | `/competitions/quote`, `/competitions/fee-preview` | Server-generated hashed terms and fee math |
| GET | `/bots`, `/bots/ladder` | The bot ladder; optional authentication adds your crowns |
| GET | `/bots/book?fen=&level=` | Opening-book suggestion for a position (`{move:null}` on a miss, 30 s cache) |
| GET | `/exhibitions/live` | The three live bot exhibition boards; one shared schedule, `no-store` |

## Authenticated

| Area | Endpoints |
| --- | --- |
| Session | `GET /auth/session` (200 with `user: null` when signed out), `POST /auth/logout`, `GET /auth/sessions`, `DELETE /auth/sessions/:id`, `POST /auth/revoke-sessions`, `POST /auth/change-password`, `POST /auth/email-verification/send` |
| MFA | `POST /auth/mfa/setup`, `/auth/mfa/verify`, `/auth/mfa/disable` |
| Account | `GET/PATCH /me`, `GET/POST /notifications`, `/notifications/:id/read`, `/notifications/read-all` |
| Wallet | `GET /wallet`, `/wallet/transactions`, `/wallet/statement.csv`, `/wallet/receipt/:id`, `/wallet/deposits`, `/wallet/withdrawals`, `POST /wallet/deposit`, `/wallet/withdraw`, `/wallet/test-credits`, `/wallet/deposits/:id/confirm`, `/wallet/withdrawals/:id/confirm` |
| Games | `GET /games`, `GET /games/history`, `POST /games/:id/moves`, `/games/:id/resign`, `/games/:id/draw-offer`, `/games/:id/draw-answer`, `/games/:id/claim-draw`, `/games/:id/dispute` |
| Competitions | `POST /challenges`, `/challenges/:id/accept`, `/challenges/:id/invite`, `DELETE /challenges/:id`, `POST /matchmaking`, `DELETE /matchmaking` |
| Responsible play | `GET /responsible-play/restrictions`, `POST /responsible-play/limits`, `POST /responsible-play/self-exclude` |
| Bots | `POST /bots/games` (`{botId, colour}` → `{gameId, bot, playerColor}`, 201), `POST /bots/games/:id/finish` (`{moves}` → `{result, crownAwarded, alreadyFinished, ladder}`); crowns touch no ledger, rating, tournament or prize |
| Privacy | `GET/PATCH /me/privacy` (`{archiveGames}`) — the anonymous game-archive opt-out |

## Administrator

`/admin/overview`, `/admin/users`, `/admin/users/:id/status`, `/admin/users/:id/verification`, `/admin/kyc`, `/admin/games`, `/admin/games/:id`, `/admin/disputes`, `/admin/disputes/:id/resolve`, `/admin/fair-play/:gameId/review`, `/admin/fair-play/players`, `/admin/fair-play/players/:userId/decision`, `/admin/reviews`, `/admin/reviews/:id/close`, `/admin/ledger`, `/admin/reconciliation`, `/admin/commission`, `/admin/settlements`, `/admin/settlements/reconcile`, `/admin/deposits`, `/admin/withdrawals`, `/admin/provider-events`, `/admin/providers`, `/admin/email`, `/admin/email/test`, `/admin/system-health`, `/admin/security-events`, `/admin/audit-logs`, `/admin/actions`, `/admin/compliance`, `/admin/config`, `/admin/config/commission`, `/admin/responsible-play`.

High-impact admin POSTs require `{ confirm: true, reason: "..." }` and are recorded in `admin_actions` and `audit_events`.

### Operator-recorded verification

`POST /admin/users/:id/verification` is the accountable fallback when no identity vendor is connected. It never accepts a self-declared birth date: the administrator states that an out-of-band check was performed and records the evidence.

```json
{
  "ageVerified": true,
  "identityVerified": true,
  "jurisdiction": "ZW",
  "locationVerified": true,
  "providerReference": "in-person check 2026-12-27",
  "reason": "checked government photo id in person",
  "confirm": true
}
```

### Automated provider verification

`POST /auth/kyc/session` (authenticated, CSRF) creates a `kyc_sessions` row and returns
`{ url, provider, reference, status: "pending" }` for the hosted provider. It answers `503`
with the missing environment variables when the provider is not connected or unreachable, and
never fabricates a session link.

`POST /auth/kyc/webhook` (public, no cookie) accepts the provider's JSON body and verifies an
HMAC-SHA256 signature over the exact raw bytes. On an approved decision the server derives 18+
from the provider-verified date of birth, writes `age_verified`/`identity_verified`/
`eligibility_jurisdiction`/`location_verified_at`, stores the decision JSON, audits
`eligibility.provider_verified`, and notifies the player. Replays return
`{ applied: false, reason: "already_applied" }`; unknown sessions return `unknown_session`
so the vendor stops retrying. Full contract, normalised field names and failure table:
`docs/KYC.md`.

`GET /admin/kyc` returns provider state, the webhook URL, missing variables, per-status counts
and the last 25 sessions with normaliser notes. `GET /api/me/international` exposes
`verification.providerConfigured` and `verification.pending` so clients can offer the
self-service check instead of a blocker list.

`confirm: true`, a reason of at least 8 characters and a `providerReference` of at least 3 characters are mandatory; a two-letter `jurisdiction` is required to set jurisdiction and location verification. Every call writes `user.verification` to `admin_actions` (with `metadata.selfAttestation` when the actor verifies their own account), writes `eligibility.operator_verified` to `audit_events`, and notifies the account holder. `GET /api/me/international` reports the resulting per-step state under `verification`, so the client can show a checklist instead of a flat blocker list. Recording verification never turns on real money: `OPERATING_MODE`, `LEGAL_AUTHORISATION_VERIFIED` and provider approval still decide that.


## Manual mobile-money rails (EcoCash / InnBucks)

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/payments/manual-mobile-money/config` | Public rail config: `providers.{ecocash,innbucks}` (`operatorName`, `operatorNumber`), legacy top-level `operatorName`/`operatorNumber` mirroring EcoCash, notices, `limits.{provider}.{minCents,maxCents}`, `freeTierDailyCap` |
| GET | `/payments/manual-mobile-money/payout-quote?provider=ecocash&amountCents=2000` | Payout quote in integer cents |
| POST | `/wallet/deposits/manual` | Deposit request (`provider`, `amountCents`, `approvalCode`, contact details); credited only after an administrator verifies the transfer |
| GET | `/wallet/withdrawals/manual/preview?provider=…&amountCents=…` | Server-computed payout summary including `feeCents`/`netCents`, with `cappedByBalance` |
| POST | `/wallet/withdrawals/manual` | Reserve the amount; `confirmed: true` is required and the request is re-priced under the row lock |
| GET | `/admin/payout-fee-rules` | Every payout band plus `freeTierDailyCap` |
| PUT | `/admin/payout-fee-rules/:id` | Update `providerFeeBps`, `imttBps`, `bufferCents` (audited, no redeploy) |

A quote is `{requestedCents, netSendCents, feeCents, providerFeeBps, imttBps, bufferCents, effectiveBps, isFreeTier, freeTierExhausted, freeTierRemaining, minCents, maxCents, ruleId}`.

Payout pricing is integer-only and always floors in the operator's favour:

```
netSendCents = floor(max(0, requestedCents - bufferCents) * 10000 / (10000 + providerFeeBps + imttBps))
feeCents     = requestedCents - netSendCents
```

Bands live in `payout_fee_rules` (`provider`, `min_cents`, `max_cents`, `provider_fee_bps`, `imtt_bps`, `buffer_cents`, `active`) and are seeded with the published USD tariffs: EcoCash free to $5.00 then 1.30% + 2.00% IMTT; InnBucks 1% to $5.00 then 3.00% + 2.00% IMTT. When a tariff changes — for example the USD IMTT cut from 2.00% to 1.75% on 1 January 2027 — edit the band in `/admin`; nothing redeploys.

Every `withdrawal_requests` row snapshots `net_send_cents`, `fee_cents`, `provider_fee_bps`, `imtt_bps`, `buffer_cents`, `is_free_tier` and `fee_rule_id`, with `CHECK (net_send_cents + fee_cents = amount_cents)`, so later rate edits never rewrite queued history. The 5% match fee is a separate ledger fee and is never mixed into a withdrawal.

EcoCash payouts of $5.00 or less are fee-free, which would let a $20 payout become four $5.00 requests. `MOBILE_MONEY_FREE_TIER_DAILY_CAP` (default 3) limits free-band payouts per player per provider per rolling 24 hours; the fourth and later payouts are quoted on the standard band and flagged `freeTierExhausted`. `0` disables the cap.

## Socket.IO events

Client → server: `game:join`, `game:leave`, `game:move`, `game:resign`, `game:draw-offer`, `game:draw-answer`, `game:claim-draw`, `game:chat`, `challenge:subscribe`.

Server → client: `game:state`, `game:terminal`, `game:chat`, `challenge:created`, `challenge:updated`, `matchmaking:found`, `notification:new`, `server:error`.

Move payload:

```json
{
  "gameId": "uuid",
  "version": 3,
  "from": "e2",
  "to": "e4",
  "promotion": "q",
  "nonce": "unique-client-nonce"
}
```

`promotion` is optional. Stale versions, duplicate nonces, illegal moves and out-of-turn moves are rejected.


## International modes and eligibility

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/eligibility` | Optional-auth eligibility view: voluntary country, verified jurisdiction, policy, free-play and money-match availability |
| GET | `/me/international` | Authenticated international profile and server eligibility state |
| PATCH | `/me/international` | Update voluntary country, country sharing, IANA timezone, timezone sharing and account-currency display preference |
| POST | `/auth/age-verification` | Signed age callback; may also set identity/location and verified jurisdiction |
| POST | `/auth/eligibility-verification` | Signed 18+/identity/location/jurisdiction integration point |
| GET | `/tournaments` | Real free tournaments only; no fabricated events |
| GET | `/tournaments/:id` | Tournament detail, standings and pairings |
| POST | `/tournaments` | Create a free international tournament |
| POST | `/tournaments/:id/join` | Join with an authenticated account |
| POST | `/tournaments/:id/start` | Director/start first round and pair real entrants |
| POST | `/tournaments/:id/pair` | Pair the next round after all games finish |
| GET | `/admin/jurisdictions` | Server-side jurisdiction policies |
| POST | `/admin/jurisdictions` | Audited policy update (WebAuthn passkey approval in production + confirm + reason) |
| GET | `/admin/currencies/rates` | Explicit exchange-rate records |
| POST | `/admin/currencies/rates` | Record an explicit rate with source/evidence |
| GET | `/admin/currencies/quotes` | Stored conversion quotes (never balance-changing) |
| POST | `/admin/currencies/quotes` | Create a quote from an explicit rate |

`GET /status` now includes `ledgerBaseCurrency` and `freePlayGlobal`. `GET /leaderboard` and `GET /games/:id` include voluntary country/timezone fields only when the player opted in. All internal timestamps are UTC; the UI formats local times with `Intl.DateTimeFormat`.

`POST /competitions/quote` considers the signed-in viewer's server eligibility. A quote is `allowed: false` with blockers when the user, jurisdiction or platform cannot enter that mode. Client-provided eligibility is never accepted.
