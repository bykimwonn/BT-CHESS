# Testing and verification

Final verification date: **18 December 2026 (UTC)**. `npm test` and the explicit Vercel handler typecheck exited **0** in the workspace.

## Commands

```bash
npm run typecheck
npm run build
npm test
```

`npm test` expands to:

```bash
npm run test:unit
npm run test:integration
npm run test:ui
npm run test:e2e
npm run test:deploy
npm run test:browser
```

`test:browser` first runs `build:server` and `build:web`, then launches a real Chromium binary from `@sparticuz/chromium` via `playwright-core`.

## Final results

| Suite | Runner / result | Count |
| --- | --- | --- |
| Unit | `tsx --test tests/unit/*.test.ts` — 90 pass, 0 fail | 90 tests |
| Integration | `tsx --test tests/integration/*.test.ts` — 36 pass, 0 fail | 36 tests |
| UI | `vitest run --config vitest.config.ts` — 9 files, 30 pass, 0 fail | 30 tests |
| Server E2E | `tsx tests/e2e.ts` — `ok: true` | 21 checks |
| Browser | real Chromium + production bundle — `ok: true` | 54 checks |
| Deployment | `node tests/deploy-entrypoint.mjs` — passes | 9 checks |
| Typecheck | `tsc --noEmit -p server/tsconfig.json && tsc --noEmit -p web/tsconfig.json` | 0 errors |
| Production build | TypeScript server + Vite web bundle | 0 errors |
| Clean install | `npm ci` in a fresh copy of the repository | exit 0; postinstall vendored GPL Stockfish assets |

Combined: **156 automated test cases**, **84 end-to-end/browser/deployment assertions**, with **0 failures** in the final run.

The deployment suite runs the exact stale host command `node server.js` against the compiled server and asserts the port opens in well under the 60-second platform scan window (observed: 362 ms bound, 3.1 s ready), that `/api/health` is 200 only when ready and reports its database driver, and that `SIGTERM` shuts down cleanly. It asserts incomplete production configuration keeps the port bound and returns 503 listing every missing setting instead of crash-looping, that `RENDER_EXTERNAL_URL` and `VERCEL_PROJECT_PRODUCTION_URL` supply the public origin when `PUBLIC_ORIGIN` is unset, that a missing build exits 1 with actionable guidance and performs no runtime build, that the install-phase build exists, is idempotent, can be skipped, never breaks a production-only install and is copied into Docker's dependency layer; and that `engines`, `.node-version`, `render.yaml` and `start` stay pinned to the verified runtime.

## What each suite proves

### Unit

- Integer-cent fee math for $0.50/$1.00 stakes, half-up rounding, invalid stake/fee rejection.
- Money/clock formatting, decimal parsing, canonical hashed terms and captured material.
- Checkmate, stalemate, insufficient material, threefold repetition, fifty-move claims, promotion, SAN/PGN/FEN and all five shipped puzzle solutions.
- Paynow SHA-512 hash generation and verification against exact official documentation examples.
- TOTP base32, current/adjacent windows, wrong-code rejection and AES-GCM secret encryption.
- PesePay AES-256-CBC envelope round-trip and 32-byte key validation.
- Settlement journal lines for winner, draw and void; tampered terms rejected.
- Compliance activation signature and manifest verification, including independent flags.
- Cash-voucher code normalisation, look-alike-free generation, hash-only storage and the fail-closed rail gate (`CASH_AGENTS_ENABLED`, free/test/real, payout-only-in-real).
- Practice ladder: monotonic strength, UCI move parsing, seeded random-move selection, white-perspective evaluation conversion and bar clamping.
- International country/timezone helpers, explicit currency formatting and deterministic tournament pairing.

### Integration

- Versioned migrations, deferred balanced-journal trigger, immutable posted entries, overdraft prevention and idempotent journals.
- Registration, session, CSRF, CORS, RBAC, TOTP MFA, password reset and single-use email verification.
- Legal moves, stale-version rejection, duplicate nonces, out-of-turn rejection, illegal move rejection.
- Server clock timeout adjudication from persisted timestamps.
- Exactly-once decisive settlement, draw refund, fee accounting, reconciliation and overdraft prevention.
- Unresolved dispute blocking settlement and audited human resolution.
- Hashed paid-challenge terms and atomic reservation.
- Free international play with two different countries/timezones and zero financial journals.
- Restricted verified jurisdictions, signed eligibility callbacks, provider allowlists and no country/IP override.
- Staked-match preconditions: identical accepted terms and sufficient funds before any game exists.
- Payment failures, invalid signatures, amount mismatches and duplicate callbacks cannot create fake balances.
- Currency-specific ledger account isolation, mixed-currency rejection and explicit non-applied conversion quotes.
- Free international tournament creation, pairing, standings and rating updates without money.
- Cash-agent cash in and out: agent registration, hashed code issue, redeem-once, float custody, cancellation, limits, sandbox labelling and remittance.
- Authorised real-mode payouts: hold, settle after ID check, replay rejection, low-float refusal, cancel and expiry release, KYC refusal and journal/float reconciliation.

- Registration failures name the offending field (`Password: Include an uppercase letter`) and return a `fields` map, instead of the previous generic "Invalid request". A hand-built phone-style payload with an unusable time zone (`GMT+02:00`, `""`, `UTC+2`, a number) still registers and stores `UTC`, while explicit Settings edits keep strict IANA validation. Password and username rules are unchanged.

### UI

- Registration form shows the specific rule inline (`Include an uppercase letter`), marks the input `aria-invalid`, keeps the form usable, and makes **no** network request for a fixable mistake. Also asserts mobile keyboards get `autocapitalize="none"`, `autocorrect="off"` and `inputmode="email"` so credentials are not silently mangled.

