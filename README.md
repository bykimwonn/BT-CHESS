# UniChess

UniChess is a production-oriented online chess competition application built as a complete replacement for the repository's obsolete Express/static-page implementation. It combines an authoritative Node/TypeScript game server, React/Vite/TypeScript client, PostgreSQL-compatible persistence, genuine Stockfish 19 WASM analysis, and a compliance-gated financial ledger.

> **Real-money competitions are disabled by default.** Free chess works independently. No live provider credentials, legal authorisation, operator licence, age-verification contract or compliance activation manifest is included in this repository. A configuration flag alone cannot enable real money.

## What is implemented

- Prominent **Play Free** and **Play for Money** mode choice on the homepage and Play screen. Free play is international, immediate and independent of payment providers; money matches are optional, eligibility-checked and disabled until authorised.
- Original dark/light premium chess UI, responsive from 320 px upward, with keyboard board navigation, focus states, reduced-motion support and no horizontal overflow in verified routes.
- `chess.js` legal-move board, drag/drop and click/keyboard move input, promotion picker, clocks, captured pieces, SAN/PGN/FEN, replay, spectators and post-game analysis.
- Socket.IO real-time multiplayer with authenticated sessions, room-based state, reconnection, stale-version rejection, duplicate-move nonces, server-authoritative clocks, timeout and abandonment adjudication.
- Open, direct and private challenges; rating-aware matchmaking; hashed competition terms; atomic stake reservation; idempotent exactly-once settlement; draw/void refunds; configurable commission (default illustrative 5%).
- Double-entry USD-cent ledger with immutable posted entries, database-enforced balanced journals, overdraft prevention, compensating corrections, wallet history, CSV statements and receipts.
- Paynow, EcoCash and PesePay server adapters based on published documentation; signed/hash-verified callbacks, server-to-server status checks, sandbox/production separation, explicit disabled OneMoney adapter; no fake deposits or redirect-based success.
- Secure auth: Argon2id, rotating sessions, CSRF, rate limits, optional player TOTP, RBAC, production WebAuthn passkey/confirmation for privileged admin actions, email verification, password recovery, session revocation, security/audit logs.
- Genuine GPL-3.0 Stockfish 19 Lite WASM UCI engine in browser and Node, with health checks, cancellation, concurrency limits, move-quality summaries, and automated fair-play screening (rating-aware engine evidence, timing, focus, sandbagging and collusion signals) that settles the obvious cases itself and routes only the ambiguous ones to a person — see [docs/FAIR-PLAY.md](docs/FAIR-PLAY.md).
- **Bot ladder, exhibitions and an opening book**: twenty bots at levels 1–20 (each beatable once for a crown, with no effect on rating, money, tournaments or prizes), three always-live bot exhibitions replayed on one shared server schedule with ticking clocks, and an anonymous opening book learned from finished human games with a one-switch opt-out — see [docs/BOTS.md](docs/BOTS.md).
- **Practice board**: play the same Stockfish build at eight strengths (Skill Level, depth, think time and deliberate blunders at the lowest levels), with takeback, hints, a move review and PGN export. Practice is unrated, unstaked and never sent to the server.
- **FIDE ratings**: every finished game is rated with the FIDE Rating Regulations (Handbook B.02) — K = 40 until 30 rated games, K = 20 below 2400, K = 10 once a published rating has reached 2400, K = 40 for juniors under 2300 until the year of their 18th birthday, a 400-point difference cap below 2650, a K × n ≤ 700 monthly ceiling, rounding to the nearest point with .5 away from zero, and a 1400 floor from a 1500 seed. The rating and its K-factor are recorded in `rating_history` for every game.
- **Uncluttered board screen**: the live game is the board, two name plates (opponent above, you below) showing FIDE rating, clock, connection and captures, the score sheet and the result. No game-id, version counters, server-time strings or engine panel during play.
- **Board studio** (`/boards`): five square palettes (tournament green, warm wood, cool blue, midnight gold, dark walnut) and six piece sets, previewed live on a real board in three positions. The choice is saved in this browser and applies everywhere — play, puzzles, lessons, practice and analysis — via `/api`-free local preferences. Each set shows its author and licence next to it.
- **Board and pieces**: highlighted last move, legal-move dots, capture rings, check glow and a promotion picker that follows the chosen set. The default is the vendored Colin M. L. Burnett Staunton set that Lichess also ships; Merida (GPL-2.0-or-later), Chessnut (Apache-2.0) and Celtic (MIT) are vendored alongside it.
- Free international tournaments with real entrants, deterministic Swiss-style pairing, standings and no financial transactions.
- Voluntary country flags, IANA timezone preferences, UTC storage/local-time display, jurisdiction policies, signed age/identity/location verification integration, account-currency separation and explicit multi-currency rate/quote design.
- Puzzles, lessons, leaderboard, profiles, history, settings, help, legal policies, notifications, disputes, responsible-play controls and a full admin dashboard.
- Versioned PostgreSQL migrations, PGlite embedded PostgreSQL for zero-service local/test use, structured logging, graceful shutdown, restart recovery and reconciliation jobs.

