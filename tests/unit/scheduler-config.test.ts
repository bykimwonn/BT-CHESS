import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Tournaments end themselves, and game clocks are adjudicated — but only if
 * something calls the maintenance endpoint. A deployment that forgets to
 * schedule it looks perfectly healthy until the first event never closes, so the
 * schedule is checked here as configuration, not as a hope.
 */

const root = path.resolve(import.meta.dirname, '../..');

test('the deployment schedules the protected maintenance endpoint', () => {
  const vercel = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
  const crons = Array.isArray(vercel.crons) ? vercel.crons : [];
  assert.ok(
    crons.some((entry: any) => entry.path === '/api/cron/maintenance'),
    'vercel.json must schedule /api/cron/maintenance',
  );
  for (const entry of crons) {
    // Hobby plans only accept daily schedules; anything faster fails the build.
    assert.match(String(entry.schedule), /^\d+ \d+ \* \* \*$/, `unsupported cron schedule ${entry.schedule}`);
  }
});

test('a ten-minute tick backs the daily cron up', () => {
  const workflow = fs.readFileSync(path.join(root, '.github/workflows/maintenance.yml'), 'utf8');
  assert.match(workflow, /\*\/10 \* \* \* \*/, 'the workflow runs every ten minutes');
  assert.match(workflow, /\/api\/cron\/maintenance/, 'it calls the same endpoint the cron does');
  assert.match(workflow, /Authorization: Bearer \$CRON_SECRET/, 'and it authenticates with the shared secret');
});

test('the endpoint is documented as requiring a long secret', () => {
  const handler = fs.readFileSync(path.join(root, 'server/services/vercel-handler.ts'), 'utf8');
  assert.match(handler, /CRON_SECRET/, 'the handler reads CRON_SECRET');
  assert.match(handler, /length < 32/, 'a short secret is refused rather than accepted');
});

test('the app trusts the platform proxy without being told to', async () => {
  const { resolveTrustProxy } = await import('../../server/config/env.js');
  // Behind Vercel, the socket address is the platform's proxy: without this,
  // every player shares one rate-limit bucket.
  assert.equal(resolveTrustProxy({ VERCEL: '1' } as NodeJS.ProcessEnv), 1);
  // A container that faces the internet directly trusts nothing.
  assert.equal(resolveTrustProxy({} as NodeJS.ProcessEnv), 0);
  // An explicit value always wins, including an explicit zero on Vercel.
  assert.equal(resolveTrustProxy({ VERCEL: '1', TRUST_PROXY: '0' } as NodeJS.ProcessEnv), 0);
  assert.equal(resolveTrustProxy({ TRUST_PROXY: '2' } as NodeJS.ProcessEnv), 2);
});