- Keyboard algebraic move input and promotion picker on the real `react-chessboard` component.
- FIDE ratings: the pure functions are tested against the regulations — the K brackets (new until 30 games, 20 under 2400, 10 after a published 2400), the junior rule, the 400-point cap with its 2650 exception, .5-away-from-zero rounding, the K × n ≤ 700 monthly ceiling and the 1400 floor. Integration tests resign real games and assert the stored rating, `peak_rating`, `rating_history` delta and the recorded K-factor; the browser run resigns an online game and asserts both name plates move from 1500 to 1520/1480 in the UI.
- Uncluttered board screen: the browser journey asserts the live game carries the two name plates with the viewer's own marked, that each shows a FIDE rating, and that no engine-analysis control, `server-authoritative clocks` string, `Position strings` details or `Version n` counter is rendered.
- Board studio: `/boards` renders the real board with five palettes and six piece sets; selecting one repaints the board, marks the choice with `aria-pressed`, persists it to the browser preference store and survives a reload. Legacy preference ids still migrate (`forest`→`green`, `classic`→`chesscom`); every rendered piece, including the promotion picker and captured-piece tray, comes from the selected set's folder.
- A mocked UCI Web Worker verifies the browser Stockfish handshake, `bestmove` parsing and worker shutdown.
- Theme persistence/toggle, board preference updates, accessible modal/Escape behaviour, explicit confirmation dialogs, and exact quote disclosure.

### Server E2E

Two authenticated Socket.IO clients create and accept a free challenge, receive a live match event, join the game, play `e4`/`e5`, reject duplicate/stale messages, resign, and verify terminal state, PGN, zero wallet, transactional ratings/leaderboard records and real-money disabled status. The API process is then restarted against the same PGlite directory; session, game state, version, PGN and ledger balance survive.

### Browser

Real Chromium checks: landing/hero/board, theme toggle, prominent free/money mode choices, no mandatory payment screen, two isolated authenticated contexts in `Africa/Harare` and `Asia/Tokyo`, WebSocket connection, private invitation across sessions, open challenge creation and acceptance, live game, two moves, different correct local timestamps, reconnection, SAN/PGN/FEN, wallet zero balance, RBAC, real-money disabled status, genuine Stockfish UCI best move (browser worker, with a real server-engine fallback under load), no horizontal overflow at 390 px on thirteen routes including tournaments/settings/history, game persistence across API restart, and no uncaught page errors. After the deliberate API restart the suite now plays a further move (Nf3) that must reach the other browser over Socket.IO, so persistence cannot be satisfied by a cached render. Socket handshake noise generated by the suite's own restart is recorded in `expectedRestartNoise` for a bounded window and then the window is asserted closed, rather than being silently filtered. Connection-refused messages are tolerated because the suite itself stops the server; every other console or page error fails the run.

## Defects found and fixed during verification

1. `privileged` admin middleware did not call `next()`, causing admin requests to hang; fixed.
2. Failed-login SQL caused PGlite parameter type inference errors; replaced with an application-computed lock timestamp.
3. Timeout adjudication did not persist a zeroed clock; fixed.
4. Disputes froze active games before a result existed; changed to block settlement only.
5. Blocked disputes did not create a visible settlement row; fixed with an idempotent blocked row.
6. `AuthService.publicUser` returned a non-ISO `createdAt`; fixed.
7. `replayMoves` leaked chess.js errors instead of a controlled illegal-move message; fixed.
8. Compliance activation rejected the valid two-character jurisdiction `ZW`; fixed.
9. PlayPage was missing `useEffect` after adding lobby subscription; fixed.
10. Vite manual chunking created circular chunks; simplified.
11. `@sparticuz/chromium` Lambda defaults broke Playwright context isolation (`--single-process`/`--disable-web-security`); browser test now filters those flags.
12. `/competitions` overflowed horizontally at 390 px because grid children used auto min-width; fixed with `min-width: 0`.
13. Webhook/CSRF and browser selector issues were corrected without weakening security checks.
14. Random server-assigned colours exposed an E2E assumption that the first user was White; the test now derives colours from the authoritative snapshot.
15. A reused private-challenge UI state caused a second challenge to remain private; the browser test now explicitly selects open mode and the UI flow was verified.
16. Eligibility HMAC verification originally hashed the signature field itself; signed callbacks now hash the exact payload excluding `signature`.
17. A tournament start query referenced a non-existent `rating` column on entries; it now counts real entrants only.

No failing tests were disabled or removed. No success was claimed without its runner or browser check reporting success.

## Not covered by these tests

- Live sandbox/production transactions with Paynow, EcoCash or PesePay (no credentials or merchant approval).
- External managed PostgreSQL deployment (no `DATABASE_URL`/`psql` in the sandbox); PGlite is PostgreSQL 18.6-compatible and the `pg` adapter is used in production configuration.
- Docker image build (Docker is unavailable in this sandbox); Dockerfile, Compose configuration and a clean `npm ci` + `npm run build` path were verified separately.
- Real SMTP delivery, real 18+ provider callbacks, regulator review and real-money legal activation.
- Safari, Firefox and iOS browsers; browser verification used npm-packaged Chromium.
- Live 18+/identity/location provider callbacks from a contracted vendor; the signed integration point is tested with a local HMAC test provider.
- Actual multi-currency deposits/payouts; currency isolation and explicit quotes are tested, but only USD is enabled for accounts.

## Load testing

`load/k6-read.js` and `load/k6-play.js` drive 25 → 50 → 100 virtual users against a live
deployment, and `docs/LOAD.md` explains how to read the result — the first wall is the
database connection budget, not CPU. These are operator tools run on demand; they are not
part of `npm test`.
