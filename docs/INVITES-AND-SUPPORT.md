# Invites, support and the launch experience

This note covers the player-facing additions: one-tap invitations, the signed-in
dashboard, the device status strip, the support pipeline, and the brand/launch
assets. Everything here is server-backed; nothing depends on a client that can
be trusted.

## One-tap invitation links

| Piece | Where |
| --- | --- |
| Create a private challenge | `POST /api/challenges` (`kind: "private"`) → `{ challenge, inviteUrl }` |
| Share link shape | `${PUBLIC_ORIGIN}/c/<token>` (24-byte base64url token, stored as `sha256(token)`) |
| Preview / accept | `GET /api/invites/:token`, `POST /api/challenges/:id/accept` with `inviteToken` |
| UI | `web/src/components/PlayAFriend.tsx` (time control + colour chips, copy, WhatsApp, QR) |
| Route | `web/src/app/App.tsx` → `c/:code` renders `ChallengePage` |

* **Colour preference** is `creatorColor: "random" | "white" | "black"`, stored on
  `challenges.creator_color`. `random` stays a server-side coin flip at accept
  time via `assignColors()`. A colour is *never* chosen after seeing the
  opponent's rating — only the value stored with the invite applies.
* **Return-to-invite after sign-in**: `ChallengePage` redirects to
  `/auth?next=<current path>`, so the short `/c/<token>` URL (not a rewritten
  long one) is what the player returns to.
* **QR** is encoded in the browser (`qrcode`, dynamically imported only when the
  panel is opened) so no third-party image service sees the token. The CSP allows
  `img-src data:` for exactly this.
* **Expiry** comes from the server (`expiresAt`); the countdown is derived from it
  and an expired invite shows *New invite* instead of a dead copy button.

## Signed-in dashboard

`/` renders `PlayerDashboard` when a session exists (no redirect, so bookmarks and
back-navigation stay instant): quick-play queue tiles, the invite card, the game
in progress, recent results, a rating sparkline built only from real rating
history, the daily puzzle preview, open challenges, and the staked-match card
that reports the server's compliance state instead of offering a disabled
handshake.

## Device status strip

`web/src/components/DeviceStatusBar.tsx` measures latency against `/api/health`
every 15 s (visibility-aware), reads `navigator.connection` and the Battery Status
API where available, and renders nothing it cannot observe. Weak-connection and
low-battery nudges are once-per-session, dismissible, and clear themselves on
recovery. They are advisory only: they never gate a move or a queue join.

## Support pipeline

| Piece | Where |
| --- | --- |
| Public endpoint | `POST /api/support/tickets` (5 requests / 15 min, works signed out) |
| Operator list | `GET /api/admin/support` → Admin dashboard “support” tab |
| Storage | `support_tickets` (`server/db/migrations/011_support_tickets.sql`) |
| UI | `web/src/pages/SupportPage.tsx` — category chips, FAQ, automatic diagnostics |

A ticket stores the page, browser, viewport and measured latency at submission
time with the message, and returns a short reference (`RS-XXXXXX`) the player can
quote. Creation writes an `audit_events` row; signed-in players also receive a
notification that repeats the reference.

## Brand and launch

* `web/public/app-icon.svg` is the source of truth for the mark; run
  `node scripts/build-icons.mjs` to regenerate `icon-192.png`, `icon-512.png`,
  `icon-512-maskable.png` (padded for Android's circle crop) and
  `apple-touch-icon.png`, then the manifest already references them.
* `web/index.html` paints a branded splash before any JavaScript runs, with
  critical inline CSS so the first frame is never white. `web/public/theme-boot.js`
  resolves the stored theme before paint (external, so the CSP keeps no
  `unsafe-inline` for scripts). `web/src/main.tsx` fades the splash out two
  animation frames after the first React render.
* Static assets are cached immutably (`vercel.json` headers) and the service
  worker shell is `unichess-shell-v3`.
* **Booting is self-healing.** A missing hashed chunk must never be answered with
  the SPA document: the `vercel.json` fallback excludes `/assets`, `/pieces` and
  `/engine` so it 404s, and `web/public/sw.js` never stores a document at all
  (offline navigation gets the static `offline.html`, which references no build
  output). If the app still fails to boot — a stale document in a browser we do
  not control — the inline script in `web/index.html` notices a complete document
  that never handed the splash over, clears the service worker and every cache,
  and reloads once per tab; after that the player gets the explicit button. The
  CSP hash in `server/http/app.ts` must be recomputed from that script whenever it
  changes, and `tests/unit/boot-recovery.test.ts` fails if it is stale.

## Screenshots

`node scripts/shots.mjs` boots the production build against a throwaway PGlite
database and writes desktop/phone captures of the landing page, about, support,
play, and dashboard to `screenshots/` (gitignored). Use it before a redesign PR.
