/**
 * Visual proof for the lobby dashboard, boot the production build against a
 * throwaway PGlite database, register a player, then photograph `/play` at
 * 390×844 and on a laptop, plus the bot board and the invite punctuation fix.
 *
 * Usage: node scripts/lobby-shots.mjs   (writes ./screenshots/lobby/*.png)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import chromium, { inflate, setupLambdaEnvironment } from '@sparticuz/chromium';
import { chromium as playwright } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'screenshots', 'lobby');
const freePort = async () => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
};
const waitForHealth = async (base) => {
  for (let attempt = 0; attempt < 160; attempt += 1) {
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) { const body = await response.json(); return body; }
    } catch { /* still booting */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('server did not become healthy');
};

const run = async () => {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lobbyshot-'));
  const server = spawn(process.execPath, ['dist-server/server/index.js'], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'development', PORT: String(port), HOST: '127.0.0.1',
      PUBLIC_ORIGIN: base, CORS_ORIGINS: base, PGLITE_DIR: dataDir,
      OPERATING_MODE: 'test', TEST_FUNDS_ENABLED: 'true',
      SESSION_SECRET: 'lobbyshot-session-secret-that-is-long-enough-1234',
      ENGINE_ENABLED: 'false', LOG_LEVEL: 'error',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (chunk) => { const text = String(chunk); if (/error/i.test(text)) process.stderr.write(text); });
  let browser;
  const problems = [];
  try {
    await inflate(path.join(root, 'node_modules', '@sparticuz', 'chromium', 'bin', 'al2023.tar.br'));
    setupLambdaEnvironment(path.join(os.tmpdir(), 'al2023', 'lib'));
    const executablePath = await chromium.executablePath();
    const safeArgs = chromium.args.filter((arg) => !/--single-process|--disable-web-security|--no-zygote|--headless/.test(arg));
    browser = await playwright.launch({ executablePath, headless: true, args: [...safeArgs, '--no-sandbox'] });
    const health = await waitForHealth(base);
    console.log('health', JSON.stringify(health).slice(0, 240));

    // A phone: 390×844, touch, reduced motion (the harness default).
    const phone = await browser.newContext({
      viewport: { width: 390, height: 844 }, deviceScaleFactor: 2,
      isMobile: true, hasTouch: true, timezoneId: 'Africa/Harare',
      reducedMotion: 'reduce',
    });
    const page = await phone.newPage();
    page.on('console', (message) => {
      if (message.type() === 'error') problems.push(`console: ${message.text()}`);
    });
    page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));

    const stamp = Date.now().toString().slice(-6);
    await page.goto(`${base}/auth?mode=register`, { waitUntil: 'domcontentloaded' });
    await page.getByPlaceholder('you@example.com').fill(`lobby${stamp}@example.com`);
    await page.getByPlaceholder('QueensGambit').fill(`Lobby${stamp}`);
    const passwords = page.locator('input[type="password"]');
    await passwords.nth(0).fill('Password123!');
    await passwords.nth(1).fill('Password123!');
    await page.locator('select').first().selectOption('ZW');
    await page.getByRole('checkbox', { name: 'Accept terms' }).check();
    await page.locator('button[type="submit"]').click();
    await page.waitForURL((url) => !url.pathname.startsWith('/auth'), { timeout: 30000 });
    await page.goto(`${base}/play`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="quick-match"]');
    await page.waitForTimeout(1200);
    await page.screenshot({ path: path.join(outDir, '01-mobile-play-free.png') });
    console.log('shot 01-mobile-play-free');

    // Where does the first screen end? Report the fold positions of the sections.
    const fold = await page.evaluate(() => {
      const at = (selector) => {
        const node = document.querySelector(selector);
        if (!node) return null;
        const rect = node.getBoundingClientRect();
        return { top: Math.round(rect.top + window.scrollY), height: Math.round(rect.height) };
      };
      return {
        viewport: { w: window.innerWidth, h: window.innerHeight },
        hero: at('.dash-hero'), active: at('.dash-active'), quick: at('.dash-quick'),
        actions: at('.dash-actions'), live: at('.dash-live'), invites: at('.dash-invites'),
        open: at('.dash-open'), create: at('.dash-create'),
        tiles: [...document.querySelectorAll('.qm-tile')].map((tile) => tile.textContent),
        badges: [...document.querySelectorAll('.board-badges')].length,
        boardIds: [...document.querySelectorAll('[id^="unichess-"]')].map((el) => el.id),
      };
    });
    console.log('fold', JSON.stringify(fold));

    // Money mode, on the same screen.
    await page.getByRole('button', { name: /^Money/ }).click();
    await page.waitForTimeout(900);
    await page.screenshot({ path: path.join(outDir, '02-mobile-play-money.png') });
    console.log('shot 02-mobile-play-money');

    // "Starting 5+0…" — the tap's own feedback, captured while the POST is in flight.
    await page.route('**/api/matchmaking', async (route) => {
      if (route.request().method() === 'POST') { await new Promise((resolve) => setTimeout(resolve, 2_500)); }
      await route.continue();
    });
    const quick = page.locator('[data-testid="quick-match"]');
    await quick.getByRole('button', { name: /^Free$/ }).click();
    await page.waitForTimeout(150);
    await quick.getByRole('button', { name: /^5\+0/ }).click();
    await page.waitForTimeout(350);
    const starting = await page.evaluate(() => ({
      strip: document.querySelector('[data-testid="quick-match-searching"]')?.textContent,
      tiles: [...document.querySelectorAll('.qm-tile')].map((tile) => tile.getAttribute('aria-busy')),
    }));
    console.log('starting', JSON.stringify(starting));
    await page.screenshot({ path: path.join(outDir, '02b-mobile-starting.png') });
    // Wait out the POST, then 13 s for the bot offer while the queue keeps running.
    await page.waitForTimeout(3_000);
    await page.waitForTimeout(12_500);
    const offer = await page.evaluate(() => ({
      searching: document.querySelector('[data-testid="quick-match-searching"]')?.textContent,
      offer: document.querySelector('[data-testid="quick-match-bot-offer"]')?.textContent?.slice(0, 120),
    }));
    console.log('offer', JSON.stringify(offer));
    await page.locator('[data-testid="quick-match"]').screenshot({ path: path.join(outDir, '02c-mobile-bot-offer.png') });
    await page.unroute('**/api/matchmaking');
    // Leave the queue so the rest of the run is a clean page.
    await quick.getByRole('button', { name: 'Cancel' }).click().catch(() => undefined);
    await page.waitForTimeout(600);

    // Scroll to the live strip and photograph the exhibition card in isolation.
    await page.evaluate(() => document.querySelector('.dash-live')?.scrollIntoView({ block: 'start' }));
    await page.waitForTimeout(700);
    const liveInfo = await page.evaluate(() => {
      const card = document.querySelector('.exhibition-card');
      const board = document.querySelector('.exhibition-board');
      const rect = card?.getBoundingClientRect();
      return {
        card: rect ? { w: Math.round(rect.width), h: Math.round(rect.height), top: Math.round(rect.top) } : null,
        ply: board?.getAttribute('data-ply'),
        game: board?.getAttribute('data-game'),
        link: card?.getAttribute('href'),
        head: document.querySelector('.section-head')?.textContent,
        pieces: document.querySelectorAll('.exhibition-board img').length,
      };
    });
    console.log('live', JSON.stringify(liveInfo));
    await page.screenshot({ path: path.join(outDir, '03-mobile-play-live.png') });
    await page.locator('.exhibition-card').first().screenshot({ path: path.join(outDir, '03b-live-card-zoom.png') });
    console.log('shot 03-mobile-play-live');

    // The board must actually advance. Sample for up to 24 s and record the first
    // real change, including a rollover into the next exhibition game.
    const sample = () => page.evaluate(() => {
      const board = document.querySelector('.exhibition-board');
      return {
        game: board?.getAttribute('data-game'), ply: board?.getAttribute('data-ply'),
        phase: board?.getAttribute('data-phase'), pieces: document.querySelectorAll('.exhibition-board img').length,
        clock: document.querySelector('.exhibition-strip .clock')?.textContent,
      };
    });
    const before = await sample();
    let after = before;
    const seen = [];
    for (let tick = 0; tick < 8; tick += 1) {
      await page.waitForTimeout(3_000);
      after = await sample();
      seen.push(`${after.game?.slice(0, 4)}/${after.ply}/${after.phase}`);
      if (after.ply !== before.ply || after.game !== before.game) break;
    }
    console.log('advance', JSON.stringify({ before, after, seen }));
    await page.screenshot({ path: path.join(outDir, '04-mobile-play-live-later.png') });

    // The bot board: controls belong under the player's own row, and a touch
    // screen is never offered a keyboard.
    await page.goto(`${base}/bots/bot-01`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Start game' }).click();
    await page.waitForSelector('.bot-controls', { timeout: 30000 });
    await page.waitForTimeout(1200);
    const botInfo = await page.evaluate(() => {
      const controls = document.querySelector('.bot-controls');
      const board = document.querySelector('.board-shell');
      const you = document.querySelector('.player-strip');
      return {
        controlsAfterBoard: Boolean(board && controls && (board.compareDocumentPosition(controls) & 4)),
        buttons: [...(controls?.querySelectorAll('button') ?? [])].map((b) => b.textContent),
        strips: document.querySelectorAll('.player-strip').length,
        youBelowControls: Boolean(you && controls && (controls.compareDocumentPosition(you) & 2)),
        order: [...document.querySelectorAll('.board-shell, .bot-controls, .player-strip')].map((el) => el.className.split(' ')[0]),
      };
    });
    console.log('bot', JSON.stringify(botInfo));
    await page.screenshot({ path: path.join(outDir, '05-mobile-bot-game.png'), fullPage: true });
    await page.locator('.board-shell').first().screenshot({ path: path.join(outDir, '05b-bot-board.png') });
    const keyboardVisible = await page.getByRole('button', { name: /Keyboard mode/ }).isVisible().catch(() => false);
    console.log('keyboardModeVisible', keyboardVisible);

    // Trailing punctuation in a share link is stripped from the address bar.
    await page.goto(`${base}/c/AbCdEf123456789012345678901234.`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(600);
    console.log('punctuation', page.url());

    // A laptop.
    const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
    const wide = await desktop.newPage();
    await wide.goto(base, { waitUntil: 'domcontentloaded' });
    await wide.waitForSelector('.welcome-strip, .hero');
    const cookies = await phone.cookies();
    await desktop.addCookies(cookies.filter((cookie) => cookie.name.startsWith('rs_')));
    await wide.goto(`${base}/play`, { waitUntil: 'domcontentloaded' });
    await wide.waitForSelector('[data-testid="quick-match"]');
    await wide.waitForTimeout(1500);
    await wide.screenshot({ path: path.join(outDir, '06-desktop-play.png') });
    console.log('shot 06-desktop-play');
    const desktopFold = await wide.evaluate(() => ({
      areas: getComputedStyle(document.querySelector('.play-layout')).gridTemplateAreas,
      quick: Math.round(document.querySelector('.dash-quick').getBoundingClientRect().top),
      live: Math.round(document.querySelector('.dash-live').getBoundingClientRect().top),
    }));
    console.log('desktop', JSON.stringify(desktopFold));
    await page.screenshot({ path: path.join(outDir, '07-mobile-play-full.png'), fullPage: true });
  } finally {
    console.log('problems', JSON.stringify(problems.slice(0, 10)));
    await browser?.close().catch(() => undefined);
    server.kill('SIGTERM');
  }
};

run().catch((error) => { console.error(error); process.exit(1); });
