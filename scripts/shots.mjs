/**
 * Development-only screenshot pass for the redesign. Boots the production build
 * against a throwaway PGlite database, then captures the key screens at desktop
 * and phone widths so layout regressions can be seen, not guessed.
 *
 * Usage: node scripts/shots.mjs   (writes ./screenshots/*.png)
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
const outDir = path.join(root, 'screenshots');

const freePort = async () => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
};

const waitForHealth = async (base) => {
  for (let attempt = 0; attempt < 120; attempt += 1) {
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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rookstone-shots-'));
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
    const safeArgs = chromium.args.filter((arg) => !/--single-process|--disable-web-security|--no-zygote|--headless/.test(arg));
    browser = await playwright.launch({ executablePath, headless: true, args: [...safeArgs, '--no-sandbox'] });
    await waitForHealth(base);

    const desktop = await browser.newContext({ viewport: { width: 1440, height: 960 }, deviceScaleFactor: 1 });
    const page = await desktop.newPage();
    const shot = async (name) => {
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(outDir, `${name}.png`), fullPage: false });
      console.log(`shot ${name}`);
    };

    await page.goto(base, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.hero');
    await shot('01-landing');
    await page.goto(`${base}/about`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.about-hero');
    await shot('02-about');
    await page.goto(`${base}/support`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.support-grid');
    await shot('03-support');

    await page.goto(`${base}/auth?mode=register`, { waitUntil: 'domcontentloaded' });
    const stamp = Date.now().toString().slice(-6);
    await page.getByPlaceholder('you@example.com').fill(`shots${stamp}@example.com`);
    await page.getByPlaceholder('QueensGambit').fill(`Shots${stamp}`);
    const passwords = page.locator('input[type="password"]');
    await passwords.nth(0).fill('Password123!');
    await passwords.nth(1).fill('Password123!');
    await page.locator('select').first().selectOption('ZW');
    await page.getByRole('checkbox', { name: 'Accept terms' }).check();
    await page.locator('button[type="submit"]').click();
    await page.waitForURL('**/play', { timeout: 20000 });
    await shot('04-play-signed-in');

    await page.goto(base, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.welcome-strip');
    await shot('05-dashboard');

    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, timezoneId: 'Africa/Harare' });
    const mobile = await phone.newPage();
    await mobile.goto(base, { waitUntil: 'domcontentloaded' });
    await mobile.waitForSelector('.hero');
    await mobile.waitForTimeout(400);
    await mobile.screenshot({ path: path.join(outDir, '06-mobile-landing.png') });
    console.log('shot 06-mobile-landing');
    const signedIn = await desktop.newPage();
    await signedIn.goto(base, { waitUntil: 'domcontentloaded' });
    await signedIn.waitForSelector('.welcome-strip');
    await signedIn.setViewportSize({ width: 390, height: 844 });
    await signedIn.waitForTimeout(400);
    await signedIn.screenshot({ path: path.join(outDir, '07-mobile-dashboard.png') });
    console.log('shot 07-mobile-dashboard');
    await signedIn.goto(`${base}/play`, { waitUntil: 'domcontentloaded' });
    await signedIn.waitForSelector('.play-friend');
    await signedIn.waitForTimeout(400);
    await signedIn.screenshot({ path: path.join(outDir, '08-mobile-play.png') });
    console.log('shot 08-mobile-play');
    // Verification rows are controls now: capture the mobile layout and the
    // instructions that open when a check cannot be completed automatically.
    await signedIn.goto(`${base}/settings#verification`, { waitUntil: 'domcontentloaded' });
    await signedIn.waitForSelector('.verify-row');
    await signedIn.waitForTimeout(500);
    await signedIn.screenshot({ path: path.join(outDir, '09-mobile-verification.png') });
    console.log('shot 09-mobile-verification');
    await signedIn.locator('.verify-row[data-check="age"]').click();
    await signedIn.waitForSelector('.verify-guide');
    await signedIn.locator('.verify-guide').scrollIntoViewIfNeeded();
    await signedIn.waitForTimeout(400);
    await signedIn.screenshot({ path: path.join(outDir, '10-mobile-verification-guide.png') });
    console.log('shot 10-mobile-verification-guide');
  } finally {
    await browser?.close().catch(() => undefined);
    server.kill('SIGTERM');
  }
};

run().catch((error) => { console.error(error); process.exit(1); });
