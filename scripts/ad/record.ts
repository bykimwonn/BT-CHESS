/**
 * Records the UniChess advert: the real production build, driven like a player
 * would, captured a frame at a time.
 *
 * Usage:  npx tsx scripts/ad/record.ts [--probe]
 *
 * `--probe` writes one still per scene to media/probe/ so framing can be checked
 * without waiting for the whole capture. The full run writes frame sequences to
 * media/raw/<scene>/ plus a manifest that scripts/ad/build.mjs turns into the
 * finished film. Nothing here is faked in the UI: it is the shipped bundle,
 * seeded through the real game service, on a throwaway local database.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execSync } from 'node:child_process';

// The origin has to be known before the server modules are imported, because
// the CORS allowlist and cookie origin are read from the environment once, at
// import time. So pick a free port up front with a tiny synchronous probe.
const choosePort = (): number => {
  for (let port = 4400; port < 4460; port += 1) {
    try {
      execSync(
        `"${process.execPath}" -e "require('net').createServer().once('error',() => process.exit(1)).listen(${port}, '127.0.0.1', () => process.exit(0))"`,
        { stdio: 'ignore' },
      );
      return port;
    } catch { /* occupied, try the next one */ }
  }
  throw new Error('no free port in 4400-4459');
};
const PORT = choosePort();
process.env.NODE_ENV = 'development';
process.env.SESSION_SECRET = process.env.SESSION_SECRET ?? 'unichess-advert-session-secret-0123456789';
process.env.PUBLIC_ORIGIN = `http://127.0.0.1:${PORT}`;
// Also allow the origin tests/helpers.ts sends, so seeding can talk to the app.
process.env.CORS_ORIGINS = `http://127.0.0.1:${PORT},http://localhost:5173`;
process.env.LOG_LEVEL = 'error';
process.env.ENGINE_ENABLED = 'false';
process.env.OPERATING_MODE = 'test';
process.env.TEST_FUNDS_ENABLED = 'true';
process.env.EMAIL_PROVIDER = 'none';
process.env.COMPLIANCE_ACTIVATION_PATH = path.join(os.tmpdir(), 'unichess-ad-no-activation.json');

const root = path.resolve(import.meta.dirname, '../..');
const mediaDir = path.join(root, 'media');
const rawDir = path.join(mediaDir, 'raw');
const probeDir = path.join(mediaDir, 'probe');
const probe = process.argv.includes('--probe');

const { openDatabase } = await import('../../server/db/client.js');
const { runMigrations } = await import('../../server/db/migrate.js');
const { createContext } = await import('../../server/services/context.js');
const { createLogger } = await import('../../server/services/logger.js');
const { createHttpApp } = await import('../../server/http/app.js');
const { TestClient, fundUser, createStakedGame } = await import('../../tests/helpers.js');
const chromiumModule = await import('@sparticuz/chromium');
const chromium = chromiumModule.default;
const { inflate, setupLambdaEnvironment } = chromiumModule;
const { chromium: playwright } = await import('playwright-core');

interface Frame { index: number; at: number }
interface Scene { name: string; frames: Frame[] }

const scenes: Scene[] = [];

