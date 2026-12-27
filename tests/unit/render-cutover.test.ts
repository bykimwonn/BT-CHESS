import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { apiMode, normaliseRenderUrl, toLocalConfig, toRenderConfig, validateConfig } from '../../scripts/lib/render-cutover.mjs';

/**
 * The Vercel → Render cut-over is a config transform, so it is tested like code:
 * both shapes must route every /api depth to Express and keep the SPA fallback
 * last, and a bad service URL must be rejected before anything is written.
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

test('a render cut-over removes the function and forwards the path suffix', () => {
  const next = toRenderConfig(current, 'https://rookstone-api.onrender.com');
  assert.equal(apiMode(next), 'render');
  assert.equal(next.functions, undefined, 'the stale serverless backend must be removed');
  assert.deepEqual(next.rewrites[0], {
    source: '/api/(.*)',
    destination: 'https://rookstone-api.onrender.com/api/$1',
  });
  assert.deepEqual(validateConfig(next).problems, []);
  // Headers and build settings survive the switch untouched.
  assert.deepEqual(next.headers, current.headers);
  assert.equal(next.buildCommand, current.buildCommand);
});

test('rollback restores the single-function shape', () => {
  const render = toRenderConfig(current, 'https://rookstone-api.onrender.com');
  const back = toLocalConfig(render);
  assert.equal(apiMode(back), 'function');
  assert.deepEqual(back.rewrites[0], { source: '/api/(.*)', destination: '/api' });
  assert.equal(back.functions['api/index.ts'].maxDuration, 60);
  assert.deepEqual(validateConfig(back).problems, []);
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
