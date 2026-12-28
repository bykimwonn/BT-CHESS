# Load testing

Two k6 scripts under `load/`, both pointed at a live deployment by default. They exist
to answer one question with a number instead of an opinion: **how many simultaneous
players can this deployment hold before it degrades?**

```
k6 run load/k6-read.js     # browse traffic, anonymous, no setup
k6 run load/k6-play.js     # boards being watched, needs two accounts
```

## What each script measures

`k6-read.js` ramps 25 → 50 → 100 virtual users across the read endpoints a dashboard
touches (health, puzzles, leaderboard, history, competitions, wallet). Signed-out 401s
are expected and are **not** counted as failures; only 5xx and timeouts are.

`k6-play.js` has each virtual user log in as two accounts, pair them through real
matchmaking, then poll like the browser does: board every 1.2 s, presence every 5 s,
chat every 10 s. Those cadences mirror `web/src/features/chess/polling.ts` — if that
policy changes, change this script in the same commit or the load numbers stop
describing the product.

Each play VU needs **its own pair** of free-play accounts (no MFA). Reusing two accounts
across many VUs pairs them with each other at random and measures chaos, not capacity.

```
K6_EMAIL_A=load1a@example.com K6_PASSWORD_A='…' \
K6_EMAIL_B=load1b@example.com K6_PASSWORD_B='…' \
k6 run load/k6-play.js
```

## Reading the result

The first wall is almost never CPU. It is **database connections**: every warm Vercel
function instance holds up to `DB_POOL_SIZE` connections, and the Supabase session pooler
(port 5432) serves the project's whole connection budget. With `DB_POOL_SIZE=1`, a spike
that fans out to 60 instances wants 60 connections at once. When that budget runs out,
the symptoms are 500s on any endpoint that queries Postgres while `/api/health` — which
also queries — starts returning 503.

So while a test runs, poll `https://<host>/api/health` every few seconds. The moment it
stops returning `"status":"ok"`, you have found the ceiling, and the load number at that
instant is the real capacity, not the number in the summary table.

If reads stay fast but the database alerts, the levers in order are: lower `DB_POOL_SIZE`,
reduce poll frequency on the client (the cheapest fix, and already done once), cache
read-only responses, then move to the transaction pooler — only after auditing that every
advisory lock is `pg_advisory_xact_lock`, because session-level locks do not survive
transaction pooling.

## What these scripts do not prove

- No legal moves are generated. Move POSTs are a rounding error next to poll traffic, so
  they are out of scope here; scripted PGNs would be a separate test.
- Vercel's own concurrency, cold starts and edge latency are simulated only by the real
  deployment's behaviour under the same requests.
- Nothing about vendor webhooks, email delivery or payments — those are not public
  request/response paths.
