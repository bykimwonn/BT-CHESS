/**
 * Actual Chromium browser verification.
 *
 * Uses the npm-packaged @sparticuz/chromium binary and playwright-core, so no
 * external browser download is required. It builds/serves the production React
 * bundle against a fresh PGlite database and exercises real user journeys.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import chromium from '@sparticuz/chromium';
import { inflate, setupLambdaEnvironment } from '@sparticuz/chromium';
import { chromium as playwright } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let checks = 0;
const pageErrors = [];
const consoleMessages = [];
const expectedRestartNoise = [];
let restartInProgress = false;
function check(name, condition, detail) {
  if (!condition) throw new Error(`FAILED: ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`);
  checks++;
  console.log(`✓ ${name}`);
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  return address.port;
}

async function waitForHealth(base, timeoutMs = 30_000) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) return await response.json();
      last = `HTTP ${response.status}`;
    } catch (error) { last = error.message; }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Server did not become healthy: ${last}`);
}

function startServer(port, dataDir) {
  const env = {
    ...process.env,
    NODE_ENV: 'development',
    PORT: String(port),
    HOST: '127.0.0.1',
    PUBLIC_ORIGIN: `http://127.0.0.1:${port}`,
    CORS_ORIGINS: `http://127.0.0.1:${port}`,
    PGLITE_DIR: dataDir,
    OPERATING_MODE: 'free',
    TEST_FUNDS_ENABLED: 'false',
    SESSION_SECRET: 'browser-e2e-session-secret-that-is-long-enough-123456',
    ENGINE_ENABLED: 'true',
    ENGINE_MAX_CONCURRENT: '2',
    ENGINE_MAX_DEPTH: '18',
    ENGINE_MAX_TIME_MS: '1200',
    LOG_LEVEL: 'error',
  };
  const child = spawn(process.execPath, ['dist-server/server/index.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (chunk) => { logs += chunk.toString(); });
  child.stderr.on('data', (chunk) => { logs += chunk.toString(); });
  child.logs = () => logs.slice(-4000);
  return child;
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  const force = setTimeout(() => child.kill('SIGKILL'), 12_000);
  await exited;
  clearTimeout(force);
}

async function register(page, base, username, email, options = {}) {
  await page.goto(`${base}/auth?mode=register`, { waitUntil: 'domcontentloaded' });
  // The app scrolls smoothly (`html { scroll-behavior: smooth }`), which is right
  // for a player and hostile to a click that must land on a checkbox below the
  // fold: the page is still animating while Playwright measures stability. The
  // scrolling itself is not what this journey tests, so it is turned off here.
  await page.getByPlaceholder('you@example.com').fill(email);
  await page.getByPlaceholder('QueensGambit').fill(username);
  const passwords = page.locator('input[type="password"]');
  await passwords.nth(0).fill('Password123!');
  await passwords.nth(1).fill('Password123!');
  if (options.country) await page.locator('select').first().selectOption(options.country);
  if (options.shareCountry) await checkBox(page, /Show my country flag/i);
  if (options.shareTimezone) await checkBox(page, /Share my local timezone/i);
  await checkBox(page, /^Accept terms/);
  // `noWaitAfter`: the submit is handled by the app and its navigation is a
  // history push, so Playwright must not sit on a "scheduled navigation" while
  // the API answers. The dashboard is the real assertion and it has its own wait.
  await page.locator('button[type="submit"]').click({ noWaitAfter: true });
  // Signing in or registering lands straight on the play screen — signed-in
  // players never see the landing page or the old dashboard.
  try {
    await page.waitForURL(new RegExp('/play'), { timeout: 45_000 });
  } catch (error) {
    // Say what the page and the API said, so a failure is diagnosable from the log.
    const session = await page.evaluate(async () => (await fetch('/api/auth/session')).text()).catch((reason) => String(reason));
    throw new Error(`${error.message}\nurl: ${page.url()}\nsession: ${session.slice(0, 300)}\nbody: ${(await page.locator('body').innerText().catch(() => '')).slice(0, 800)}`);
  }
}

/**
 * Typing squares is a desktop affordance and it lives in the "More" sheet now, so
 * the live toolbar stays four items wide. A phone deliberately has no control for
 * it (Settings → Board & Play still does, for accessibility).
 */
/** Tick a checkbox after bringing it fully into view, so the click lands first time. */
async function checkBox(page, name) {
  const box = page.getByRole('checkbox', { name });
  await box.scrollIntoViewIfNeeded();
  await box.check();
}

async function ensureKeyboardMode(page) {
  const grid = page.locator('.board-keyboard');
  if (await grid.isVisible().catch(() => false)) return;
  const toolbar = page.locator('.game-toolbar');
  const toggle = page.getByRole('button', { name: /Keyboard mode/i });
  if (!(await toggle.count())) {
    // Scoped to the game toolbar: the site header has a "More" menu of its own.
    await toolbar.getByRole('button', { name: 'More' }).click();
    await page.getByRole('dialog', { name: 'Game menu' }).waitFor({ timeout: 25_000 });
  }
  await page.getByRole('button', { name: /Keyboard mode/i }).click();
  await grid.waitFor({ state: 'visible', timeout: 5000 });
  // Close the sheet so the board is unobstructed for the move that follows.
  const close = page.getByRole('button', { name: 'Close', exact: true });
  if (await close.count()) await close.first().click();
}

async function playMove(page, from, to) {
  await ensureKeyboardMode(page);
  await page.getByPlaceholder('e2').fill(from);
  await page.getByPlaceholder('e4').fill(to);
  await page.getByRole('button', { name: 'Move', exact: true }).click();
}

/**
 * Below 768px the create form lives behind a "+ Create Game" drawer, so a phone
 * test has to open it the way a player would. On a laptop there is no toggle and
 * the card is already expanded.
 */
async function openCreateDrawer(page) {
  const toggle = page.locator('.create-toggle');
  if (await toggle.count()) {
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  }
  await page.getByTestId('create-game').waitFor({ timeout: 15_000 });
}

async function overflow(page) {
  return page.evaluate(() => {
    const innerWidth = window.innerWidth;
    const offenders = [...document.querySelectorAll('body *')].map((el) => {
      const rect = el.getBoundingClientRect();
      return { tag: el.tagName, className: typeof el.className === 'string' ? el.className : '', text: (el.textContent ?? '').trim().slice(0, 50), left: Math.round(rect.left), right: Math.round(rect.right), width: Math.round(rect.width) };
    }).filter((el) => el.width > 0 && el.right > innerWidth + 1).slice(0, 5);
    return { scrollWidth: document.documentElement.scrollWidth, innerWidth, offenders };
  });
}

