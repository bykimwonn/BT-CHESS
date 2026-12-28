# Automated age & identity verification (KYC)

The platform never accepts a self-declared birth date as proof of age. Verification
comes from one of two authenticated sources, both of which write the same columns:

| Source | Endpoint | Who is accountable |
| --- | --- | --- |
| Hosted provider (this document) | `POST /api/auth/kyc/webhook` (signed) | The provider's decision; the server derives 18+ from the verified date of birth |
| Operator record | `POST /api/admin/users/:id/verification` | The named administrator, with reason and evidence reference |

No player-facing endpoint can set `age_verified`, `identity_verified`,
`eligibility_jurisdiction` or `location_verified_at`.

## Running on zero budget

Nothing about playing free chess depends on a vendor being funded or on an
operator being awake. The zero-cost ladder, cheapest first:

| Option | Cost | What it proves | When to use |
| --- | --- | --- | --- |
| **Free play, no check at all** | $0 | Nothing — it is not a verification | Always. `free_play_allowed` on the jurisdiction policy is the only gate; no age or ID column is read. |
| **Self-declared date of birth** (`POST /api/me/age-attestation`) | $0 forever | A plausible date of birth that the *server* checked against `KYC_AGE_THRESHOLD` | Default for players while no provider is connected. Shows as **Declared**, never **Verified**. |
| **Vendor sandbox key** (`sk_test_…`) | $0 | That the integration works end to end | Building and testing the provider path. Test sessions only — they cannot verify a real player. |
| **Vendor free credit** (e.g. Didit's monthly credit) | $0 up to the credit, then per check | A real hosted KYC decision | First real players, while the credit lasts. Requires an organisation the vendor grants credit to. |
| Paid per-check vendor | per check | Full hosted KYC | Only once money features are switched on and revenue covers it. |

The point of the declaration row is that a deployment without a provider is not a
dead end: the player gets an instant answer, the operator is never a queue, and
the words "verified" and "declared" stay strictly separate.

### Age declaration (migration `012_age_attestation.sql`)

`POST /api/me/age-attestation` with `{ "birthDate": "1996-03-14", "confirmed": true }`.

- Requires an active account **and** a verified email address — that is what makes the
  declaration attributable to somebody.
- The date must be a real ISO date in the past with a plausible age (≤ 120); the derived age
  must meet `KYC_AGE_THRESHOLD`, otherwise the request is refused instead of being stored.
- Writes `users.age_attested_at` and `users.birth_date_attested` and an
  `eligibility.age_attested` audit event. It writes **no** verified flag, so
  `age_verified`, `identity_verified`, jurisdiction and location rules keep their meaning
  and real-money eligibility is unchanged.
- Refused when `age_verified` is already true (a provider record outranks a declaration).

## Flow

1. The player opens **Settings → Verification** and presses **Verify age and identity now**.
2. `POST /api/auth/kyc/session` creates a local `kyc_sessions` row (status `created`), then
   calls the provider to create a hosted session. The provider URL is returned to the browser.
3. The player completes the check on the provider's site. The provider redirects the browser
   back to `/settings?kyc=return#verification`, which polls `/api/me/international` until the
   webhook lands (up to ~60 seconds) — the page can be closed without losing the result.
4. The provider calls `POST /api/auth/kyc/webhook`. The server verifies the HMAC signature over
   the **exact raw body**, matches the session, derives the verified attributes, writes them,
   stores the decision JSON, audits and notifies the player.
5. Later webhooks for the same session are idempotent (`already_applied`).

## Configuration

| Variable | Meaning |
| --- | --- |
| `KYC_PROVIDER` | `didit` or `generic`. Empty with `DIDIT_API_KEY` set implies `didit`. |
| `KYC_API_KEY` (or `DIDIT_API_KEY`) | Provider API key used to create sessions. |
| `KYC_WORKFLOW_ID` (or `DIDIT_WORKFLOW_ID`) | Required for `didit`; the configured verification flow. |
| `KYC_SESSION_URL` | Session-creation endpoint. Defaults to `https://verification.didit.me/v3/session/` for `didit`; required for `generic`. |
| `KYC_WEBHOOK_SECRET` (or `DIDIT_WEBHOOK_SECRET`) | Shared secret for the webhook HMAC. Required for webhook delivery — without it the endpoint refuses every delivery, and approvals arrive by polling instead. |
| `KYC_AUTH_HEADER` | Auth header for session creation (default `x-api-key`). |
| `KYC_AUTH_SCHEME` | Optional scheme prefix (`Bearer`, or `none` for a raw key). |
| `KYC_AGE_THRESHOLD` | Age threshold applied to the verified date of birth (default 18, minimum 13). |
| `KYC_TRUST_ID_FOR_AGE` | `true` only if the provider's approved ID decision implies an age check and the payload never contains a date of birth. Default `false`. |
| `KYC_WEBHOOK_TOLERANCE_SECONDS` | Accepted clock skew for the `X-Timestamp` header (default 300). A delivery outside the window is rejected. |

`PUBLIC_ORIGIN` (or the Vercel `VERCEL_PROJECT_PRODUCTION_URL`) determines the webhook and
return URLs. Register this exact webhook URL in the provider dashboard — it is shown in
**Admin → Compliance → Automated age & identity verification**:

```
https://<your-domain>/api/auth/kyc/webhook
```

## Request we send

```http
POST <KYC_SESSION_URL>
content-type: application/json
x-api-key: <KYC_API_KEY>

{ "workflow_id": "<KYC_WORKFLOW_ID>", "vendor_data": "<userId>",
  "callback": "https://…/settings?kyc=return#verification" }
```

Didit receives exactly the three fields its documentation lists (`workflow_id`, `vendor_data`,
`callback`); `generic` providers additionally receive `client_reference` and `redirect_url`.

The response must contain a hosted URL in `url`, `session_url`, `verification_url`,
`redirect_url` or `link`, and a reference in `session_id`, `id`, `reference` or `request_id`.
Anything else is treated as a provider failure (503) and recorded as
`provider_returned_no_url` — we never invent a session URL.

## Webhook payload we accept

Field names are normalised (see `server/kyc/decision.ts`): `session_id`/`id`/`reference`,
`vendor_data`/`client_reference`, `status`/`result`, `date_of_birth`/`dob`,
`identity_verified`/`document_verified`, `country_code`/`issuing_country`/`nationality`.

```json
{
  "session_id": "prov-session-1",
  "vendor_data": "<userId>",
  "status": "Approved",
  "decision": {
    "status": "Approved",
    "document": { "document_type": "PASSPORT", "date_of_birth": "1990-04-02", "issuing_country": "ZW" }
  }
}
```

Rules:

- **Age** is calculated here from `date_of_birth` against `KYC_AGE_THRESHOLD`, so a date of birth
  below the threshold is never marked 18+. An explicit provider age signal wins over derivation.
  Precedence: explicit boolean (`age_over_18`, `is_adult`, …) → `date_of_birth` → a provider-reported
  number (`age`, `estimated_age`, …) → `KYC_TRUST_ID_FOR_AGE`. The numeric path is what makes a cheap
  age-estimation workflow usable: the operator's threshold is applied to the provider's number, never
  the vendor's own. If no signal exists at all, age stays unverified and `age_signal_missing` is
  recorded instead of being assumed.
- **Identity** is verified by an explicit identity flag, an approved document status, or the
  presence of document fields in an approved decision.
- **Jurisdiction** must be an ISO-3166 alpha-2 code. An approved identity decision that states a
  country also establishes location, which is what `location_verified_at` records.
- Declined decisions verify nothing and notify the player. Unknown statuses are held as `review`.
- **Signatures**: HMAC-SHA256, hex or base64, optional `sha256=` prefix, read from
  `x-kyc-signature`, `x-signature-v2`, `x-signature`, `x-didit-signature` or `x-webhook-signature`.
  Two forms are accepted, because vendors differ:
  - over the **exact transmitted bytes** (Didit's `X-Signature`);
  - over **canonical JSON** — keys sorted recursively, compact separators, whole floats shortened,
    Unicode preserved (Didit's `X-Signature-V2`) — so a framework that re-encodes the body cannot
    break verification, and reordering keys cannot forge a decision either.
  A changed value always fails; key order alone does not.
- **Replay window**: when the sender supplies `X-Timestamp`, deliveries older than
  `KYC_WEBHOOK_TOLERANCE_SECONDS` (default 300) are rejected. Missing or wrong signature, or a
  stale timestamp, → `401`.

### Didit specifics

- Create the session at `https://verification.didit.me/v3/session/`; the response carries
  `session_id`, `url` and `session_token`. Open `url` as provided.
- Register the webhook destination in the Didit console (**API & Webhooks**) with
  `webhook_version: "v3"` and the `status.updated` event, and store the returned
  `secret_shared_key` as `KYC_WEBHOOK_SECRET` (the vendor calls it `DIDIT_WEBHOOK_SECRET`; either name is read).
- The hosted `callback` URL must be on the application's allowed domains in the console.
- Didit declines sessions outside the **minimum/maximum age** configured per issuing country in
  the workflow. If your workflow enforces the age rule and the payload carries no date of birth,
  `KYC_TRUST_ID_FOR_AGE=true` is the explicit way to record that the approved decision implies
  the age check — it is off by default so no age is ever assumed silently.
- If a webhook is lost, `GET /v3/session/{session_id}/decision/` returns the same decision;
  the admin view shows the session reference for a manual reconciliation.

## Failure behaviour

| Situation | Result |
| --- | --- |
| No provider configured | Session creation and webhooks return `503` with the missing variables named |
| Stale `X-Timestamp` | `401` with a timestamp message; nothing is written |
| Provider unreachable / non-2xx / no URL | `503` to the player, session marked `failed` with a reason; nothing is verified |
| Unknown session reference | `200 { applied: false, reason: "unknown_session" }` so the provider stops retrying |
| Replay of an approved session | `200 { applied: false, reason: "already_applied" }`; flags untouched |
| Approved, but no age signal | Identity/jurisdiction may be written; age stays unverified and the reason is recorded |

## Operator visibility

`GET /api/admin/kyc` (administrator; production mutations require action-bound passkey approval) returns the provider state, the exact
webhook URL, missing variables, counts per status and the last 25 sessions with the normaliser's
notes. `GET /api/admin/kyc/health` answers "can this deployment verify anyone right now, and if
not why", and `POST /api/admin/kyc/reconcile` forces a polling pass. Both are rendered in
**Admin → Compliance**.

## Automatic detection and reconciliation

A player must never wait for an operator because a webhook was missed, and the operator must
never have to guess whether the vendor is working. Two mechanisms cover that:

**Detection — `GET /api/admin/kyc/health`** (add `?probe=1` to bypass the one-minute cache).
The probe is a read-only `GET` of the provider's decision endpoint using a well-formed but
non-existent session id, so it costs no verification credit and creates nothing:

| Provider answer | Verdict | Meaning |
| --- | --- | --- |
| `404` (probe id unknown) | `ready` | Endpoint reachable, API key accepted |
| `403` / `401` | `credentials` | Key rejected — replace it with one holding `read:sessions` |
| Network error / timeout | `unreachable` | DNS, egress or a vendor outage |
| `429`, `5xx` | `degraded` | Vendor-side trouble; sessions may need retrying |

The response also reports the webhook URL and whether it is signed, the backlog (open sessions,
how many have waited more than five minutes, oldest age), the last reconciliation pass, and an
`actions[]` list written for the person who has to fix it. **Admin → Compliance → Verification
engine health** renders the same data with **Test provider now** and **Poll open sessions**.

**Reconciliation — `KycService.reconcilePending()`.** Every minute (and on the maintenance
schedule) the server reads the provider's decision for sessions still `created`/`pending` after
two minutes, then applies it through the same `applyDecision()` path the webhook uses. The rules:

- Only decisions the provider already made are applied; an approved payload with no age or
  identity evidence goes to `review`, never to verified.
- Sessions whose provider status is still in flight (`Not Started`, `In Progress`,
  `Awaiting User`, `Expired`, `Abandoned`) stay pending and are polled again.
- Polling needs the API key and a decision endpoint, **not** the webhook secret, so a deployment
  that can only poll still verifies players automatically.
- Re-running is idempotent: an approved session leaves the queue and flags are written once.
- `403` stops the pass immediately instead of hammering a rejected key.

The decision endpoint is derived per provider: Didit uses
`https://verification.didit.me/v3/session/{id}/decision/`; any other vendor can supply
`KYC_DECISION_URL` with an `{id}` placeholder. Without either, sessions can only be resolved by
webhook, and the health card says so.

`npm run test:deploy`-style end-to-end coverage lives in `tests/integration/kyc-automation.test.ts`:
it runs a stand-in provider over real HTTP, proves a finished check is applied with no webhook at
all, proves an in-progress session is left alone, and proves a rejected key is reported as
`credentials` rather than silently doing nothing.

## Verification and tests

```bash
npx tsx --test tests/unit/kyc-decision.test.ts   # normalisation, age maths, signatures, config
npx tsx --test tests/unit/kyc-session.test.ts    # provider request shape and failure paths
npx tsx --test tests/integration/kyc-webhook.test.ts  # signed webhook → verified account
npx tsx --test tests/integration/kyc-automation.test.ts # polling, detection, rejected key
npx tsx --test tests/unit/kyc-health.test.ts          # probe verdicts and caching
```

The integration test proves: unsigned/badly signed webhooks are rejected, an approved decision
with a 1990 date of birth verifies age/identity/jurisdiction and clears the age blocker, a 2012
date of birth does **not** verify age, replays are idempotent, unknown sessions change nothing,
and a declined decision notifies the player without verifying anything.

## What this does not do

Connecting a provider does not enable real money. `OPERATING_MODE`, `LEGAL_AUTHORISATION_VERIFIED`,
`PROVIDER_MERCHANT_APPROVAL_VERIFIED` and the signed activation manifest still gate paid
competitions, and the verification page says so.
