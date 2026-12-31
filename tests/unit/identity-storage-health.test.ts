import { test } from 'node:test';
import assert from 'node:assert/strict';
import { identityStorageReport } from '../../server/kyc/health.js';

/**
 * Uploading a National ID needs three Supabase variables plus the HMAC key.
 * When one is missing the server refuses every upload, which from the player's
 * side looks like nothing happening — so the operator has to be told exactly
 * which name is missing, and never the values themselves.
 */

const full = {
  SUPABASE_URL: 'https://xvuredrlstxzlsxfvota.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-key-that-must-not-be-echoed',
  SUPABASE_ID_BUCKET: 'national-id',
  ID_HASH_SECRET: 'a'.repeat(64),
} as const;

const read = (vars: Record<string, string | undefined>) => (key: string) => vars[key];

test('a fully configured deployment reports ready and names no missing variable', () => {
  const report = identityStorageReport(read({ ...full }));
  assert.equal(report.configured, true);
  assert.deepEqual(report.missing, []);
  assert.equal(report.host, 'xvuredrlstxzlsxfvota.supabase.co');
  assert.equal(report.bucket, 'national-id');
  assert.equal(report.hashSecret, true);
  assert.match(report.actions.join(' '), /Nothing to do/);
});

test('a missing service-role key fails closed and names only that variable', () => {
  const report = identityStorageReport(read({ ...full, SUPABASE_SERVICE_ROLE_KEY: '' }));
  assert.equal(report.configured, false);
  assert.deepEqual(report.missing, ['SUPABASE_SERVICE_ROLE_KEY']);
  assert.match(report.actions[0], /SUPABASE_SERVICE_ROLE_KEY/);
  assert.match(report.actions.join(' '), /refused/);
});

test('an unset deployment lists every variable in the order it should be filled', () => {
  const report = identityStorageReport(read({}));
  assert.equal(report.configured, false);
  assert.deepEqual(report.missing, [
    'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ID_BUCKET', 'ID_HASH_SECRET',
  ]);
  assert.equal(report.host, null);
  assert.equal(report.bucket, null);
  assert.equal(report.rotationLocked, false);
});

test('the report never carries a secret value', () => {
  const serialised = JSON.stringify(identityStorageReport(read({ ...full })));
  assert.ok(!serialised.includes(full.SUPABASE_SERVICE_ROLE_KEY));
  assert.ok(!serialised.includes(full.ID_HASH_SECRET));
});

test('a malformed project URL is called out instead of accepted', () => {
  const report = identityStorageReport(read({ ...full, SUPABASE_URL: 'xvuredrlstxzlsxfvota.supabase.co' }));
  assert.equal(report.configured, true);
  assert.equal(report.host, 'invalid-url');
  assert.match(report.actions.join(' '), /not a valid URL/);
});

test('rotation is flagged as locked once the hash key exists', () => {
  assert.equal(identityStorageReport(read({ ...full })).rotationLocked, true);
  assert.equal(identityStorageReport(read({ ...full, ID_HASH_SECRET: '' })).rotationLocked, false);
});
