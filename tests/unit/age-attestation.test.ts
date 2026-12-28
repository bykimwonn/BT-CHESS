import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attestationBlockers, validateAgeAttestation } from '../../server/eligibility/attestation.js';

const now = new Date('2026-12-27T00:00:00Z');

test('a plausible declaration over the threshold is accepted', () => {
  const verdict = validateAgeAttestation({ birthDate: '1996-03-14', ageThreshold: 18, now });
  assert.equal(verdict.ok, true);
  if (!verdict.ok) return;
  assert.equal(verdict.age, 30);
  assert.equal(verdict.birthDate, '1996-03-14');
});

test('exactly on the birthday counts as the threshold age', () => {
  const verdict = validateAgeAttestation({ birthDate: '2008-12-27', ageThreshold: 18, now });
  assert.equal(verdict.ok, true);
  if (verdict.ok) assert.equal(verdict.age, 18);
});

test('one day short of the threshold is refused, not silently stored', () => {
  const verdict = validateAgeAttestation({ birthDate: '2008-12-28', ageThreshold: 18, now });
  assert.equal(verdict.ok, false);
  if (verdict.ok) return;
  assert.equal(verdict.reason, 'under_age');
  assert.equal(verdict.age, 17);
});

test('the declared 18 is not the player’s to choose — the threshold comes from config', () => {
  // A deployment that requires 21 must refuse a 19-year-old declaration.
  const verdict = validateAgeAttestation({ birthDate: '2007-01-01', ageThreshold: 21, now });
  assert.equal(verdict.ok, false);
  if (!verdict.ok) assert.equal(verdict.reason, 'under_age');
});

test('garbage, future and implausible dates are rejected', () => {
  const cases: Array<[string, string]> = [
    ['14/03/1996', 'invalid_date'],
    ['1996-3-14', 'invalid_date'],
    ['', 'invalid_date'],
    ['2030-01-01', 'future_date'],
    ['1899-01-01', 'invalid_date'],
  ];
  for (const [birthDate, reason] of cases) {
    const verdict = validateAgeAttestation({ birthDate, ageThreshold: 18, now });
    assert.equal(verdict.ok, false, `${birthDate} must be refused`);
    if (!verdict.ok) assert.equal(verdict.reason, reason, `${birthDate} reason`);
  }
});

test('an unverified email never blocks the free declaration', () => {
  // A real account whose confirmation mail never arrived could not declare, and
  // had no other way forward: the free path must not depend on mail delivery.
  assert.deepEqual(attestationBlockers({ status: 'active', ageVerified: false }), []);
});

test('the declaration is refused only for an inactive account or an already-verified age', () => {
  assert.match(attestationBlockers({ status: 'suspended', ageVerified: false }).join(' '), /active account/i);
  assert.match(attestationBlockers({ status: 'active', ageVerified: true }).join(' '), /already verified/i);
});