## Quick start (local)

Requirements: Node.js **>= 22.12**, npm >= 10. No PostgreSQL service is required for local development because PGlite provides embedded PostgreSQL.

```bash
cp .env.example .env
npm install
npm run dev
```

- React/Vite dev server: `http://localhost:5173`
- API + Socket.IO: `http://localhost:3001`
- The API runs migrations automatically at startup. `npm run migrate` can run them separately.
- Local data is stored in `./data/pglite` (gitignored). Delete it only if you intentionally want a fresh local database.

For a production-like single process:

```bash
npm run build
npm start
```

`npm start` serves `dist/web` and `dist-server/server/index.js`. Run it from the repository root so migration paths and static assets resolve correctly. The server binds `PORT` before migrations and engine checks, so platform port scans and health checks succeed even on a cold start. `postinstall` compiles the application during dependency installation, so a host whose build command is still the default `npm install` produces `dist-server/` and `dist/web/` anyway. A `server.js` compatibility entrypoint also exists for hosts whose dashboard still runs the older `node server.js` command; it launches the same compiled server and prints actionable guidance if the build is missing. It never builds at runtime.

Create an initial administrator (set strong values in your shell, not in Git):

```bash
ADMIN_EMAIL='operator@example.com' \
ADMIN_USERNAME='OperatorOne' \
ADMIN_PASSWORD='a-strong-unique-password-123' \
npm run bootstrap:admin
```

Then sign in with the admin’s verified email and password and replace the temporary password when prompted. Open `/admin` and register a device passkey before production; the device may use fingerprint, face unlock or a PIN. Once a device is enrolled the setup form closes, the dashboard shows “Device approval on”, and **Manage devices** (Admin → Settings → Registered devices) is where devices are renamed or removed. A browser refuses to register the same authenticator twice — that is expected, and the page says so instead of showing the raw browser error.

## Brand

UniChess is the product name everywhere a player can see it: the header and
footer lockup, the auth card, page titles, Open Graph and Twitter cards, the PWA
manifest, transactional email and export filenames. Backend identifiers stay
stable on purpose — database names, migration files, `SESSION_SECRET`, the
`rookstone.preferences.v1` localStorage keys, ledger hash seeds and the
`application_name` of the Postgres pool are not player-facing and changing them
would break existing sessions, saved preferences or ledger verification.

The palette:

| Token | Hex | Use |
| --- | --- | --- |
| Midnight indigo | `#0f1024` | splash, dark surfaces, `theme_color` and `background_color` |
| Electric royal blue | `#2563eb` | primary buttons, links, active tabs, focus rings |
| Warm amber-gold | `#f59e0b` | money, stakes, rewards and other "value" highlights |
| Sunset coral | `#f43f5e` | destructive actions, live indicators, attention states |

`--accent` / `--gold` are the fills; `--accent-text` / `--gold-text` are the
readable variants used for text on those surfaces, so both themes stay above
WCAG AA for body copy and controls.

