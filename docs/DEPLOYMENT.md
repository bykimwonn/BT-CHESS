# Deployment

## Prerequisites

- Node.js 22.x (verified on 22.22.3) and npm >= 10. The `engines` range in `package.json` deliberately excludes major versions that have not been verified; `.node-version` records the tested runtime.
- PostgreSQL 16+ for production. PGlite is supported for local development, tests and intentional single-node deployments.
- HTTPS termination with the exact public origin in `PUBLIC_ORIGIN` and `CORS_ORIGINS`.
- `SESSION_SECRET` with at least 32 random characters; generate with `openssl rand -hex 32`.
- SMTP server for verification and password-reset email.
- Environment secrets stored in the platform's secret manager, never in Git.

## Reproducible build

```bash
npm ci --include=dev
npm run typecheck
npm run build
npm test
npm start
```

Build outputs:

- `dist-server/` — compiled Node ESM server and shared contracts.
- `dist/web/` — React bundle, GPL Stockfish WASM assets and original piece SVGs.
- `server/db/migrations/` — SQL migrations (`001_init.sql` and `002_international_modes.sql`) are read from the repository root at runtime. Keep this directory in the runtime image; migration 002 adds jurisdiction policies, currency columns/tables and tournaments.

`postinstall` runs the build automatically (`scripts/build-if-needed.mjs`) after vendoring the engine, so the deployable artifacts exist even when a host keeps its default `npm install` build command. That guard is why a deploy cannot "succeed" with nothing compiled:

- artifacts already present → no-op;
- application sources not present yet (Docker dependency layer) → no-op;
- `ROOKSTONE_SKIP_BUILD=1` → no-op, for hosts that run an explicit build;
- dev toolchain missing (a `--omit=dev` install) → warns with the exact command instead of failing the install;
- a genuine compile error → fails the build, because shipping code that does not compile only moves the failure to production.

Forcing a rebuild: `ROOKSTONE_FORCE_BUILD=1 npm ci`.

Startup automatically runs checksummed migrations, recovers idle clocks, performs a Stockfish UCI health check, settles any unfinished funded games, and starts maintenance timers. Verify `/api/status` reports `ledgerBaseCurrency: "USD"` and the intended mode after deployment. The Vercel function runtime does not run migrations; apply `server/db/migrations/013_mfa_recovery_tokens.sql` to the production database before deploying the authenticator-recovery UI/API to a Vercel-backed environment. Render's Node startup applies it automatically.

## Environment

Copy `.env.example` to `.env` for local use. Production must set at least:

```bash
NODE_ENV=production
SESSION_SECRET=<32+ random bytes>
PUBLIC_ORIGIN=https://chess.example.com
CORS_ORIGINS=https://chess.example.com
DATABASE_URL=postgresql://USER:PASSWORD@HOST:5432/rookstone?sslmode=require
EMAIL_PROVIDER=gmail
SMTP_USER=your.address@gmail.com
SMTP_PASS=<16-character Google App Password>
EMAIL_FROM="UniChess <your.address@gmail.com>"
OPERATING_MODE=free
```

Set `TRUST_PROXY` to the platform's proxy-hop count. Leave all provider `*_ENABLED` flags false until merchant approval is verified. Keep `ALLOW_EMBEDDED_DB=false` in production unless you intentionally accept single-node PGlite limitations.

## Docker

The included `Dockerfile` is multi-stage and builds both server and web bundles. Local production-like run with PostgreSQL:

```bash
docker compose up --build
```

`docker-compose.yml` requires `POSTGRES_PASSWORD`, `SESSION_SECRET` and `PUBLIC_ORIGIN` from your shell or `.env`. It mounts a named volume for PostgreSQL data and a PGlite-only app data volume for optional single-node use.

Bare Docker image:

```bash
docker build -t unichess .
docker run --rm -p 3001:3001 \
  -e DATABASE_URL='postgresql://...' \
  -e SESSION_SECRET='...' \
  -e PUBLIC_ORIGIN='https://chess.example.com' \
  -e NODE_ENV=production \
  unichess
```

## Hosting start command compatibility

The canonical start command is `npm start`, which runs the compiled ESM entrypoint `dist-server/server/index.js`. Some platforms keep an older dashboard-level start command such as `node server.js` even after the repository changes. The repository therefore ships a thin `server.js` compatibility shim that imports the compiled server into the same process, so health checks, logs and `SIGTERM` handling behave normally.

