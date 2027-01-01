import test from 'node:test';
import assert from 'node:assert/strict';
import { hashNationalId, normalizeNationalId } from '../../server/kyc/national-id.js';

test('National ID normalization removes formatting and hashes equivalent values identically', () => {
  assert.equal(normalizeNationalId('08-123456 A 42'), '08123456A42');
  assert.equal(hashNationalId('08-123456 A 42','a'.repeat(32)), hashNationalId('08123456a42','a'.repeat(32)));
});

test('National ID normalization rejects short values', () => {
  assert.throws(() => normalizeNationalId('12-3'));
});