Brand artwork lives in `design/brand/` and the PWA icon set is generated from it:

```bash
npm run brand:assets   # writes web/public icons, maskable icon, OG card, favicon.ico/.svg
```

The pre-React splash is inline in `web/index.html` (indigo, with a light-theme
fallback via `prefers-color-scheme`), the service worker pre-caches the shell
under `unichess-shell-v<n>`, and `scripts/brand-shots.mjs` captures the splash,
both themes and the signed-in routes at desktop and phone widths.

## Verification

Run the full verification suite:

```bash
npm run typecheck
npm run build
npm test
```

Go-live checks (configuration, optional live SMTP handshake, optional database checks):

```bash
npm run preflight
npm run preflight -- --smtp
npm run preflight -- --smtp --db
npm run email:test -- you@gmail.com
```

`npm test` executes:

| Suite | Command | Coverage |
| --- | --- | --- |
| Unit | `npm run test:unit` | money math, chess rules, country/timezone helpers, tournament pairing, Paynow hashes, TOTP, PesePay crypto, settlement math, compliance signing, email transport/preflight rules |
| Integration | `npm run test:integration` | migrations, ledger/currency invariants, auth/CSRF/RBAC/MFA, games, clocks, settlement, disputes, jurisdiction policies, payment failures, tournaments, terms |
| UI | `npm run test:ui` | React component tests in jsdom, keyboard board, promotion, board/piece themes, dialogs, quote disclosure |
| Server E2E | `npm run test:e2e` | two authenticated Socket.IO clients, duplicate/stale moves, PGN, ratings, wallet, persistence across restart |
| Browser | `npm run test:browser` | real npm-packaged Chromium: free/money mode choice, two users in different timezones, private invitations, reconnection, engine WASM, RBAC, wallet, mobile overflow, restart |
| Deployment | `npm run test:deploy` | port bound inside the platform scan window, stale `node server.js` command, health gating, clean shutdown, missing-build guidance, fail-closed configuration, platform origin, install-phase build guards, pinned Node runtime |

The browser suite builds the production bundle, starts the compiled server with a fresh PGlite database, launches a real Chromium binary from `@sparticuz/chromium` via `playwright-core`, and does not require an external browser download in this environment.

## Architecture

```
web/                    React 19 + Vite + TypeScript client
  src/app/              providers, router, layout
  src/features/chess/   board, game state, sidebar, clocks, replay
  src/features/engine/  browser Stockfish UCI worker hook, analysis panel and practice levels
  src/pages/            landing, play, competitions, game, puzzles, learn, train, analysis, wallet, admin, legal…
  public/engine/        vendored GPL-3.0 Stockfish 19 lite-single WASM distribution
  public/pieces/        four vendored piece sets (cburnett default, merida, chessnut, celtic)
server/                 Express 4 + Socket.IO authoritative API
  db/migrations/        versioned PostgreSQL schema
  auth/                 sessions, Argon2id, TOTP, CSRF, password recovery
  games/                chess rules, clocks, state machine, realtime events
  competition/          challenges, matchmaking, terms, reservations
  finance/              double-entry ledger, settlement, reconciliation
  payments/             provider adapters, callbacks, verification, reconciliation
  engine/               Node Stockfish UCI process pool, move-quality analysis
  admin/                dashboard, disputes, reviews, audit, compliance
shared/                 pure contracts and validation shared by client/server
tests/                  unit, integration, UI, E2E and real-browser tests
docs/                   architecture, deployment, operations, payments, board, compliance, security, costs, API
```

The browser never supplies balances, results, clocks, ratings or settlements. Financial and game state transitions are committed in PostgreSQL transactions.

## Competition modes

| Mode | Meaning | Real money |
| --- | --- | --- |
| `free` | Default. Free chess only. | Disabled |
| `test` | Isolated internal test credits, clearly labelled and non-withdrawable. | Disabled |
| `real` | Requires all legal/provider/age/AML prerequisites **and** a signed activation manifest. | Only when fully authorised |

