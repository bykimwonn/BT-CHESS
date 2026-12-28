/**
 * Development-only screenshot pass for the UniChess brand.
 *
 * Boots the production build against a throwaway PGlite database and captures
 * the pre-React splash, the landing page, auth, play, puzzles, wallet and
 * settings at desktop (1440x900) and phone (390x844) widths in both themes, so
 * brand and contrast regressions are seen rather than guessed.
 *
 * Usage: npm run build && node scripts/brand-shots.mjs   (writes ./screenshots/brand/)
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
const outDir = path.join(root, 'screenshots', 'brand');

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
      if (response.ok) return;
    } catch { /* still booting */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('server did not become healthy');
};

const run = async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unichess-shots-'));
  const server = spawn(process.execPath, ['dist-server/server/index.js'], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'development', PORT: String(port), HOST: '127.0.0.1',
      PUBLIC_ORIGIN: base, CORS_ORIGINS: base, PGLITE_DIR: dataDir,
      OPERATING_MODE: 'free', TEST_FUNDS_ENABLED: 'false',
      SESSION_SECRET: 'shots-session-secret-that-is-long-enough-1234567',
      ENGINE_ENABLED: 'false', LOG_LEVEL: 'error',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let browser;
  try {
    await inflate(path.join(root, 'node_modules', '@sparticuz', 'chromium', 'bin', 'al2023.tar.br'));
    setupLambdaEnvironment(path.join(os.tmpdir(), 'al2023', 'lib'));
    const executablePath = await chromium.executablePath();
    const safeArgs = chromium.args.filter((arg) => !/--single-process|--disable-web-security|--no-zygote|--headless|--disable-site-isolation-trials/.test(arg));
    browser = await playwright.launch({ executablePath, headless: true, args: [...safeArgs, '--no-sandbox', '--headless=new'] });
    await waitForHealth(base);

    // The splash is only on screen until the bundle mounts, so block the bundle
    // to photograph exactly what a first paint looks like on a slow connection.
    for (const theme of ['dark', 'light']) {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
      await context.addInitScript((value) => {
        try { window.localStorage.setItem('rookstone.preferences.v1', JSON.stringify({ theme: value })); } catch { /* blocked */ }
      }, theme);
      const page = await context.newPage();
      await page.route('**/assets/*.js', (route) => route.abort());
      await page.goto(base, { waitUntil: 'commit' });
      await page.waitForSelector('#boot-splash .boot-mark');
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(outDir, `00-splash-${theme}.png`) });
      console.log(`shot 00-splash-${theme}`);
      await context.close();
    }

    const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    // Headless Chromium reports a light system preference, so pin the app theme
    // explicitly: the dark indigo set is the brand's primary surface.
    await desktop.addInitScript(() => {
      try { window.localStorage.setItem('rookstone.preferences.v1', JSON.stringify({ theme: 'dark' })); } catch { /* blocked */ }
    });
    const page = await desktop.newPage();
    const shot = async (name, waitFor) => {
      if (waitFor) await page.waitForSelector(waitFor);
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(outDir, `${name}.png`) });
      console.log(`shot ${name}`);
    };

    await page.goto(base, { waitUntil: 'domcontentloaded' });
    await shot('01-desktop-landing', '.hero');
    await page.goto(`${base}/auth`, { waitUntil: 'domcontentloaded' });
    await shot('02-desktop-auth', '.auth-card');
    await page.goto(`${base}/auth?mode=register`, { waitUntil: 'domcontentloaded' });
    const stamp = Date.now().toString().slice(-6);
    await page.getByPlaceholder('you@example.com').fill(`brand${stamp}@example.com`);
    await page.getByPlaceholder('QueensGambit').fill(`Brand${stamp}`);
    const passwords = page.locator('input[type="password"]');
    await passwords.nth(0).fill('Password123!');
    await passwords.nth(1).fill('Password123!');
    await page.locator('select').first().selectOption('ZW');
    await page.getByRole('checkbox', { name: 'Accept terms' }).check();
    await page.locator('button[type="submit"]').click();
    await page.waitForSelector('[data-testid="dashboard-greeting"]', { timeout: 20000 });

    await page.goto(`${base}/play`, { waitUntil: 'domcontentloaded' });
    await shot('03-desktop-play', '[data-testid="quick-match"]');
    for (const [name, route, selector] of [
      ['04-desktop-puzzles', '/puzzles', '.container'],
      ['05-desktop-wallet', '/wallet', '.container'],
      ['06-desktop-settings', '/settings', '.container'],
      ['07-desktop-dashboard', '/', '[data-testid="dashboard-greeting"]'],
    ]) {
      await page.goto(`${base}${route}`, { waitUntil: 'domcontentloaded' });
      await shot(name, selector);
    }

    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, timezoneId: 'Africa/Harare' });
    await phone.addCookies(await desktop.cookies());
    await phone.addInitScript(() => {
      try { window.localStorage.setItem('rookstone.preferences.v1', JSON.stringify({ theme: 'dark' })); } catch { /* blocked */ }
    });
    const mobile = await phone.newPage();
    await mobile.goto(base, { waitUntil: 'domcontentloaded' });
    await mobile.waitForSelector('[data-testid="dashboard-greeting"]');
    await mobile.waitForTimeout(400);
    await mobile.screenshot({ path: path.join(outDir, '08-mobile-dashboard.png') });
    console.log('shot 08-mobile-dashboard');
    await mobile.locator('.mobile-nav-toggle').click();
    await mobile.waitForTimeout(350);
    await mobile.screenshot({ path: path.join(outDir, '09-mobile-menu.png') });
    console.log('shot 09-mobile-menu');
    await mobile.goto(`${base}/play`, { waitUntil: 'domcontentloaded' });
    await mobile.waitForSelector('[data-testid="quick-match"]');
    await mobile.waitForTimeout(400);
    await mobile.screenshot({ path: path.join(outDir, '10-mobile-play.png') });
    console.log('shot 10-mobile-play');

    // Light theme: same pages, the other half of the palette contract. The dark
    // preference is injected per context, so this needs a context of its own.
    const light = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    await light.addCookies(await desktop.cookies());
    await light.addInitScript(() => {
      try { window.localStorage.setItem('rookstone.preferences.v1', JSON.stringify({ theme: 'light' })); } catch { /* blocked */ }
    });
    const lightPage = await light.newPage();
    for (const [name, route] of [['11-light-landing', '/'], ['12-light-play', '/play'], ['13-light-settings', '/settings'], ['14-light-wallet', '/wallet']]) {
      await lightPage.goto(`${base}${route}`, { waitUntil: 'domcontentloaded' });
      await lightPage.waitForTimeout(500);
      await lightPage.screenshot({ path: path.join(outDir, `${name}.png`) });
      console.log(`shot ${name}`);
    }
  } finally {
    await browser?.close().catch(() => undefined);
    server.kill('SIGTERM');
  }
};

run().catch((error) => { console.error(error); process.exit(1); });