The shim never builds. Compiling during the start phase takes minutes and makes platform port scanners fail the deploy with `No open ports detected` before the server can bind. Compilation belongs in the build step; if the artifacts are missing the shim exits 1 immediately and prints the required settings:

```
UniChess cannot start: the compiled server is missing.
  Build command: npm ci --include=dev && npm run build
  Start command: npm start   (this file, `node server.js`, also works)
  Node version:  22.x (verified on 22.22.3)
```

### Startup order

The server binds `PORT` on `HOST` **first**, typically within a few hundred milliseconds, then runs migrations, clock recovery, settlement recovery and the Stockfish health check. While that happens `/api/health` answers `503 {"status":"starting","ready":false}` so the platform marks the service unreachable rather than "no open ports". Once initialisation finishes the same port serves the full application and `/api/health` returns `{"status":"ok", ...}`.

The process deliberately stays alive when configuration is invalid, keeps the port bound and returns `503` with every problem listed:

```json
{"status":"error","ready":false,"problems":["SESSION_SECRET must be set to at least 32 random characters ...","DATABASE_URL must point at PostgreSQL ..."]}
```

Platforms then report a health-check failure (keeping the previous deploy live) with the reason visible in logs and in `curl https://<service>/api/health`, instead of a bare crash loop.

Checklist for any host:

| Setting | Value |
| --- | --- |
| Build command | `npm ci --include=dev && npm run build` (optional: `postinstall` builds anyway) |
| Start command | `npm start` (or, if the dashboard is stale, `node server.js`) |
| Health check path | `/api/health` |
| Node version | `22.22.3` |

`npm run test:deploy` exercises all of this for real: it runs the stale command in production mode, asserts the port opens in well under the 60-second scan window, asserts health is 200 only when ready, asserts a misconfigured process keeps the port bound and lists every problem, asserts a rejected database password keeps the port bound and explains the fix instead of restart-looping, asserts an unreachable database still exits for a platform restart, asserts a missing build exits immediately without building, and asserts the runtime pins. Do not add application logic to `server.js`; it must stay a compatibility entrypoint only.

## Render

`render.yaml` defines a Node web service with `npm ci --include=dev && npm run build`, `npm start`, `NODE_VERSION=22.22.3`, health check `/api/health`, and a managed PostgreSQL database.

If the dashboard still holds Render's default `npm install`, the deploy now still works: `postinstall` compiles the application during install. The build log will show `[rookstone] Compiling the application during install (npm run build)` followed by `Automatic build complete`. If the log shows `Cannot find module dist-server/server/index.js` and no such lines, the install was run with `--omit=dev`; set the Build Command explicitly.