`OPERATING_MODE=real` alone is insufficient. See [docs/COMPLIANCE.md](docs/COMPLIANCE.md).

## Payment provider status

Adapters exist for:

- **Paynow** — redirect initiation, SHA-512 hash verification, status polling and merchant trace.
- **EcoCash** — Instant Payments charge/lookup/refund and EPG Merchant-to-Subscriber payout/lookup.
- **PesePay** — AES-256-CBC payloads, redirect initiation, result callback header check and server-side status lookup.
- **OneMoney** — deliberately disabled direct adapter; no verified public direct merchant API contract was available. Use an approved aggregator (for example Paynow) after merchant approval.

All adapters are unconfigured until credentials and merchant approval are supplied. See [docs/PAYMENTS.md](docs/PAYMENTS.md).

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [International architecture](docs/INTERNATIONAL.md)
- [API](docs/API.md)
- [Board, premoves and puzzle flow](docs/BOARD.md)
- [Bots, exhibitions and the opening book](docs/BOTS.md)
- [Deployment](docs/DEPLOYMENT.md)
- [Operations](docs/OPERATIONS.md)
- [Payments](docs/PAYMENTS.md)
- [Email delivery](docs/EMAIL.md)
- [Automated age & identity verification (KYC)](docs/KYC.md)
- [Turning on real money](docs/GO-LIVE.md)
- [Compliance & activation](docs/COMPLIANCE.md)
- [Security](docs/SECURITY.md)
- [Testing](docs/TESTING.md)
- [Hosting costs](docs/COSTS.md)
- [Acceptance report](docs/ACCEPTANCE.md)
- [Third-party licences](docs/THIRD_PARTY_LICENSES.md)

## Two-mode and international behaviour

- `OPERATING_MODE=free` keeps free chess fully functional with all payment providers disabled.
- `OPERATING_MODE=test` allows isolated, clearly labelled test-credit competitions where a jurisdiction policy permits `test` competitions. They are not real money and cannot be withdrawn.
- `OPERATING_MODE=real` still requires the signed compliance manifest, legal/provider flags, verified 18+/identity/location status and a jurisdiction policy permitting `real` competitions.
- `/api/eligibility` returns the server's decision for the signed-in player. Country of residence is voluntary and never sufficient for real-money eligibility.
- The financial ledger remains USD-cent based. Other currencies have separate account namespaces and explicit non-applied conversion quotes; no silent conversion occurs.

## Important limitations

- No real-money launch is authorised by this repository. Legal opinion, licence, provider approval, 18+ verification, AML/KYC, tax/withholding treatment and a signed activation manifest are outstanding. [docs/GO-LIVE.md](docs/GO-LIVE.md) lists every step and the exact blockers; `npm run preflight` reports the current state.
- Real-money deposits need a payout path. Paynow and PesePay do not publish merchant payout APIs for this integration, so withdrawals require approved EcoCash EPG credentials or another approved disbursement provider.
- SMTP must be configured for production email delivery (Gmail needs an App Password). The server never pretends an undelivered email was sent. See [docs/EMAIL.md](docs/EMAIL.md).
- Optional TOTP remains available to player accounts. Admins sign in with verified email/password; production admin mutations require an enrolled WebAuthn passkey.
- Provider sandbox credentials must never be used in real-money mode. Sandbox credits are test credits only.
- Engine similarity creates a review signal; it never triggers an automatic ban, confiscation or rating penalty.
- Operator identity, support contact, privacy contact and jurisdiction placeholders must be replaced before public launch.

## Licence

Original application code is provided under the repository's MIT licence, except vendored third-party assets. Stockfish 19 Lite WASM is **GPL-3.0-or-later**; the full licence text is in `docs/licenses/stockfish-GPL-3.0.txt` and attribution/source links are in [docs/THIRD_PARTY_LICENSES.md](docs/THIRD_PARTY_LICENSES.md). Redistribution of the GPL engine must comply with that licence.