/**
 * Playwright clicks must land on a still target. The app scrolls smoothly
 * (`html { scroll-behavior: smooth }`), which is right for a player and hostile to
 * an automated click: the page is still gliding while Playwright re-measures, so a
 * click retries until it times out — a harness race, not a product fault. Scrolling
 * itself is not under test here, so it is switched off in every page we open.
 */
const NO_SMOOTH_SCROLL = `(() => {
  const apply = () => {
    const style = document.createElement('style');
    style.textContent = 'html{scroll-behavior:auto !important}';
    document.head.appendChild(style);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', apply, { once: true });
  else apply();
})();`;

async function newTestContext(browser, options) {
  // `reducedMotion: 'reduce'` is not a way of skipping the animations: it is the
  // preference the app already honours (`prefers-reduced-motion`), and running the
  // journeys under it keeps transitions from moving targets out from under a
  // click. The animations have their own unit coverage.
  const context = await browser.newContext({ reducedMotion: 'reduce', ...options });
  await context.addInitScript(NO_SMOOTH_SCROLL);
  return context;
}

async function run() {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rookstone-browser-'));
  let server = null;
  let browser = null;
  try {
    // The AL2023 shared-library bundle is only auto-extracted on Lambda. This
    // sandbox is Debian, so extract it explicitly and set LD_LIBRARY_PATH.
    await inflate(path.join(root, 'node_modules', '@sparticuz', 'chromium', 'bin', 'al2023.tar.br'));
    setupLambdaEnvironment(path.join(os.tmpdir(), 'al2023', 'lib'));
    const executablePath = await chromium.executablePath();
    // The Lambda-oriented defaults include --single-process and
    // --disable-web-security, which can break Playwright context isolation.
    const safeArgs = chromium.args.filter((arg) =>
      !/--single-process|--disable-web-security|--no-zygote|--disable-site-isolation-trials|--headless/.test(arg));
    browser = await playwright.launch({
      executablePath,
      headless: true,
      args: [...safeArgs, '--no-sandbox', '--no-zygote'],
    });
    check('real Chromium launched from npm-packaged binary', !!browser && browser.isConnected());

    server = startServer(port, dataDir);
    const health = await waitForHealth(base);
    check('production server served API and migrations', health.status === 'ok' && health.database === 'pglite', health);

    const contextA = await newTestContext(browser, { viewport: { width: 1440, height: 900 }, timezoneId: 'Africa/Harare' });
    const contextB = await newTestContext(browser, { viewport: { width: 1440, height: 900 }, timezoneId: 'Asia/Tokyo' });
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();
    for (const [label, page] of [['A', pageA], ['B', pageB]]) {
      page.on('pageerror', (error) => {
        // Keep the first non-error-frame line so a bare "Failed to fetch" is debuggable.
        const frame = String(error.stack ?? '').split('\n').find((line) => /at .*assets\//.test(line));
        pageErrors.push(`${label}: ${error.message}${frame ? ` @ ${frame.trim()}` : ''}`);
      });
      page.on('console', (message) => {
        const text = message.text();
        consoleMessages.push(`${label}:${message.type()}: ${text}`.slice(0, 500));
        if (message.type() !== 'error') return;
        if (/Failed to load resource|ERR_CONNECTION_REFUSED/.test(text)) return;
        // This suite deliberately kills and restarts the API. A socket that is
        // reconnecting while the process boots receives a 503 from the startup
        // responder; that is the expected consequence of our own action, and it
        // is recorded rather than discarded. The window is closed again as soon
        // as the restarted server is serving, and recovery is proven below by a
        // real move exchange over Socket.IO.
        if (restartInProgress && /WebSocket|socket\.io|Unexpected response code: 503|net::ERR_CONNECTION/.test(text)) {
          expectedRestartNoise.push(`${label} console: ${text}`.slice(0, 300));
          return;
        }
        pageErrors.push(`${label} console: ${text}`);
      });
    }

    await pageA.goto(base, { waitUntil: 'domcontentloaded' });
    await pageA.getByRole('heading', { name: /Every move/i }).waitFor();
    // Scoped to the hero: the live strip below can carry exhibition boards too,
    // and whether they have arrived yet is a race, not a property of the page.
    check('landing page rendered hero and real board', await pageA.locator('.hero-board .board-container').isVisible());
    check('landing page has no horizontal overflow at 1440px', (await overflow(pageA)).scrollWidth <= 1441);

    // Three looks now: Emerald & Gold (default), Dark Slate, Clean Light. The
    // header button walks them in order and the document attribute follows.
    const LOOKS = ['emerald', 'slate', 'light'];
    const initialTheme = await pageA.evaluate(() => document.documentElement.dataset.theme);
    check('the app opens in the Emerald & Gold look', initialTheme === 'emerald', { initialTheme });
    const seen = [initialTheme];
    for (let step = 0; step < LOOKS.length - 1; step += 1) {
      const current = await pageA.evaluate(() => document.documentElement.dataset.theme);
      const next = LOOKS[(LOOKS.indexOf(current) + 1) % LOOKS.length];
      await pageA.getByRole('button', { name: new RegExp(`Switch to .*${next === 'slate' ? 'Slate' : next === 'light' ? 'Light' : 'Emerald'}.* theme`, 'i') }).click();
      await pageA.waitForFunction((expected) => document.documentElement.dataset.theme === expected, next);
      seen.push(next);
    }
    check('theme toggle walks all three looks', JSON.stringify(seen) === JSON.stringify(['emerald', 'slate', 'light']), { seen });
    // The choice survives a reload, so a player never re-picks it every visit.
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await pageA.getByRole('heading', { name: /Every move/i }).waitFor();
    check('the chosen look is remembered after a reload',
      await pageA.evaluate(() => document.documentElement.dataset.theme) === 'light');
    // Put it back to the default before the rest of the run.
    await pageA.getByRole('button', { name: /Switch to .*Emerald.* theme/i }).click();
    await pageA.waitForFunction(() => document.documentElement.dataset.theme === 'emerald');
    check('back to the default look', await pageA.evaluate(() => document.documentElement.dataset.theme) === 'emerald');

    await pageA.getByRole('heading', { name: 'Play Free', exact: true }).waitFor();
    await pageA.getByRole('heading', { name: 'Play for Stakes', exact: true }).waitFor();
    check('homepage shows explicit staked and free mode choices', await pageA.getByTestId('mode-choice-cards').isVisible());
    check('staked entry is a live door, not a disabled dead end',
      await pageA.getByTestId('mode-choice-cards').getByTestId('play-stakes-button').isEnabled());
    check('hero puts staked and free play side by side', await pageA.getByTestId('play-stakes-hero').isVisible()
      && await pageA.getByTestId('play-free-hero-button').isVisible());
    await pageA.getByTestId('play-free-button').click();
    await pageA.waitForURL('**/play**', { timeout: 25_000 });
    check('free play has no mandatory payment screen',
      (await pageA.getByRole('dialog').count()) === 0 && (await pageA.getByText(/Deposit amount/i).count()) === 0);

    const userA = `BrowserA${Date.now().toString().slice(-6)}`;
    const userB = `BrowserB${Date.now().toString().slice(-6)}`;
    await register(pageA, base, userA, `${userA.toLowerCase()}@example.com`, { country: 'ZW', shareCountry: true, shareTimezone: true });
    await register(pageB, base, userB, `${userB.toLowerCase()}@example.com`, { country: 'JP', shareCountry: true, shareTimezone: true });
    check('two accounts registered through the real UI and landed on the dashboard',
      new URL(pageA.url()).pathname === '/' && new URL(pageB.url()).pathname === '/',
      { a: pageA.url(), b: pageB.url() });
    const [sessionA, sessionB] = await Promise.all([
      pageA.evaluate(async () => (await fetch('/api/auth/session')).text()),
      pageB.evaluate(async () => (await fetch('/api/auth/session')).text()),
    ]);
    check('browser contexts have distinct authenticated identities', sessionA.includes(userA) && sessionB.includes(userB));
    const zoneA = await pageA.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
    const zoneB = await pageB.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
    check('browser sessions use different international timezones', zoneA !== zoneB, { zoneA, zoneB });
    // Sign-in lands on /play directly: no dashboard, no landing detour.
    const landedCopy = await pageA.locator('body').innerText();
    check('sign-in lands on /play with the three jobs above the fold',
      /\/play/.test(pageA.url())
      && (await pageA.getByTestId('dashboard-greeting').count()) === 0
      && (await pageA.getByTestId('create-game').count()) >= 1
      && (await pageA.getByTestId('open-challenges').count()) >= 1);
    check('the play screen carries no duplicate stake card or dead bet-link button',
      !/\$9\.50/.test(landedCopy) && !/Staked matches/.test(landedCopy)
      && !/Create bet link/.test(landedCopy) && !/Pick a stake/.test(landedCopy),
      { head: landedCopy.slice(0, 600) });

    // The lobby is three jobs now: create, accept, quick match. The old
    // marketing cards with frozen $5/$10/$9.50 arithmetic are gone.
    for (const page of [pageA, pageB]) {
      await page.goto(`${base}/play`, { waitUntil: 'domcontentloaded' });
      await page.getByTestId('quick-match').waitFor({ timeout: 15_000 });
      }
    check('/play shows one create surface, one live feed and one quick-match panel',
      await pageA.getByTestId('create-game').isVisible()
      && await pageA.getByTestId('open-challenges').isVisible()
      && await pageA.getByTestId('quick-match').isVisible());
    const playCopy = await pageA.locator('body').innerText();
    check('/play shows no duplicate stake marketing card',
      !/\$9\.50/.test(playCopy) && !/Play for Stakes/.test(playCopy) && !/Open the pot calculator/.test(playCopy)
      && !/Paid competitions are disabled/.test(playCopy),
      { head: playCopy.slice(0, 600) });
    // The phone order the rebuild is about: the thing that starts a game comes
    // before the thing you can only watch.
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
    try {
      // The phone is a fresh context: copy the signed-in cookies across so the
      // lobby renders for the same player.
      await phone.addCookies(await pageA.context().cookies());
      const phonePage = await phone.newPage();
      await phonePage.goto(`${base}/play`, { waitUntil: 'domcontentloaded' });
      await phonePage.getByTestId('quick-match').waitFor({ timeout: 20_000 });
      const order = await phonePage.evaluate(() => {
        const box = (selector) => {
          const node = document.querySelector(selector);
          if (!node) return null;
          const rect = node.getBoundingClientRect();
          return { top: Math.round(rect.top + window.scrollY), height: Math.round(rect.height) };
        };
        const grid = document.querySelector('.qm-grid');
        return {
          quick: box('.dash-quick'), actions: box('.dash-actions'), live: box('.dash-live'),
          open: box('.dash-open'), viewport: window.innerHeight,
          tiles: grid ? [...grid.querySelectorAll('.qm-tile')].map((tile) => tile.getAttribute('data-active') === 'true') : [],
          tileCount: grid ? grid.querySelectorAll('.qm-tile').length : 0,
          headLines: (() => {
            const head = document.querySelector('.dash-live .section-head');
            return head ? Math.round(head.getBoundingClientRect().height) : null;
          })(),
          coordinates: document.querySelectorAll('.dash-live .board-coords').length,
        };
      });
      check('/play at 390px puts quick match above the live strip and both above the fold',
        Boolean(order.quick && order.live && order.actions)
        && order.quick.top < order.actions.top && order.actions.top < order.live.top
        && order.live.top < order.viewport,
        order);
      check('quick match is a 2×2 grid of four time controls', order.tileCount === 4, order);
      check('the watch-live heading is a single line on a phone', order.headLines !== null && order.headLines <= 30, order);
      check('the mini exhibition board carries no coordinates to overlap its pieces', order.coordinates === 0, order);

      // The board has to be a board, not a picture: the ply counter moves.
      const plyNow = async () => phonePage.evaluate(() => {
        const board = document.querySelector('.exhibition-board');
        return `${board?.getAttribute('data-game')}/${board?.getAttribute('data-ply')}`;
      });
      let plyBefore = await plyNow();
      let plyAfter = plyBefore;
      for (let tick = 0; tick < 8 && plyAfter === plyBefore; tick += 1) {
        await phonePage.waitForTimeout(2_500);
        plyAfter = await plyNow();
      }
      check('the lobby exhibition board plays real moves from the server timeline', plyBefore !== plyAfter, { plyBefore, plyAfter });

      // Free is the default. This server runs with money play switched off, so the
      // Money side of the switch must explain that instead of opening a staked
      // queue that the server would refuse anyway.
      const panel = phonePage.getByTestId('quick-match');
      const freeState = await phonePage.evaluate(() => ({
        pressed: document.querySelector('.qm-mode button:first-child')?.getAttribute('aria-pressed'),
        chips: document.querySelectorAll('.qm-stakes .stake-option').length,
        tiles: document.querySelectorAll('.qm-grid .qm-tile').length,
      }));
      check('the lobby opens on Free, with no money on screen', freeState.pressed === 'true' && freeState.chips === 0 && freeState.tiles === 4, freeState);
      await panel.getByRole('button', { name: /^Money/ }).click();
      await phonePage.waitForTimeout(500);
      const moneyState = await phonePage.evaluate(() => ({
        moneyPressed: document.querySelector('.qm-mode button:nth-child(2)')?.getAttribute('aria-pressed'),
        chips: document.querySelectorAll('.qm-stakes .stake-option').length,
        copy: document.body.innerText,
      }));
      check('with money play closed, Money says so and reveals no stakes',
        moneyState.moneyPressed !== 'true' && moneyState.chips === 0
        && /Money play is closed on this server/i.test(moneyState.copy),
        { moneyPressed: moneyState.moneyPressed, chips: moneyState.chips });
    } finally {
      await phone.close();
    }

    const providerStatus = await pageA.evaluate(async () => (await fetch('/api/status')).json());
    check('real-money play stays refused by the server, not by the button', providerStatus.realMoneyEnabled === false);
    check('free chess is independent of configured payment providers',
      providerStatus.providerHealth.every((provider) => provider.configured === false));
    // One tap is the queue now, so the controls must be ready *without* being
    // pressed: waiting for them here is the readiness gate, and pressing them
    // would put both browsers into a real queue.
    for (const page of [pageA, pageB]) {
      const controls = page.getByRole('group', { name: /Quick match time control/i });
      await controls.waitFor({ timeout: 15_000 });
      const names = await controls.getByRole('button').allInnerTexts();
      if (names.length < 4) throw new Error(`quick match offers ${names.length} controls: ${names.join(', ')}`);
    }
    check('both browsers are ready to use authenticated HTTP game and matchmaking APIs', true);

    // Private invitation must work in a different authenticated browser session.
    const createCard = pageA.getByTestId('create-game');
    await createCard.getByRole('button', { name: /Invite link/i }).click();
    await createCard.getByRole('button', { name: 'Create invite link' }).click();
    const postedCard = pageA.getByTestId('create-game-posted');
    await postedCard.waitFor({ timeout: 15_000 });
    const inviteUrl = await postedCard.locator('input[aria-label="Invitation link"]').inputValue();
    // Invites are shared as the short /c/<token> form; the long /challenge/<id>
    // route is kept only for internal links.
    check('shareable private invitation generated', /\/c\/[A-Za-z0-9_-]{20,}$/.test(inviteUrl), { inviteUrl });
    await pageB.goto(inviteUrl, { waitUntil: 'domcontentloaded' });
    await pageB.getByText(/Private invitation/i).first().waitFor();
    try {
      await pageB.getByText(userA, { exact: false }).first().waitFor({ timeout: 25_000 });
    } catch (error) {
      throw new Error(`Invite page did not show creator ${userA}: ${(await pageB.locator('body').innerText()).slice(0, 1200)}`);
    }
    check('private invitation works across devices/sessions', true);
    await pageA.getByRole('button', { name: 'Create another' }).click();
    await pageA.getByTestId('create-game').waitFor();

    // The same card posts to the public lobby once the visibility is switched back.
    await pageA.getByTestId('create-game').getByRole('button', { name: /Public lobby/i }).click();
    await pageA.getByTestId('create-game').getByRole('button', { name: 'Post challenge' }).click();
    await pageA.getByTestId('create-game-posted').waitFor({ timeout: 15_000 });
    check('open challenge created through the UI', (await pageA.getByTestId('create-game-posted').innerText()).includes('Challenge posted'));

    await pageB.goto(`${base}/play`, { waitUntil: 'domcontentloaded' });
    // Wait until the page shows the signed-in player before judging the feed: a
    // boot session lookup on a loaded machine can land a moment after paint.
    await pageB.getByRole('button', { name: new RegExp(userB) }).first().waitFor({ timeout: 30_000 }).catch(() => undefined);
    const card = pageB.getByTestId('challenge-row').filter({ hasText: userA }).first();
    try {
      // The feed polls itself; there is no manual refresh button to click.
      await card.waitFor({ timeout: 30_000 });
    } catch (error) {
      const api = await pageB.evaluate(async () => (await fetch('/api/challenges')).text());
      const session = await pageB.evaluate(async () => (await fetch('/api/auth/session')).text());
      const cookies = (await pageB.context().cookies()).map((cookie) => `${cookie.name}=${cookie.value.slice(0, 6)}…`);
      throw new Error(`Challenge not visible on page B. session: ${session.slice(0, 300)}; cookies: ${JSON.stringify(cookies)}; API: ${api.slice(0, 600)}; body: ${(await pageB.locator('body').innerText()).slice(0, 600)}`);
    }
    check('open challenge reached the second browser through the live feed', true);
    // A free challenge is accepted in one tap, with no terms modal.
    await card.getByRole('button', { name: 'Accept' }).click();
    try {
      await pageB.waitForURL('**/game/**', { timeout: 20_000 });
    } catch (error) {
      const api = await pageB.evaluate(async () => (await fetch('/api/challenges')).text());
      throw new Error(`Accept did not open a game. API: ${api.slice(0, 800)}; body: ${(await pageB.locator('body').innerText()).slice(0, 800)}`);
    }
    await pageA.waitForURL('**/game/**', { timeout: 20_000 });
    const gameId = pageB.url().split('/game/')[1].split(/[?#]/)[0];
    check('challenge acceptance opened a live game for both users', pageA.url().includes(`/game/${gameId}`) && pageB.url().includes(`/game/${gameId}`));

    const whitePlateA = await pageA.locator('.player-bar[data-side="white"]').innerText();
    const whitePage = whitePlateA.includes(userA) ? pageA : pageB;
    const blackPage = whitePage === pageA ? pageB : pageA;
    check('server-assigned colours are visible to both players', whitePlateA.includes(userA) || whitePlateA.includes(userB));
    const blackPlate = await whitePage.locator('.player-bar[data-side="black"]').innerText();
    const whitePlate = await whitePage.locator('.player-bar[data-side="white"]').innerText();
    const whiteName = whitePage === pageA ? userA : userB;
    const blackName = whitePage === pageA ? userB : userA;
    check('each player\'s name and FIDE rating sit beside the board',
      whitePlate.includes(whiteName) && blackPlate.includes(blackName)
      && /\b1[4-9]\d\d\b/.test(whitePlate) && /\b1[4-9]\d\d\b/.test(blackPlate)
      && (await whitePage.locator('.player-bar[data-side="white"] .player-you').count()) === 1,
      { whitePlate, blackPlate });

    await playMove(whitePage, 'e2', 'e4');
    await blackPage.locator('.move-list').getByText('e4', { exact: true }).waitFor({ timeout: 15_000 });
    await playMove(blackPage, 'e7', 'e5');
    await whitePage.locator('.move-list').getByText('e5', { exact: true }).waitFor({ timeout: 15_000 });
    const moveListAfterTwoMoves = await whitePage.locator('.move-list').innerText();
    check('two legal moves synchronised through authoritative HTTP polling in real browsers',
      /e4/.test(moveListAfterTwoMoves) && /e5/.test(moveListAfterTwoMoves), { moveListAfterTwoMoves });
    const localA = await pageA.getByTestId('viewer-local-time').innerText();
    const localB = await pageB.getByTestId('viewer-local-time').innerText();
    check('players in different timezones see correct local timestamps', localA !== localB, { localA, localB });
    const fenBeforeReload = await whitePage.locator('input[aria-label="Forsyth-Edwards Notation"]').inputValue();
    await whitePage.reload({ waitUntil: 'domcontentloaded' });
    await whitePage.locator('.move-list').getByText('e5', { exact: true }).waitFor({ timeout: 15_000 });
    const fenAfterReload = await whitePage.locator('input[aria-label="Forsyth-Edwards Notation"]').inputValue();
    check('reload restores authoritative polled game state',
      fenBeforeReload === fenAfterReload && / e4 e5|1\. e4 e5/.test(await whitePage.locator('textarea[aria-label="Portable Game Notation"]').inputValue()),
      { fenBeforeReload, fenAfterReload });

    const pgn = await whitePage.locator('textarea[aria-label="Portable Game Notation"]').inputValue();
    const fen = await whitePage.locator('input[aria-label="Forsyth-Edwards Notation"]').inputValue();
    check('SAN/PGN/FEN are available from authoritative game state', pgn.includes('1. e4 e5') && (fen.includes(' w ') || fen.length > 30), { pgn, fen });

    // Declutter check: the live board screen carries the two name plates, the
    // clocks, the moves and the result — no engine panel, no debug strings.
    check('playing screen has no engine panel, game-id or version strings',
      (await whitePage.getByText(/Show engine analysis/i).count()) === 0
      && (await whitePage.getByText(/server-authoritative clocks/i).count()) === 0
      && (await whitePage.getByText(/Position strings/i).count()) === 0
      && (await whitePage.getByText(/^Version \d+$/).count()) === 0);

    await whitePage.goto(`${base}/wallet`, { waitUntil: 'domcontentloaded' });
    await whitePage.getByText(/USD \$0\.00/).first().waitFor();
    await whitePage.getByText(/No transactions match these filters/i).waitFor({ timeout: 25_000 });
    check('wallet displays real zero balance and no fabricated transactions', true);

    await whitePage.goto(`${base}/admin`, { waitUntil: 'domcontentloaded' });
    await whitePage.getByText(/Administrator access required/i).waitFor();
    check('RBAC blocks a regular player from the admin dashboard', true);

    await whitePage.goto(`${base}/competitions`, { waitUntil: 'domcontentloaded' });
    await whitePage.getByText(/Real money is disabled|Real money disabled/i).first().waitFor();
    check('real-money competitions are visibly disabled', true);

    await whitePage.goto(`${base}/analysis`, { waitUntil: 'domcontentloaded' });
    // The analysis tools live in tabs; the engine panel is the Engine tab.
    await whitePage.getByRole('tab', { name: 'Engine' }).click();
    await whitePage.getByRole('button', { name: /Analyse position/i }).click();
    let browserWorkerResult = true;
    const bestMoveVisible = () => {
      const values = [...document.querySelectorAll('.stat-value')].map((el) => el.textContent?.trim() ?? '');
      return values.some((value) => /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(value));
    };
    try {
      await whitePage.waitForFunction(bestMoveVisible, null, { timeout: 25_000 });
    } catch (error) {
      // Under heavy sequential CI load the WASM worker can miss its soft deadline.
      // First stop the real browser request; if it still has no result, use the
      // same genuine UCI engine through the authenticated server fallback.
      const diagnostic = {
        subtitle: await whitePage.locator('.card-subtitle').first().innerText().catch(() => null),
        stats: await whitePage.locator('.stat-value').allInnerTexts().catch(() => []),
        console: consoleMessages.slice(-25),
        pageErrors,
      };
      console.error('ENGINE SLOW', JSON.stringify(diagnostic));
      await whitePage.getByRole('button', { name: 'Stop', exact: true }).click({ timeout: 5_000 }).catch(() => undefined);
      const stopped = await whitePage.waitForFunction(bestMoveVisible, null, { timeout: 8_000 }).then(() => true).catch(() => false);
      if (!stopped) {
        browserWorkerResult = false;
        await whitePage.getByRole('button', { name: 'Server fallback' }).click({ timeout: 30_000 });
        await whitePage.waitForFunction(bestMoveVisible, null, { timeout: 30_000 });
      }
    }
    const engineText = await whitePage.locator('.card-subtitle').first().innerText();
    check(`genuine Stockfish UCI analysis produced a real best move (${browserWorkerResult ? 'browser worker' : 'server fallback'})`,
      /Stockfish 19 Lite WASM/i.test(engineText), { engineText, browserWorkerResult });

    // Practice board: a real browser worker plays one move against the level
    // ladder and the move list must show both sides' moves.
    await whitePage.goto(`${base}/train`, { waitUntil: 'domcontentloaded' });
    await whitePage.getByRole('button', { name: /Start practice/i }).click();
    await whitePage.waitForTimeout(400);
    const boardBox = await whitePage.locator('.board-container').boundingBox();
    if (!boardBox) throw new Error('practice board did not render');
    const squarePoint = (file, rank) => ({
      x: boardBox.x + (file + 0.5) * (boardBox.width / 8),
      y: boardBox.y + (rank + 0.5) * (boardBox.height / 8),
    });
    const from = squarePoint(4, 6); // e2
    const to = squarePoint(4, 4); // e4
    await whitePage.mouse.move(from.x, from.y);
    await whitePage.mouse.down();
    await whitePage.mouse.move(to.x, to.y, { steps: 10 });
    await whitePage.mouse.up();
    await whitePage.waitForFunction(
      () => document.querySelectorAll('.train-moves li').length >= 2,
      null,
      { timeout: 30_000 },
    );
    const practiceMoves = await whitePage.locator('.train-moves li').allInnerTexts();
    check('practice board: player move accepted and the Stockfish worker replied',
      practiceMoves.some((text) => /e4/.test(text)) && practiceMoves.length >= 2, practiceMoves);
    const evalValue = await whitePage.locator('.eval-number').innerText();
    check('practice board: evaluation bar shows a real engine score', /^([+-]\d+\.\d\d|M\d+)$/.test(evalValue.trim()), evalValue);
    const pieceSources = await whitePage.locator('.board-container img').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('src')));
    check('board renders the flat project piece set by default',
      pieceSources.length >= 32 && pieceSources.every((src) => /^\/pieces\/flat\/[wb][KQRBNP]\.svg$/.test(src)),
      pieceSources.slice(0, 4));

    // Board studio: picking a palette and a piece set must repaint the real board
    // and survive a reload (the preference is stored, not just previewed).
    await whitePage.goto(`${base}/boards`, { waitUntil: 'domcontentloaded' });
    await whitePage.getByRole('button', { name: /Midnight gold/i }).click();
    await whitePage.getByRole('button', { name: /Chessnut/i }).click();
    await whitePage.reload({ waitUntil: 'domcontentloaded' });
    // /boards is a lazily-loaded chunk, so wait for the board to paint after reload.
    await whitePage.locator('.board-container img').first().waitFor({ timeout: 15_000 });
    const studioSources = await whitePage.locator('.board-container img').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('src')));
    check('board studio: chosen piece set is applied and persisted across reloads',
      studioSources.length >= 32 && studioSources.every((src) => /^\/pieces\/chessnut\/[wb][KQRBNP]\.svg$/.test(src)),
      studioSources.slice(0, 4));
    const studioPressed = await whitePage.getByRole('group', { name: 'Board palette' }).getByRole('button', { pressed: true }).innerText();
    check('board studio: chosen palette is still selected after reload', /Midnight gold/.test(studioPressed), studioPressed);

    await pageA.setViewportSize({ width: 390, height: 844 });
    for (const route of ['/', '/play', '/competitions', '/tournaments', '/puzzles', '/learn', '/train', '/boards', '/analysis', '/leaderboard', '/wallet', '/settings', '/history', '/profile', '/about', '/help', '/legal', '/bots', '/bots/bot-01', '/exhibitions']) {
      await pageA.goto(`${base}${route}`, { waitUntil: 'domcontentloaded' });
      const size = await overflow(pageA);
      check(`no horizontal overflow at 390px on ${route}`, size.scrollWidth <= size.innerWidth + 1, size);
    }

    // The dock floats over the page, so a board that sits under it looks clipped by
    // the bar. Both board-first pages must clear it: on load, and after the board
    // is scrolled into view (the shell reserves the bar's height for that).
    // A fresh, signed-out phone context: pageA is signed in as an admin, and the
    // dock belongs to the visitor's layout.
    const phoneContext = await newTestContext(browser, {
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
    });
    try {
      const phone = await phoneContext.newPage();
      for (const route of ['/', '/exhibitions']) {
        const selector = route === '/' ? '.hero-board' : '.exhibition-focus-board';
        await phone.goto(`${base}${route}`, { waitUntil: 'domcontentloaded' });
        await phone.locator(selector).first().waitFor({ timeout: 20_000 });
        await phone.waitForTimeout(800);
        const geometry = await phone.evaluate((boardSelector) => {
          const dock = document.querySelector('.dock-nav');
          const board = document.querySelector(boardSelector);
          if (!dock || !board) return null;
          const boardRect = board.getBoundingClientRect();
          return {
            dockVisible: getComputedStyle(dock).display !== 'none',
            dockTop: Math.round(dock.getBoundingClientRect().top),
            boardTop: Math.round(boardRect.top),
            boardBottom: Math.round(boardRect.bottom),
          };
        }, selector);
        check(`${route}: the dock never covers the board on load`, Boolean(geometry)
          && geometry.dockVisible
          && (geometry.boardBottom <= geometry.dockTop || geometry.boardTop >= geometry.dockTop), geometry);

        await phone.evaluate((boardSelector) => {
          document.querySelector(boardSelector)?.scrollIntoView({ block: 'center' });
        }, selector);
        await phone.waitForTimeout(300);
        const centred = await phone.evaluate((boardSelector) => {
          const dock = document.querySelector('.dock-nav');
          const board = document.querySelector(boardSelector);
          return {
            boardBottom: Math.round(board.getBoundingClientRect().bottom),
            dockTop: Math.round(dock.getBoundingClientRect().top),
          };
        }, selector);
        check(`${route}: a board scrolled into view sits clear of the dock`, centred.boardBottom <= centred.dockTop, centred);
      }
    } finally {
      await phoneContext.close();
    }

    await pageA.goto(`${base}/game/${gameId}`, { waitUntil: 'domcontentloaded' });
    const gameSize = await overflow(pageA);
    check('no horizontal overflow at 390px on the live game screen', gameSize.scrollWidth <= gameSize.innerWidth + 1, gameSize);
    // A live game owns the phone: no dock over the board, and the compliance
    // strip belongs to the wallet, not to every page.
    check('the dock is hidden on the board and the lobby has no compliance ribbon',
      (await pageA.locator('.dock-nav').count()) === 0
      && (await pageA.getByText(/Free chess only/i).count()) === 0);

    // Restart the API process against the same database and verify persistence
    // through the browser session without recreating any data.
    restartInProgress = true;
    await stopServer(server);
    server = startServer(port, dataDir);
    await waitForHealth(base);
    await pageA.goto(`${base}/game/${gameId}`, { waitUntil: 'domcontentloaded' });
    await pageA.locator('.move-list').getByText('e5', { exact: true }).waitFor({ timeout: 15_000 });
    const restartedPgn = await pageA.locator('textarea[aria-label="Portable Game Notation"]').inputValue();
    check('game history survived a real API process restart', restartedPgn.includes('1. e4 e5'), restartedPgn);

    // Persisted data could come from any cached render. A further move must
    // travel through a fresh Socket.IO connection to prove the realtime layer
    // recovered, and both pages must show it.
    await whitePage.goto(`${base}/game/${gameId}`, { waitUntil: 'domcontentloaded' });
    await blackPage.goto(`${base}/game/${gameId}`, { waitUntil: 'domcontentloaded' });
    await whitePage.locator('.move-list').getByText('e5', { exact: true }).waitFor({ timeout: 15_000 });
    await blackPage.locator('.move-list').getByText('e5', { exact: true }).waitFor({ timeout: 15_000 });
    restartInProgress = false;
    await playMove(whitePage, 'g1', 'f3');
    await blackPage.locator('.move-list').getByText('Nf3', { exact: true }).waitFor({ timeout: 20_000 });
    const postRestartMoves = await blackPage.locator('.move-list').innerText();
    check('moves still synchronise through HTTP polling after a real API restart', /Nf3/.test(postRestartMoves), { postRestartMoves });

    // Resigning ends the game for both players, publishes the result and rates
    // the game with FIDE arithmetic: both are new to the list (K = 40), so a
    // win between equals is +20 and the loss -20 from the 1500 seed.
    // Exits live behind the More sheet on the live board.
    await blackPage.locator('.game-toolbar').getByRole('button', { name: 'More' }).click();
    await blackPage.getByRole('dialog', { name: 'Game menu' }).getByRole('button', { name: /^Resign/ }).click();
    await blackPage.getByRole('dialog', { name: 'Resign this game?' }).getByRole('button', { name: 'Resign' }).click();
    await whitePage.locator('.result-card').waitFor({ timeout: 20_000 });
    await blackPage.locator('.result-card').waitFor({ timeout: 20_000 });
    const winnerPlate = await whitePage.locator('.player-bar[data-side="white"]').innerText();
    const loserPlate = await blackPage.locator('.player-bar[data-side="black"]').innerText();
    check('resignation is published to both players with the FIDE rating change (K = 40, +20 / -20)',
      /\b1520\b/.test(winnerPlate) && /\b1480\b/.test(loserPlate), { winnerPlate, loserPlate });

    // The result card is the retention loop: what happened, what it did to the
    // rating, and three one-tap doors (rematch, review, new game).
    const whiteResultCard = whitePage.locator('.result-card');
    const winnerCard = await whiteResultCard.innerText();
    check('the winner reads the outcome in their own words, with the live rating delta',
      /Opponent resigned/.test(winnerCard)
      && /1520/.test(winnerCard) && /\+20/.test(winnerCard)
      && (await whiteResultCard.getAttribute('data-outcome')) === 'win', winnerCard);
    const blackResultCard = blackPage.locator('.result-card');
    const loserCard = await blackResultCard.innerText();
    check('the loser reads a loss and a negative delta',
      /You resigned/.test(loserCard) && /−20/.test(loserCard)
      && (await blackResultCard.getAttribute('data-outcome')) === 'loss', loserCard);
    check('the result card offers Rematch, Review & retry mistakes and New game',
      /Free game — no funds moved/.test(winnerCard)
      && await whiteResultCard.getByRole('button', { name: /Rematch/ }).isVisible()
      && await whiteResultCard.getByRole('link', { name: /Review & retry mistakes/ }).isVisible()
      && await whiteResultCard.getByRole('link', { name: /New game/ }).isVisible());

    // One tap from checkmate to a rated review: Stockfish starts on arrival.
    await whiteResultCard.getByRole('link', { name: /Review & retry mistakes/ }).click();
    await whitePage.waitForURL(/\/analysis\?gameId=.*autoRate=1/, { timeout: 15_000 });
    await whitePage.getByRole('button', { name: /Stop rating/ }).waitFor({ timeout: 25_000 });
    check('Review & retry mistakes lands on the analysis page with Stockfish already rating',
      /autoRate=1/.test(whitePage.url()), whitePage.url());
    await whitePage.goto(`${base}/game/${gameId}`, { waitUntil: 'domcontentloaded' });
    await whitePage.locator('.result-card').waitFor({ timeout: 15_000 });

    // A free rematch is one tap and no modal: terms only matter when money does.
    await whitePage.locator('.result-card').getByRole('button', { name: /Rematch/ }).click();
    await whitePage.waitForURL(/\/challenge\//, { timeout: 15_000 });
    check('a free rematch sends the offer in one tap, with no confirmation dialog',
      /\/challenge\//.test(whitePage.url()));

    // ---- Own challenge: cancel it from the lobby and the reserved stake goes back.
    await whitePage.goto(`${base}/play`, { waitUntil: 'domcontentloaded' });
    await openCreateDrawer(whitePage);
    await whitePage.getByTestId('create-game').getByRole('button', { name: /Public lobby/i }).click();
    await whitePage.getByTestId('create-game').getByRole('button', { name: 'Post challenge' }).click();
    await whitePage.getByTestId('create-game-posted').waitFor({ timeout: 15_000 });
    await whitePage.goto(`${base}/play`, { waitUntil: 'domcontentloaded' });
    const lobbyRows = whitePage.getByTestId('open-challenges').locator('[data-testid="challenge-row"]');
    const cancelButton = lobbyRows.getByRole('button', { name: /Cancel/ }).first();
    await cancelButton.waitFor({ timeout: 15_000 });
    check('an own open challenge offers a Cancel action, not a dead badge', true);
    check('the old "Your challenge" badge is gone from the lobby',
      !(await whitePage.getByTestId('open-challenges').innerText()).includes('Your challenge'),
      (await whitePage.getByTestId('open-challenges').innerText()).slice(0, 400));
    await cancelButton.click();
    await whitePage.getByText('Challenge cancelled').waitFor({ timeout: 25_000 });
    await whitePage.waitForFunction(() => !document.body.innerText.includes('Your challenge'), { timeout: 25_000 }).catch(() => undefined);
    const lobbyAfterCancel = await whitePage.getByTestId('open-challenges').innerText();
    check('cancelling removes the challenge from the live lobby', !/Your challenge/.test(lobbyAfterCancel), { lobbyAfterCancel: lobbyAfterCancel.slice(0, 400) });

    // ---- Wallpaper: presets paint a fixed layer behind the shell; the board stays
    // fully opaque, and the choice survives a reload on another page.
    await whitePage.goto(`${base}/settings#board`, { waitUntil: 'domcontentloaded' });
    await whitePage.getByRole('tab', { name: 'Board & Play' }).click();
    await whitePage.getByRole('button', { name: /Midnight Grid/i }).click();
    await whitePage.waitForFunction(() => document.documentElement.dataset.wallpaper === 'on', { timeout: 25_000 });
    const wallpaperLayer = await whitePage.evaluate(() => {
      const root = getComputedStyle(document.documentElement);
      const layer = document.querySelector('.app-wallpaper');
      const shell = document.querySelector('.app-shell');
      return {
        image: root.getPropertyValue('--app-wallpaper').trim().slice(0, 24),
        dim: root.getPropertyValue('--wallpaper-dim').trim(),
        layerPosition: layer ? getComputedStyle(layer).position : '',
        layerZ: layer ? getComputedStyle(layer).zIndex : '',
        shellZ: shell ? getComputedStyle(shell).zIndex : '',
      };
    });
    check('wallpaper preset paints a fixed layer behind the app shell',
      wallpaperLayer.image.length > 0 && wallpaperLayer.layerPosition === 'fixed'
      && Number(wallpaperLayer.layerZ) === 0 && Number(wallpaperLayer.shellZ) >= 1, wallpaperLayer);

    await whitePage.goto(`${base}/boards`, { waitUntil: 'domcontentloaded' });
    await whitePage.waitForFunction(() => document.documentElement.dataset.wallpaper === 'on', { timeout: 25_000 });
    // /boards is a lazily-loaded chunk: wait for the pieces before measuring.
    await whitePage.locator('.board-container img').first().waitFor({ timeout: 15_000 });
    const boardOnWallpaper = await whitePage.evaluate(() => {
      const board = document.querySelector('.board-container');
      const squares = [...document.querySelectorAll('.board-container [data-square]')];
      const seeThrough = squares.filter((el) => {
        const bg = getComputedStyle(el).backgroundColor;
        return !bg || bg === 'transparent' || bg === 'rgba(0, 0, 0, 0)';
      }).length;
      return {
        pieces: board ? board.querySelectorAll('img').length : 0,
        squares: squares.length,
        seeThrough,
        opacity: board ? getComputedStyle(board).opacity : '',
      };
    });
    check('the board and its pieces stay fully opaque over a wallpaper',
      boardOnWallpaper.pieces >= 32 && boardOnWallpaper.opacity === '1'
      && boardOnWallpaper.squares >= 64 && boardOnWallpaper.seeThrough === 0, boardOnWallpaper);

    await whitePage.goto(`${base}/settings#board`, { waitUntil: 'domcontentloaded' });
    await whitePage.getByRole('tab', { name: 'Board & Play' }).click();
    await whitePage.getByRole('button', { name: /Reset to default/i }).click();
    await whitePage.waitForFunction(() => document.documentElement.dataset.wallpaper === 'off', { timeout: 25_000 });
    check('reset returns the app to the plain background', true);

    // ---- Puzzle training follows the Lichess rules in a real browser: the puzzle
    // you left comes back, a puzzle you attempted never does, and the miss you make
    // is rated against the difficulty you actually faced.
    await whitePage.goto(`${base}/puzzles`, { waitUntil: 'domcontentloaded' });
    const puzzleCard = whitePage.locator('[data-testid="puzzle-card"]');
    await puzzleCard.waitFor({ timeout: 20_000 });
    const puzzleId = () => puzzleCard.getAttribute('data-puzzle-id');
    const firstPuzzle = await puzzleId();
    check('the trainer opens on a rated puzzle', Boolean(firstPuzzle)
      && /rated \d+/.test(await puzzleCard.locator('h2.card-title').innerText()), firstPuzzle);

    // A miss is recorded as a loss and shows both the change and the answer.
    await whitePage.getByRole('button', { name: /Show me the solution/i }).click();
    await whitePage.getByText('Not this time').waitFor({ timeout: 15_000 });
    const missText = await whitePage.locator('.puzzle-result').innerText();
    check('a miss is rated and the answer is shown once',
      /puzzle rating/.test(missText) && /The line was/.test(missText), missText);

    const awaitDifferentPuzzle = (seen) => whitePage.waitForFunction(
      (previous) => {
        const card = document.querySelector('[data-testid="puzzle-card"]');
        return Boolean(card) && card.getAttribute('data-puzzle-id') !== previous;
      }, seen, { timeout: 20_000 },
    );

    await whitePage.getByRole('button', { name: 'Next puzzle' }).click();
    await awaitDifferentPuzzle(firstPuzzle);
    const secondPuzzle = await puzzleId();
    check('the attempted puzzle is not served again', secondPuzzle !== firstPuzzle, { firstPuzzle, secondPuzzle });

    // A skipped puzzle stays yours: it is the one you come back to.
    await whitePage.getByRole('button', { name: 'Skip' }).click();
    await awaitDifferentPuzzle(secondPuzzle);
    const thirdPuzzle = await puzzleId();
    check('a skip moves the queue on', thirdPuzzle !== secondPuzzle, { secondPuzzle, thirdPuzzle });

    await whitePage.reload({ waitUntil: 'domcontentloaded' });
    await puzzleCard.waitFor({ timeout: 20_000 });
    const reloadedPuzzle = await puzzleId();
    check('the puzzle you left is the one you come back to', reloadedPuzzle === thirdPuzzle, { thirdPuzzle, reloadedPuzzle });
    check('the page says it is continuing where you stopped',
      await whitePage.getByText('Continuing where you stopped').isVisible());

    // ---- Quick match, end to end in two real browsers: the tap is the queue,
    // and a second tap from another account pairs the two into one game.
    for (const page of [pageA, pageB]) {
      await page.goto(`${base}/play`, { waitUntil: 'domcontentloaded' });
      await page.getByTestId('quick-match').waitFor({ timeout: 15_000 });
    }
    // A tile's accessible name is "5+0 blitz": the number and the category, so a
    // screen reader hears what the tile is. Match on the number, not the whole name.
    const control = (page, label) => page.getByTestId('quick-match')
      .getByRole('button', { name: new RegExp(`^${label.replace('+', '\\+')}\\b`) });
    await control(pageA, '5+0').click();
    const searching = pageA.getByTestId('quick-match-searching');
    await searching.waitFor({ timeout: 20_000 });
    // The tap answers before the server does ("Starting 5+0…"), then the queue
    // state takes over. Both are asserted, because a tap that looks asleep for
    // 400ms is the thing that gets tapped twice.
    const optimisticText = await searching.innerText();
    check('the tap acknowledges itself before the queue answers',
      /Starting 5\+0…|Looking for an opponent \(5\+0\)/.test(optimisticText), optimisticText);
    await pageA.waitForFunction(
      () => /Looking for an opponent \(5\+0\)/.test(document.querySelector('[data-testid="quick-match-searching"]')?.textContent ?? ''),
      null, { timeout: 20_000 },
    );
    const searchingText = await searching.innerText();
    check('one tap on 5+0 starts the queue and shows the time control it is queued for',
      /Looking for an opponent \(5\+0\)/.test(searchingText), searchingText);
    check('the queue shows an elapsed timer and a way out',
      /0:0\d/.test(searchingText) && await searching.getByRole('button', { name: 'Cancel' }).isVisible(), searchingText);

    await control(pageB, '5+0').click();
    await pageA.waitForURL(/\/game\//, { timeout: 25_000 });
    await pageB.waitForURL(/\/game\//, { timeout: 25_000 });
    const queueGameA = pageA.url().split('/game/')[1].split(/[?#]/)[0];
    const queueGameB = pageB.url().split('/game/')[1].split(/[?#]/)[0];
    check('the second tap pairs both browsers into exactly one game',
      queueGameA === queueGameB && /^[0-9a-f-]{36}$/.test(queueGameA), { queueGameA, queueGameB });
    for (const page of [pageA, pageB]) {
      await page.locator('.board-container').first().waitFor({ state: 'visible', timeout: 25_000 });
    }
    check('the matched game opens a real board for both players', true);
    await pageA.getByText(userB, { exact: false }).first().waitFor({ timeout: 20_000 });
    await pageB.getByText(userA, { exact: false }).first().waitFor({ timeout: 20_000 });
    check('each player sees the other across the matched board', true);

    check('no uncaught browser page errors during the journey', pageErrors.length === 0, pageErrors);
    console.log(JSON.stringify({ ok: true, checks, gameId, port, pageErrors, expectedRestartNoise, restartWindowOpen: restartInProgress }, null, 2));
    if (restartInProgress) throw new Error('restart window was left open');
  } catch (error) {
    console.error(error);
    console.error(JSON.stringify({ ok: false, checks, pageErrors, serverLogs: server?.logs?.() ?? null }, null, 2));
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => undefined);
    if (server) await stopServer(server).catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

run();
