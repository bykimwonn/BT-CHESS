import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { env } = await import('../../server/config/env.js');
const { signActivation, activationPayload, loadActivation, evaluateCompliance } = await import('../../server/config/compliance.js');

test('activation signatures cover all material fields', () => {
  const manifest = {
    schema: 1 as const, jurisdiction: 'ZW', legalOpinionRef: 'LO-1', licenceRef: 'LIC-1',
    providerApprovalRef: 'PAY-1', ageVerificationProvider: 'Provider', amlOfficerRef: 'AML-1',
    approvedBy: 'Officer', approvedAt: '2026-10-26T00:00:00.000Z', expiresAt: '2027-10-26T00:00:00.000Z',
  };
  const signature = signActivation(manifest, 'a-compliance-signing-key-that-is-long-enough');
  assert.match(signature, /^[0-9a-f]{64}$/);
  const changed = { ...manifest, licenceRef: 'LIC-2' };
  assert.notEqual(activationPayload(manifest), activationPayload(changed));
  assert.notEqual(signature, signActivation(changed, 'a-compliance-signing-key-that-is-long-enough'));
});

test('real-money activation requires a valid signed manifest and independent flags', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rookstone-compliance-'));
  const activationPath = path.join(dir, 'activation.json');
  const key = 'a-compliance-signing-key-that-is-long-enough';
  const original = {
    path: env.complianceActivationPath, key: env.complianceSigningKey,
    legal: env.legalAuthorisationVerified, provider: env.providerApprovalVerified,
    age: env.ageVerificationProvider, mode: env.operatingMode,
  };
  try {
    const manifest = {
      schema: 1 as const, jurisdiction: 'ZW', legalOpinionRef: 'LO-1', licenceRef: 'LIC-1',
      providerApprovalRef: 'PAY-1', ageVerificationProvider: 'Approved18Plus', amlOfficerRef: 'AML-1',
      approvedBy: 'Compliance Officer', approvedAt: '2026-10-26T00:00:00.000Z', expiresAt: '2030-10-26T00:00:00.000Z',
    };
    fs.writeFileSync(activationPath, JSON.stringify({ ...manifest, signature: signActivation(manifest, key) }));
    env.complianceActivationPath = activationPath;
    env.complianceSigningKey = key;
    env.legalAuthorisationVerified = true;
    env.providerApprovalVerified = true;
    env.ageVerificationProvider = 'Approved18Plus';
    env.operatingMode = 'real';
    const valid = evaluateCompliance();
    assert.equal(valid.realMoneyEnabled, true, valid.blockers.join('; '));
    assert.equal(loadActivation().error, null);
    env.legalAuthorisationVerified = false;
    const blocked = evaluateCompliance();
    assert.equal(blocked.realMoneyEnabled, false);
    assert.ok(blocked.blockers.some((b) => /legal authorisation/i.test(b)));
    env.legalAuthorisationVerified = true;
    fs.writeFileSync(activationPath, JSON.stringify({ ...manifest, licenceRef: 'CHANGED', signature: signActivation(manifest, key) }));
    assert.match(loadActivation().error ?? '', /signature/i);
  } finally {
    env.complianceActivationPath = original.path;
    env.complianceSigningKey = original.key;
    env.legalAuthorisationVerified = original.legal;
    env.providerApprovalVerified = original.provider;
    env.ageVerificationProvider = original.age;
    env.operatingMode = original.mode;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the signed manifest can be supplied as configuration for bundle-only hosts', () => {
  const key = 'a-compliance-signing-key-that-is-long-enough';
  const manifest = {
    schema: 1 as const, jurisdiction: 'ZW', legalOpinionRef: 'LO-1', licenceRef: 'LIC-1',
    providerApprovalRef: 'PAY-1', ageVerificationProvider: 'didit', amlOfficerRef: 'AML-1',
    approvedBy: 'Operator', approvedAt: '2026-12-28T00:00:00.000Z', expiresAt: '2030-12-28T00:00:00.000Z',
  };
  const original = { key: env.complianceSigningKey, path: env.complianceActivationPath, inline: process.env.COMPLIANCE_ACTIVATION };
  try {
    env.complianceSigningKey = key;
    // A path that cannot exist, so only the inline document can satisfy the check.
    env.complianceActivationPath = path.join(os.tmpdir(), 'rookstone-no-such-manifest.json');
    process.env.COMPLIANCE_ACTIVATION = JSON.stringify({ ...manifest, signature: signActivation(manifest, key) });
    assert.equal(loadActivation().error, null);
    assert.equal(loadActivation().manifest?.ageVerificationProvider, 'didit');
    // Tampering is still rejected: the env route does not skip the signature.
    process.env.COMPLIANCE_ACTIVATION = JSON.stringify({ ...manifest, licenceRef: 'LIC-2', signature: signActivation(manifest, key) });
    assert.match(loadActivation().error ?? '', /signature/i);
    // An invalid document falls back to a clear error rather than silently passing.
    process.env.COMPLIANCE_ACTIVATION = '{"schema":1}';
    assert.match(loadActivation().error ?? '', /missing/i);
    // Base64 delivery is the same document, and is verified just as strictly.
    process.env.COMPLIANCE_ACTIVATION = Buffer.from(JSON.stringify({ ...manifest, signature: signActivation(manifest, key) })).toString('base64');
    assert.equal(loadActivation().error, null);
    process.env.COMPLIANCE_ACTIVATION = Buffer.from(JSON.stringify({ ...manifest, approvedBy: 'Someone else', signature: signActivation(manifest, key) })).toString('base64');
    assert.match(loadActivation().error ?? '', /signature/i);
  } finally {
    env.complianceSigningKey = original.key;
    env.complianceActivationPath = original.path;
    if (original.inline === undefined) delete process.env.COMPLIANCE_ACTIVATION;
    else process.env.COMPLIANCE_ACTIVATION = original.inline;
  }
});