Required secrets you must set in the Render dashboard: `DATABASE_URL` (from the managed database, or the blueprint's `fromDatabase` reference) and `SESSION_SECRET` (at least 32 random characters, `openssl rand -hex 32`). For verification/reset email set `SMTP_USER`, `SMTP_PASS` (a Google App Password) and `EMAIL_FROM` — `render.yaml` already sets `EMAIL_PROVIDER=gmail`. `SMTP_URL` remains available if your provider hands you one DSN. Verify with `npm run email:test -- you@gmail.com` against the deployed environment, or from **Admin → Providers → Email delivery**. See [EMAIL.md](EMAIL.md).

For the Vercel frontend / Render backend split, set both `PUBLIC_ORIGIN` and `CORS_ORIGINS` to `https://btchess.vercel.app` (as in `render.yaml`). The Render service must use the exact same `DATABASE_URL` and `SESSION_SECRET` as the existing Vercel backend during cutover. This keeps the same PostgreSQL records and session signing; no database migration or data copy is involved. Do not run both backends as independent writers against different databases.

The Render hostname has not yet been confirmed, so keep Vercel's current serverless API routes until the Render service URL is known and the backend smoke tests pass. Then point the `/api/*` rewrite at that exact Render origin and remove Vercel functions in the same deploy. Do not use a guessed placeholder hostname as a live rewrite.

For a free Render instance that may sleep, configure UptimeRobot to GET `https://<render-service-host>/api/health` every 5 minutes after the service URL is confirmed. This is a best-effort wake-up/health ping, not an uptime guarantee.

When unset, the server can derive the origin from Render's `RENDER_EXTERNAL_URL`/`RENDER_EXTERNAL_HOSTNAME` variables and logs `publicOriginSource: "platform"`; for this split deployment, use the explicit Vercel origin above.

If an existing Render service still runs `node server.js`, either clear the dashboard override so `render.yaml` applies, or leave it — the compatibility shim handles it. A historical `Error: Cannot find module '/opt/render/project/src/server.js'` means the deploy predates the shim; redeploy `main` and confirm the build log shows the current commit.

Production startup is fail-closed: `SESSION_SECRET` must be at least 32 characters and `DATABASE_URL` must point at PostgreSQL (or `ALLOW_EMBEDDED_DB=true` for an intentional single-node PGlite deployment). Missing settings are reported together over `/api/health` and in the logs. `PORT` is injected by Render and must not be set manually. Do not use Render's expiring free PostgreSQL for financial data.

### When Render reports `password authentication failed for user "postgres"`

This is a `DATABASE_URL` problem, not a database outage. The service now logs the
target it is about to use (host, database, user, whether TLS is on — never the
password) and, because a rejected credential fails identically on every restart, it
**stays up and keeps the port bound** so `/api/health` carries the diagnosis:

```json
{"status":"error","ready":false,"problems":[
  "Database connection rejected: password authentication failed for user "postgres"",
  "The database accepted the username and rejected the password, so DATABASE_URL is malformed or stale rather than unreachable.",
  "If the password contains #, ?, %, / or : it must be percent-encoded in the URL (# → %23, ? → %3F, % → %25, / → %2F, : → %3A) or copy the connection string from the provider instead of retyping it.",
  "Fix DATABASE_URL in the hosting dashboard, then redeploy."]}
```

How to fix it, in order:

1. Open the database provider's dashboard → **Connect** and copy the URI verbatim. Do
   not retype a password: `#`, `?`, `%`, `/` and `:` all need percent-encoding, and a
   password rotated after the dashboard value was saved produces exactly this error.
2. Match the host to the user form. Supabase's direct host
   `db.<ref>.supabase.co:5432` uses user `postgres`; the pooler
   `aws-0-<region>.pooler.supabase.com` uses `postgres.<ref>`. A mismatch is rejected
   as either `28P01` or `28000`.
3. Prefer port `5432` (session mode) on the pooler for a long-lived server: port `6543`
   is transaction mode and cannot carry prepared statements across requests. The
   server logs both mistakes as warnings before the first query.
4. Keep `sslmode=require` in the string. Without it the driver leaves TLS off and a
   provider that requires TLS refuses authentication.
5. Save the variable, then redeploy: Render only reads environment variables at
   container start. Update **every** host that holds the same URL — a rotated password
   breaks Vercel and Render together.

Genuinely transient failures (connection refused, DNS failure mid-deploy, a paused
instance) still exit with code 1 so the platform restarts the service; the deploy test
suite asserts both behaviours. Other common codes map to their own advice in the log:
`ENOTFOUND` (hostname), `ENETUNREACH` (IPv6-only direct host → use the pooler),
`ECONNREFUSED` (port), `3D000` (database name), `53300` (pool exhausted → lower
`DB_POOL_SIZE`, typically 2 behind a pooler).

## Railway

`railway.toml` sets the build/start commands and health check. Create a Railway PostgreSQL service, copy its `DATABASE_URL` into the web service, and configure the same secrets. Enable a persistent volume only if using PGlite; managed PostgreSQL is preferred.

## Reverse proxy / WebSocket

The app uses same-origin `/api` and `/socket.io`. A reverse proxy must forward WebSocket upgrades and preserve cookies. Example Nginx location:

```nginx
location /socket.io/ {
  proxy_pass http://127.0.0.1:3001;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
location /api/ { proxy_pass http://127.0.0.1:3001; proxy_set_header Host $host; }
location / { proxy_pass http://127.0.0.1:3001; }
```

CSP allows same-origin scripts, WASM evaluation, Web Workers and WebSocket connections. If you add a separate CDN, update `script-src`, `worker-src` and `connect-src` deliberately.

## Bootstrap and smoke test

```bash
ADMIN_EMAIL='operator@example.com' ADMIN_USERNAME='OperatorOne' ADMIN_PASSWORD='...' npm run bootstrap:admin
npm run reconcile
curl -fsS https://chess.example.com/api/health
curl -fsS https://chess.example.com/api/status
```

Then enable MFA for the administrator, verify `/admin/overview`, run one free game between two accounts, and inspect `/admin/reconciliation`.

## Backups

Use managed PostgreSQL point-in-time recovery plus nightly `pg_dump`. Test restore into a separate database. Never delete or rewrite ledger rows to fix a discrepancy; use audited compensating journals. Back up the compliance signing key separately from application deployment credentials.

## Rollback

Because migrations are additive and checksummed, roll back application code to a previous image only if its expected schema version matches. Do not edit an applied migration. If a future migration is incompatible, add a forward-only corrective migration.

## Split topology: SPA on Vercel, Express on Render

The frontend stays on Vercel; the game API can move to Render without touching
the database, the schema, the session secret or any client code. One deliberate
exception: **email keeps being sent by Vercel** (see "Email stays on Vercel"
below), because Render cannot deliver SMTP mail reliably.

1. **Create the Render service** from `render.yaml` (Blueprint). It builds with
   `npm ci --include=dev && npm run build`, starts with `npm start`, and Render
   polls `healthCheckPath: /api/health`.
2. **Point Render at the same database.** `DATABASE_URL` must be the *exact* value
   Vercel uses today. Migrations are checksummed and run at boot, so Render and
   Vercel see the same schema and the same rows — there is no data migration, no
   export/import, and no risk of losing games, balances or audit history.
3. **Reuse the same `SESSION_SECRET`.** Sessions are signed cookies; a different
   secret on Render would silently sign every existing player out and invalidate
   CSRF tokens. Copy the value from the Vercel project settings into Render.
4. **Set `PUBLIC_ORIGIN=https://btchess.vercel.app` and
   `CORS_ORIGINS=https://btchess.vercel.app`** (already pinned in `render.yaml`).
   Invitation links and CSRF origin checks are generated from these values.
5. **Keep `OPERATING_MODE=free` and `MOBILE_MONEY_MANUAL_ENABLED=false`** while the
   split is being tested. The operator number, support phone, support email and
   default admin credentials are `sync: false`: they are entered in the Render
   dashboard and are never committed.
6. **Cut the proxy over, keeping email on Vercel:**
   ```bash
   node scripts/switch-to-render.mjs --url https://<service>.onrender.com
   ```
   The script keeps the `functions` block (the Vercel function is the **mail
   edge**, see below), sends `/api/auth/(.*)` and `/api/admin/email(.*)` to it,
   rewrites every other `/api/(.*)` to `<render-origin>/api/$1`, and keeps the SPA
   fallback last. It refuses to write a config where a mail route points at
   Render. `--rollback` restores the single-function shape; both shapes are
   covered by the deploy test.
7. **Free-plan keep-alive:** the Render free instance sleeps after idle. Add an
   UptimeRobot HTTP(s) monitor on `https://<service>.onrender.com/api/health`,
   interval **5 minutes**, and expect a cold start of roughly 30–50 seconds after
   long idle periods. Health checks do not need authentication.

### Schema, migrations and startup timeouts

A production database once sat three migrations behind the deployed code: the
Vercel function answered every request, `/api/health` said `ok`, and only the
features touching the new columns failed. Four rules now prevent that:

- **The serverless runtime runs migrations on cold start.** `runMigrations` is
  idempotent and takes an advisory lock, so parallel cold starts are safe. The
  SQL files are shipped with the function (`functions["api/index.ts"].includeFiles`
  in `vercel.json`); without them the migration has nothing to read.
- **`/api/health` reports the schema**: `{ "schema": { "state": "ready" | "behind" | "error", "current": "012_age_attestation", "expected": "012_age_attestation" } }`.
  `behind` or `error` means the code is newer than the database — fix it before
  trusting a green `status: "ok"`.
- **`DATABASE_URL` is validated before the first TCP connection.** A value with
  pasted prose, a missing database name, an unencoded space or a non-postgres
  scheme is a configuration error: startup reports it in one second instead of
  hanging. Percent-encode `# ? % / :` in the password, or copy the whole URI from
  the provider's Connect dialog.
- **Nothing waits forever.** `DB_CONNECT_TIMEOUT_MS` (default 10 s) bounds the
  connect attempt, `DB_QUERY_TIMEOUT_MS` (default 30 s) bounds a statement client-side,
  and `STARTUP_DEADLINE_SECONDS` (default 120 s) makes a boot that never reaches
  `ready` exit 1 with the database target and the warnings printed. Without these
  a pooler that accepts TCP and never answers looks like "no open ports" to the
  platform fifteen minutes later.

### Email stays on Vercel (do not move it to Render)

Verification, password-reset and new-sign-in email is sent by the **Vercel
function**, exactly as it works today. Render cannot deliver SMTP mail reliably,
and a verification email that never arrives makes registration look broken. So
after the cut-over the routing is:

| Path | Served by | Why |
| --- | --- | --- |
| `/api/auth/(.*)` | Vercel function | Register, verification, password reset and sign-in notices send mail |
| `/api/admin/email(.*)` | Vercel function | Mail diagnostics and the test send must reflect the host that actually sends |
| every other `/api/*` | Render | Database, games, sockets, wallet, engine |
| everything else | `/index.html` | SPA fallback, always last |

Consequences to respect:

- **Keep `api/index.ts` deployed on Vercel** and keep its SMTP values
  (`EMAIL_PROVIDER=gmail`, `SMTP_USER`, `SMTP_PASS`, `EMAIL_FROM`,
  `EMAIL_REPLY_TO`) in the Vercel project. Do not delete the function after the
  cut-over: it is the only mail sender left.
- **Render gets no SMTP credentials.** `render.yaml` sets `EMAIL_PROVIDER=none`
  so it never attempts a send and never reports a half-configured mailer. Its
  `preflight` email check will warn — that is expected on Render; run the email
  check against the Vercel deployment instead.
- Both hosts share `DATABASE_URL` and `SESSION_SECRET`, so a session created on
  the Vercel function (login) is valid on Render and vice versa. The `rs_csrf`
  cookie and `X-CSRF-Token` header are first-party either way because the browser
  only ever talks to `https://btchess.vercel.app`.
- `--rollback` removes the Render rules; mail is untouched in both directions.

### Sockets and polling

The web client talks to the API over HTTP (same-origin proxy by default). Set
`VITE_API_URL` to call a different origin directly, and `VITE_SOCKET_URL` when a
Socket.IO client is deployed. Both are optional: with neither set the app keeps
working through the Vercel proxy, and every live view (game state, presence,
queue status) already falls back to polling if a socket is unavailable. Nothing
in the client requires a websocket to place a move or see an opponent.

### Environment variables to set by hand

| Where | Variable | Why it is manual |
| --- | --- | --- |
| Render | `DATABASE_URL` | Must match the existing database exactly |
| Render | `SESSION_SECRET` | Must match Vercel, or every session is invalidated |
| Render | `DEFAULT_ADMIN_PASSWORD` | Never committed |
| Render | `MOBILE_MONEY_OPERATOR_NUMBER`, `MOBILE_MONEY_OPERATOR_NAME`, `MOBILE_MONEY_SUPPORT_PHONE`, `MOBILE_MONEY_SUPPORT_EMAIL` | EcoCash receiving wallet and contact details; required before manual rails can be enabled |
| Render | `MOBILE_MONEY_INNBUCKS_OPERATOR_NUMBER`, `MOBILE_MONEY_INNBUCKS_OPERATOR_NAME` | InnBucks is a separate wallet: players are shown this pair only when they pick InnBucks for a deposit. Defaults are the published numbers; both are editable in `/admin` → Settings |
| Render | `MOBILE_MONEY_FREE_TIER_DAILY_CAP` | Free-band payouts per player per provider per rolling 24h (default `3`, `0` disables). Stops a $20 payout being split into four $5 sends |
| Vercel | `EMAIL_PROVIDER=gmail`, `SMTP_USER`, `SMTP_PASS`, `EMAIL_FROM`, `EMAIL_REPLY_TO` | Mail is sent by the Vercel function only; these already exist today and must stay |
| Vercel | `VITE_API_URL` (optional) | Only when bypassing the proxy |
| Vercel | `VITE_SOCKET_URL` (optional) | Only when a socket origin exists |