async function main() {
  if (probe) fs.rmSync(probeDir, { recursive: true, force: true });
  fs.mkdirSync(probe ? probeDir : rawDir, { recursive: true });
  const port = PORT;
  const base = `http://127.0.0.1:${port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unichess-ad-db-'));

  const db = await openDatabase({ driver: 'pglite', pgliteDir: dataDir } as never);
  await runMigrations(db);
  const log = createLogger();
  const ctx = createContext(db, log);
  // No Socket.IO server runs behind this http app, so every player would look
  // disconnected and the game service would void the demo game after 90s
  // (checkAbandonment). Both players count as present for the duration of the
  // shoot; the game state on film is otherwise untouched.
  ctx.games.presence = { isConnected: () => true };
  const app = createHttpApp(ctx, log, { serveWeb: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  console.log(`app on ${base}`);

  // ---------------------------------------------------------------- seeding
  const players = [
    { username: 'TendaiMoyo', display: 'Tendai Moyo', rating: 1724 },
    { username: 'RudoChikwanha', display: 'Rudo Chikwanha', rating: 1698 },
    { username: 'FaraiNcube', display: 'Farai Ncube', rating: 1552 },
    { username: 'TafadzwaKambwa', display: 'Tafadzwa Kambwa', rating: 1487 },
    { username: 'NyashaMutasa', display: 'Nyasha Mutasa', rating: 1611 },
  ];
  const ids: Record<string, string> = {};
  for (const player of players) {
    const client = new TestClient(base);
    const registered = await client.register(player.username, `${player.username.toLowerCase()}@example.com`);
    await client.post('/api/auth/verify-email', { token: registered.devVerificationToken });
    ids[player.username] = registered.user.id;
    await db.query('UPDATE profiles SET display_name = $2, rating = $3, games_played = $4 WHERE user_id = $1',
      [registered.user.id, player.display, player.rating, 40 + Math.round(player.rating / 100)]);
    await db.query('UPDATE users SET display_name = $2 WHERE id = $1', [registered.user.id, player.display]).catch(() => undefined);
  }
  const demo = ids.TendaiMoyo;
  await fundUser(ctx, demo, 2_450);
  await fundUser(ctx, demo, 1_500);
  // Saved payout details, so the wallet's cash-out panel looks like a real
  // player's rather than an empty form.
  const demoClient = new TestClient(base);
  await demoClient.login('tendaimoyo@example.com');
  await demoClient.patch('/api/me/mobile-money', {
    legalName: 'Tendai Moyo', mobileMoneyNumber: '+263771234567', provider: 'ecocash',
  }).then((result) => {
    if (result.status !== 200) console.warn('mobile money seed', result.status, JSON.stringify(result.body).slice(0, 200));
  });

  // A finished staked win the player won, so the result card carries a real
  // rating change and a settled pot.
  const finished = await createStakedGame(ctx, demo, ids.RudoChikwanha, 500);
  const opening = [
    ['e2', 'e4'], ['e7', 'e5'], ['g1', 'f3'], ['b8', 'c6'], ['f1', 'b5'], ['a7', 'a6'],
    ['b5', 'a4'], ['g8', 'f6'], ['e1', 'g1'], ['f8', 'e7'], ['f1', 'e1'], ['b7', 'b5'],
    ['a4', 'b3'], ['d7', 'd6'], ['c2', 'c3'], ['e8', 'g8'], ['h2', 'h3'], ['c6', 'b8'],
  ] as const;
  for (const [index, [from, to]] of opening.entries()) {
    const mover = index % 2 === 0 ? demo : ids.RudoChikwanha;
    await ctx.games.submitMove(mover, {
      gameId: finished.gameId, version: index + 1, from, to, nonce: `ad-fin-${index}`,
    });
  }
  await ctx.games.resign(ids.RudoChikwanha, finished.gameId);

  // Twenty plies of a Queen's Gambit Declined, so it is White's (the player's)
  // move when the camera arrives and the board is genuinely interactive.
  // A long clock on purpose: the capture walks through the game screen for
  // several minutes, and a 3+2 flag would fall before the camera got there.
  const live = await createStakedGame(ctx, demo, ids.FaraiNcube, 500, 500, {
    category: 'rapid', baseMs: 900_000, incrementMs: 10_000,
  });
  const liveLine = [
    ['d2', 'd4'], ['g8', 'f6'], ['c2', 'c4'], ['e7', 'e6'], ['b1', 'c3'], ['f8', 'b4'],
    ['e2', 'e3'], ['e8', 'g8'], ['f1', 'd3'], ['d7', 'd5'], ['g1', 'f3'], ['c7', 'c5'],
    ['e1', 'g1'], ['b8', 'c6'], ['a2', 'a3'], ['b4', 'c3'], ['b2', 'c3'], ['d5', 'c4'],
    ['d3', 'c4'], ['d8', 'c7'],
  ] as const;
  for (const [index, [from, to]] of liveLine.entries()) {
    const mover = index % 2 === 0 ? demo : ids.FaraiNcube;
    await ctx.games.submitMove(mover, {
      gameId: live.gameId, version: index + 1, from, to, nonce: `ad-live-${index}`,
    });
  }

  // Open challenges, so the lobby has real opponents and real stakes on it.
  // Money challenges need the exact disclosed terms accepted, so ask for the
  // quote first and echo its hash back.
  for (const poster of ['RudoChikwanha', 'TafadzwaKambwa', 'NyashaMutasa']) {
    const client = new TestClient(base);
    await client.login(`${poster.toLowerCase()}@example.com`);
    await fundUser(ctx, ids[poster], 2_000);
    const draft = {
      kind: 'open' as const,
      timeControl: { category: 'blitz' as const, baseMs: 180_000, incrementMs: 2_000 },
      stakeCents: poster === 'NyashaMutasa' ? 1_000 : 500,
      ratingRange: 400,
      creatorColor: 'random' as const,
      rated: true,
    };
    const quote = await client.post('/api/competitions/quote', { context: 'challenge', ...draft });
    const created = await client.post('/api/challenges', {
      ...draft, acceptedTermsHash: quote.body?.termsHash,
    });
    if (created.status !== 201) {
      console.warn('challenge failed', poster, created.status, JSON.stringify(created.body).slice(0, 400));
      console.warn('quote said', quote.status, JSON.stringify(quote.body).slice(0, 400));
    }
  }

  // --------------------------------------------------------------- capture
  await inflate(path.join(root, 'node_modules', '@sparticuz', 'chromium', 'bin', 'al2023.tar.br'));
  setupLambdaEnvironment(path.join(os.tmpdir(), 'al2023', 'lib'));
  const executablePath = await chromium.executablePath();
  const safeArgs = chromium.args.filter((arg) => !/--single-process|--disable-web-security|--no-zygote|--disable-site-isolation-trials|--headless/.test(arg));
  const browser = await playwright.launch({ executablePath, headless: true, args: [...safeArgs, '--no-sandbox', '--no-zygote'] });

  try {
    const context = await browser.newContext({
      viewport: { width: 540, height: 960 }, deviceScaleFactor: 2,
      isMobile: true, hasTouch: true, timezoneId: 'Africa/Harare', locale: 'en-ZW',
      colorScheme: 'dark',
    });
    const page = await context.newPage();
    page.on('pageerror', (error) => console.warn('page error:', String(error).slice(0, 200)));

    // Sign in off camera: the film is about what the product does, not typing a
    // password.
    await page.goto(`${base}/auth`, { waitUntil: 'load' });
    // The bundle has to hydrate before the form exists; on a cold start that can
    // take a few seconds longer than the first paint.
    await page.waitForSelector('input[placeholder="you@example.com"]', { timeout: 45000 });
    await page.getByPlaceholder('you@example.com').fill('tendaimoyo@example.com');
    const passwords = page.locator('input[type="password"]');
    await passwords.nth(0).fill('Password123!');
    await page.locator('button[type="submit"]').click();
    await page.waitForTimeout(1500);

    let scene: Scene | null = null;
    const begin = (name: string) => {
      scene = { name, frames: [] };
      scenes.push(scene);
      if (!probe) fs.mkdirSync(path.join(rawDir, name), { recursive: true });
      return scene;
    };
    // Probe stills are numbered per shot rather than per frame, so one probe run
    // shows every beat of the storyboard.
    let probeShots = 0;
    const grab = async () => {
      if (!scene) throw new Error('no scene');
      const index = probe ? probeShots++ : scene.frames.length;
      const file = probe
        ? path.join(probeDir, `${scene.name}-${String(index).padStart(2, '0')}.png`)
        : path.join(rawDir, scene.name, `f${String(index).padStart(4, '0')}.jpg`);
      await page.screenshot({
        path: file, animations: 'disabled',
        ...(probe ? {} : { type: 'jpeg' as const, quality: 86 }),
      });
      if (probe) return;
      scene.frames.push({ index, at: Date.now() });
    };
    const endScene = async () => { if (probe) await grab(); };
    /**
     * Stop capturing while the next screen boots. Every hard navigation shows the
     * app's splash for a second and, briefly, the signed-out shell — neither
     * belongs in the film, and this way they cost nothing but time.
     */
    const pause = () => { scene = null; };

    // ---------------------------------------------------------------- capture
    // One screenshot per frame is far too slow — the previous cut managed six or
    // seven frames a second, which is what made the motion read as sluggish. The
    // compositor here paints at 60 fps, so we let Chromium stream its own frames
    // over CDP and keep the newest one on a steady 30 fps beat. Frames keep
    // arriving while the page is still or animating, so the picture is never
    // starved, and the edit gets a sequence it can retime without juddering.
    const FRAME_MS = 33;
    let screencast: { send: (method: string, params?: Record<string, unknown>) => Promise<unknown> } | null = null;
    let paintWriter: NodeJS.Timeout | null = null;
    if (!probe) {
      const cdp = await context.newCDPSession(page);
      let newest: Buffer | null = null;
      let last: Buffer | null = null;
      cdp.on('Page.screencastFrame', (frame: { data: string; sessionId: number }) => {
        newest = Buffer.from(frame.data, 'base64');
        cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => undefined);
      });
      await cdp.send('Page.startScreencast', {
        format: 'jpeg', quality: 90, maxWidth: 1080, maxHeight: 1920, everyNthFrame: 1,
      });
      screencast = cdp;
      paintWriter = setInterval(() => {
        if (!scene) return;
        const frame = newest ?? last;
        if (!frame) return;
        newest = null;
        last = frame;
        const file = path.join(rawDir, scene.name, `f${String(scene.frames.length).padStart(4, '0')}.jpg`);
        try {
          fs.writeFileSync(file, frame);
        } catch {
          return;
        }
        scene.frames.push({ index: scene.frames.length, at: Date.now() });
      }, FRAME_MS);
    }

    // The capture runs in real time, so the pace has to match the narration it
    // will be cut against. AD_PACE nudges every hold and drift without changing
    // the storyboard.
    const pace = Number(process.env.AD_PACE ?? '1') || 1;
    const hold = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms * pace));

    /**
     * Scroll by `px` over `ms`, one animation frame at a time. Sent as a string
     * expression rather than a page function: the TypeScript transform injects a
     * helper into function bodies that Chromium cannot resolve.
     */
    const drift = (px: number, ms = 1100) => page.evaluate(`new Promise((resolve) => {
      const startY = window.scrollY;
      const began = performance.now();
      const distance = ${px};
      const duration = ${Math.round(ms * pace)};
      const step = (now) => {
        const t = Math.min(1, (now - began) / duration);
        const eased = t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2;
        window.scrollTo(0, startY + distance * eased);
        if (t < 1) requestAnimationFrame(step); else resolve();
      };
      requestAnimationFrame(step);
    })`) as Promise<void>;

    // S1 — the dashboard, drifting down past the hero.
    await pause();
    await page.goto(base, { waitUntil: 'domcontentloaded' });
    // Signed in, so `/` is the player dashboard (the landing hero is the
    // signed-out view, and it can flash by before the session resolves).
    await page.waitForSelector('.dashboard-hero', { timeout: 20000 });
    await hold(600);
    begin('01-hero');
    await hold(900);
    await drift(180, 2400);
    await hold(700);
    await endScene();

    // S2 — into the lobby.
    await pause();
    await page.getByRole('link', { name: /^Play$/ }).first().click().catch(async () => {
      await page.goto(`${base}/play`, { waitUntil: 'domcontentloaded' });
    });
    await page.waitForSelector('[data-testid="quick-match"]', { timeout: 20000 });
    await hold(400);
    begin('02-lobby');
    await hold(900);
    await drift(300, 4200);
    await hold(700);
    await endScene();

    // S3 — choosing the entry, with the fair-play line on screen.
    begin('03-entry');
    await page.evaluate(() => {
      const stake = document.querySelector('.stake-option');
      stake?.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
    });
    await hold(500);
    const stakeButton = page.locator('.stake-option').filter({ hasText: /^\$5$/ }).first();
    await stakeButton.click({ timeout: 8000 }).catch(() => undefined);
    await hold(1200);
    // Accept the disclosed terms, so the shot ends on a game that is ready to post.
    await page.locator('input[type="checkbox"]').first().check({ timeout: 6000 }).catch(() => undefined);
    await hold(600);
    await drift(150, 1500);
    await page.evaluate(() => {
      document.querySelector('.pot-breakdown, .pot-card, [data-testid="pot-breakdown"]')
        ?.scrollIntoView({ block: 'start', behavior: 'instant' as ScrollBehavior });
    });
    await hold(400);
    await drift(190, 3000);
    await hold(700);
    await endScene();

    // S4 — a real game on the board, one move played by tapping.
    await pause();
    // Wind both clocks back to a full fifteen minutes: the seeded moves were
    // played minutes ago, and a clock that jumps eight minutes on camera reads
    // as a glitch. From here it counts down for real.
    await db.query(
      'UPDATE games SET white_clock_ms = 900000, black_clock_ms = 900000, turn_started_at = now() WHERE id = $1',
      [live.gameId],
    );
    await page.goto(`${base}/game/${live.gameId}`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForSelector('.board-container', { timeout: 20000 }).catch(() => undefined);
    await page.waitForSelector('[data-square="d1"]', { timeout: 20000 }).catch(() => undefined);
    await hold(700);
    begin('04-board');
    await hold(900);
    // Play a real move by tapping the board: the queen steps out to b3.
    await page.locator('[data-square="d1"]').click({ timeout: 8000 }).catch(() => undefined);
    await hold(700);
    await page.locator('[data-square="b3"]').click({ timeout: 8000 }).catch(() => undefined);
    await hold(1000);
    // Down to the move list, so the film shows the game being recorded.
    await drift(430, 1200);
    await hold(500);
    await endScene();

    // S5 — the result card and the settled entry.
    await pause();
    await page.goto(`${base}/game/${finished.gameId}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="result-card"]', { timeout: 20000 }).catch(() => undefined);
    await hold(500);
    await page.evaluate(() => {
      document.querySelector('[data-testid="result-card"]')?.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
    });
    await hold(400);
    begin('05-result');
    await hold(600);
    await drift(120, 900);
    await hold(900);
    await endScene();

    // S6 — the wallet: balance, then the ledger behind it.
    await pause();
    await page.goto(`${base}/wallet`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('text=Available', { timeout: 20000 }).catch(() => undefined);
    await hold(800);
    begin('06-wallet');
    await hold(700);
    await page.evaluate(() => {
      const note = document.querySelector('.wallet-mode-note');
      if (note) window.scrollBy({ top: note.getBoundingClientRect().height + 8, behavior: 'instant' as ScrollBehavior });
    });
    await hold(500);
    await page.getByRole('button', { name: /^Withdraw$/ }).first().click().catch(() => undefined);
    await hold(900);
    await page.getByRole('button', { name: /^History$/ }).first().click().catch(() => undefined);
    await hold(800);
    // Past the filters, to the ledger rows themselves.
    await drift(320, 1300);
    await hold(600);
    await endScene();

    // S7 — where the skill comes from: review, ladder, puzzles.
    await pause();
    await page.goto(`${base}/analysis?gameId=${finished.gameId}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.board-container, [data-testid="analysis-board"]', { timeout: 15000 }).catch(() => undefined);
    await hold(500);
    begin('07-analysis');
    await hold(200);
    // Just past the board: the review / engine / import tabs and the move list.
    await drift(180, 900);
    await endScene();

    await pause();
    await page.goto(`${base}/leaderboard`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('table', { timeout: 15000 }).catch(() => undefined);
    await hold(500);
    begin('08-ladder');
    await hold(200);
    await drift(220, 900);
    await endScene();

    await pause();
    await page.goto(`${base}/puzzles`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.puzzle-board, [data-testid="puzzle"], .board-container', { timeout: 15000 }).catch(() => undefined);
    await hold(500);
    begin('09-puzzles');
    await hold(200);
    await drift(220, 1000);
    await endScene();

    // S10 — the end card. Rendered in the browser so it matches the app's type
    // and palette, with the credit the founder asked for.
    begin('10-endcard');
    const mark = fs.readFileSync(path.join(root, 'web/public/brand-mark.png')).toString('base64');
    await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>
      html,body{margin:0;height:100%;background:#0d1024;color:#eef1ff;
        font-family:'DejaVu Serif',Georgia,serif;display:grid;place-items:center;overflow:hidden}
      .wrap{text-align:center;padding:0 48px;animation:rise 1500ms cubic-bezier(.2,.7,.2,1) both,push 12000ms linear both}
      @keyframes rise{from{opacity:0;transform:translateY(18px)}to{opacity:1;transform:none}}
      @keyframes push{from{scale:1}to{scale:1.035}}
      img{width:132px;height:132px;border-radius:30px;animation:rise 1800ms cubic-bezier(.2,.7,.2,1) both}
      h1{margin:26px 0 8px;font-size:46px;letter-spacing:-.02em;font-weight:400}
      .tag{font-family:'DejaVu Sans',ui-sans-serif,sans-serif;font-size:15px;letter-spacing:.16em;
        text-transform:uppercase;color:#9aa3cc}
      .rule{width:132px;height:3px;margin:26px auto;border-radius:3px;
        background:linear-gradient(90deg,#2563eb,#f59e0b 62%,#f43f5e)}
      .credit{font-family:'DejaVu Sans',ui-sans-serif,sans-serif;font-size:17px;line-height:1.6;color:#dce3ff}
      .credit b{font-weight:700}
      .fine{font-family:'DejaVu Sans',ui-sans-serif,sans-serif;font-size:11px;color:#6f7aa6;margin-top:26px}
    </style></head><body><div class="wrap">
      <img src="data:image/png;base64,${mark}" alt="">
      <h1>UniChess</h1>
      <div class="tag">Play for something</div>
      <div class="rule"></div>
      <div class="credit">Built in Zimbabwe by<br><b>BT Software Solutions</b><br><span style="color:#9aa3cc">founded by Bongani Tshuma</span></div>
      <div class="fine">Demo build · figures illustrative</div>
    </div></body></html>`);
    await hold(9000);
    await endScene();

    if (paintWriter) clearInterval(paintWriter);
    if (screencast) await screencast.send('Page.stopScreencast').catch(() => undefined);
  } finally {
    await browser.close().catch(() => undefined);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  }

  const manifest = scenes.map((entry) => ({
    name: entry.name,
    frames: entry.frames.length,
    durationMs: entry.frames.length ? entry.frames[entry.frames.length - 1].at - entry.frames[0].at : 0,
    times: entry.frames.map((frame) => frame.at - entry.frames[0].at),
  }));
  fs.writeFileSync(path.join(probe ? probeDir : rawDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(manifest.map((entry) => `${entry.name}: ${entry.frames} frames / ${entry.durationMs}ms`).join('\n'));
}

main().catch((error) => { console.error(error); process.exit(1); });
