import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

/**
 * Booting is the one thing that cannot be retried by the player.
 *
 * The failure this file guards against: a deployment rotates the hashed bundle
 * names, a browser still holds the previous document (or the previous service
 * worker holds it), the chunk request comes back as the SPA's index.html with a
 * 200 text/html status, the browser refuses to execute it as a module, React
 * never mounts and the splash sits there until someone clears site data.
 *
 * Those invariants live in four separate files, so they are asserted here rather
 * than discovered in production.
 */

const root = path.resolve(import.meta.dirname, '../..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

const indexHtml = read('web/index.html');
const worker = read('web/public/sw.js');
const main = read('web/src/main.tsx');
const httpApp = read('server/http/app.ts');

test('the inline boot recovery script is authorised by the server CSP', () => {
  const inline = [...indexHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]);
  assert.equal(inline.length, 1, 'exactly one inline script (the boot recovery) is expected');
  const digest = createHash('sha256').update(inline[0], 'utf8').digest('base64');
  const cspHashes = [...httpApp.matchAll(/'sha256-([^']+)'/g)].map((match) => match[1]);
  assert.ok(cspHashes.includes(digest),
    `server/http/app.ts must allow 'sha256-${digest}': a stale hash silently blocks the script that rescues a stuck splash`);
});

test('a document that finishes loading without booting heals itself', () => {
  // The marker the app never gets to set: the splash is still present and the
  // document is complete, so the module cannot have executed.
  assert.match(indexHtml, /readyState !== 'complete'/, 'a slow download is waited for, not reloaded mid-flight');
  assert.match(indexHtml, /getRegistrations\(\)/, 'the service worker must be unregistered');
  assert.match(indexHtml, /caches\.delete/, 'and every cache cleared');
  assert.match(indexHtml, /unichess:boot-recovery-attempted/, 'the reload must be attempted once per tab, not in a loop');
  assert.match(indexHtml, /location\.reload\(\)/);
  // The manual escape hatch stays, for the second time it happens.
  assert.match(indexHtml, /boot-recovery-reload/);
});

test('boot recovery runs before anything that could throw or wait', () => {
  const handOff = main.indexOf('handOffBootSplash();');
  const prefetch = main.indexOf('prefetchIdle(queryClient);');
  const engine = main.indexOf('warmEngineWhenIdle();');
  assert.ok(handOff > -1 && prefetch > -1 && engine > -1);
  assert.ok(handOff < prefetch, 'the splash handoff must be registered before the idle prefetch');
  assert.ok(handOff < engine, 'and before the engine warm-up');
});

test('the service worker never holds a document', () => {
  const cacheName = /const CACHE='([^']+)'/.exec(worker)?.[1];
  assert.equal(cacheName, 'unichess-shell-v3');
  const shell = /const SHELL=\[(.*?)\];/.exec(worker)?.[1] ?? '';
  assert.ok(!/(^|,)\s*'\/'/.test(shell), 'the document itself must not be pre-cached');
  assert.ok(!worker.includes("cache.put('/',"), 'and a navigation must not store it either');
  assert.ok(shell.includes("'/offline.html'"), 'offline gets a static page instead');
  assert.match(worker, /caches\.match\('\/offline\.html'\)/, 'navigation failures fall back to it');
  // Hashed JavaScript is still checked for a usable content type before caching.
  assert.match(worker, /isUsableScript/);
});

test('the offline page depends on no build output and no scripts', () => {
  assert.ok(existsSync(path.join(root, 'web/public/offline.html')));
  const offline = read('web/public/offline.html');
  assert.doesNotMatch(offline, /<script/i, 'the offline page must not need scripts (CSP allows only one hash)');
  assert.doesNotMatch(offline, /\/assets\//, 'and must not name a hashed chunk from any deployment');
  assert.match(offline, /href="\/"/, 'the retry is a plain link');
});

test('the boot session lookup survives a sleeping API instead of signing the player out', () => {
  const provider = read('web/src/app/AuthProvider.tsx');
  assert.match(provider, /SESSION_ATTEMPTS/);
  assert.match(provider, /AbortController/, 'each attempt is bounded, so a hung request cannot block boot forever');
  assert.match(provider, /error\.status < 500/, 'a real 401 is never retried');
});
