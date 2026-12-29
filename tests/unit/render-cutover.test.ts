import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  MAIL_EDGE_ROUTES, SPA_FALLBACK_SOURCE, apiCatchAll, apiMode, mailEdgeRules, normaliseRenderUrl, toLocalConfig, toRenderConfig, validateConfig,
} from '../../scripts/lib/render-cutover.mjs';

/**
 * The Vercel → Render cut-over is a config transform, so it is tested like code:
 * both shapes must route every /api depth to Express, the mail routes must never
 * leave Vercel (Render cannot send SMTP), and the SPA fallback must stay last.
 */

const root = path.resolve(import.meta.dirname, '../..');
const current = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));

test('the checked-in vercel.json is a valid shape', () => {
  const { mode, problems } = validateConfig(current);
  assert.deepEqual(problems, []);
  assert.ok(['function', 'render'].includes(mode));
  assert.equal(current.rewrites.at(-1)?.destination, '/index.html');
  assert.ok(String(current.rewrites.at(-1)?.source).includes('(?!api'));
});

test('a render cut-over keeps the mail function and forwards non-mail paths', () => {
  const next = toRenderConfig(current, 'https://rookstone-api.onrender.com');
  assert.equal(apiMode(next), 'render');
  // The Vercel function survives: it is the only host that can send verification
  // and reset mail.
  assert.equal(next.functions['api/index.ts'].maxDuration, 60);
  // Mail routes come first, each pointing at the Vercel function.
  assert.deepEqual(next.rewrites.slice(0, MAIL_EDGE_ROUTES.length), [
    { source: '/api/auth/(.*)', destination: '/api' },
    { source: '/api/admin/email(.*)', destination: '/api' },
  ]);
  assert.deepEqual(apiCatchAll(next), {
    source: '/api/(.*)',
    destination: 'https://rookstone-api.onrender.com/api/$1',
  });
  assert.equal(next.rewrites.at(-1)?.destination, '/index.html');
  assert.deepEqual(validateConfig(next).problems, []);
  // Headers and build settings survive the switch untouched.
  assert.deepEqual(next.headers, current.headers);
  assert.equal(next.buildCommand, current.buildCommand);
});

test('no mail route is ever pointed at Render', () => {
  const next = toRenderConfig(current, 'https://rookstone-api.onrender.com');
  assert.equal(mailEdgeRules(next).length, MAIL_EDGE_ROUTES.length);
  for (const rule of mailEdgeRules(next)) {
    assert.equal(rule.destination, '/api', `${rule.source} must stay on the Vercel function`);
  }
  // Every other /api path goes to Render, including the game, wallet and socket APIs.
  const catchAll = apiCatchAll(next);
  assert.match(catchAll.destination, /^https:\/\/rookstone-api\.onrender\.com\/api\/\$1$/);
  assert.equal(next.rewrites.filter((rule) => /^\/api/.test(rule.source)).length, MAIL_EDGE_ROUTES.length + 1);
});

test('rollback restores the single-function shape and drops the Render rules', () => {
  const render = toRenderConfig(current, 'https://rookstone-api.onrender.com');
  const back = toLocalConfig(render);
  assert.equal(apiMode(back), 'function');
  assert.deepEqual(back.rewrites, [
    { source: '/api/(.*)', destination: '/api' },
    { source: SPA_FALLBACK_SOURCE, destination: '/index.html' },
  ]);
  assert.deepEqual(mailEdgeRules(back), [], 'rollback must not leave duplicated mail routes behind');
  assert.equal(back.functions['api/index.ts'].maxDuration, 60);
  assert.deepEqual(validateConfig(back).problems, []);
});

test('a missing build asset is never answered with the SPA document', () => {
  // A cached chunk from a replaced deployment used to come back as index.html
  // with a 200 text/html status, which the browser refuses to execute: the app
  // never booted and the splash hung. The fallback must skip build output.
  for (const shape of [current, toRenderConfig(current, 'https://rookstone-api.onrender.com')]) {
    const fallback = shape.rewrites.at(-1);
    assert.equal(fallback?.destination, '/index.html');
    assert.equal(fallback?.source, SPA_FALLBACK_SOURCE);
    for (const directory of ['api/', 'assets/', 'pieces/', 'engine/']) {
      assert.ok(fallback.source.includes(directory), `the SPA fallback must exclude /${directory}`);
    }
  }
  const broken = structuredClone(current);
  broken.rewrites[broken.rewrites.length - 1].source = '/((?!api/).*)';
  assert.ok(validateConfig(broken).problems.some((problem) => problem.includes('/assets')));
});

test('the transform refuses anything that is not a bare https origin', () => {
  for (const bad of ['', '   ', 'http://insecure.example', 'https://example.com/path', 'https://example.com/?x=1', 'not a url']) {
    assert.throws(() => normaliseRenderUrl(bad), /https|valid|origin|required/i, `should reject ${JSON.stringify(bad)}`);
  }
  assert.equal(normaliseRenderUrl('https://rookstone-api.onrender.com/'), 'https://rookstone-api.onrender.com');
});

test('a hand-broken config is rejected with a readable problem list', () => {
  const broken = structuredClone(current);
  broken.rewrites = [{ source: '/(.*)', destination: '/index.html' }];
  assert.equal(apiMode(broken), 'none');
  assert.ok(validateConfig(broken).problems.some((problem) => problem.includes('/api rewrite')));

  const functionConfig = structuredClone(current);
  delete functionConfig.functions;
  assert.ok(validateConfig(functionConfig).problems.some((problem) => problem.includes('api/index.ts')));
});

test('a cut-over that drops the mail edge or reorders it is rejected', () => {
  const render = toRenderConfig(current, 'https://rookstone-api.onrender.com');

  const withoutFunction = structuredClone(render);
  delete withoutFunction.functions;
  assert.ok(validateConfig(withoutFunction).problems.some((problem) => problem.includes('mail edge')));

  // Mail sent to Render is exactly the failure this design exists to prevent.
  const mailToRender = structuredClone(render);
  mailToRender.rewrites[0].destination = 'https://rookstone-api.onrender.com/api/auth/$1';
  assert.ok(validateConfig(mailToRender).problems.some((problem) => problem.includes('/api/auth/(.*)')));

  const reordered = structuredClone(render);
  // Render catch-all first: the mail routes after it would never be reached.
  reordered.rewrites = [reordered.rewrites[2], reordered.rewrites[0], reordered.rewrites[1], reordered.rewrites[3]];
  assert.ok(validateConfig(reordered).problems.some((problem) => problem.includes('before the Render catch-all')));

  const missingMail = structuredClone(render);
  missingMail.rewrites = missingMail.rewrites.filter((rule) => rule.source !== '/api/auth/(.*)');
  assert.ok(validateConfig(missingMail).problems.some((problem) => problem.includes('must stay on the Vercel function')));
});
