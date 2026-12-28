import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { ageOn, canonicalJson, deepFind, normalizeProviderDecision, verifyWebhookSignature } from '../../server/kyc/decision.js';
import { kycSettings } from '../../server/kyc/config.js';

const now = new Date('2026-12-27T00:00:00Z');

test('age is computed by the server from a provider-verified date of birth', () => {
  // Turns 18 exactly on this date: still 18.
  assert.equal(ageOn('2008-12-27', now), 18);
  // One day short of the birthday: 17.
  assert.equal(ageOn('2008-12-28', now), 17);
  assert.equal(ageOn('not-a-date'), null);
  assert.equal(ageOn('2030-01-01', now), null, 'future dates are rejected');
});

test('an approved Didit-style webhook with a DOB verifies age, identity and jurisdiction', () => {
  const decision = normalizeProviderDecision({
    session_id: 'sess_123',
    vendor_data: 'user-1',
    status: 'Approved',
    decision: {
      status: 'Approved',
      document: { document_type: 'PASSPORT', date_of_birth: '1990-04-02', issuing_country: 'zw' },
    },
  }, { ageThreshold: 18, trustIdForAge: false, now });

  assert.equal(decision.sessionId, 'sess_123');
  assert.equal(decision.userId, 'user-1');
  assert.equal(decision.approved, true);
  assert.equal(decision.dateOfBirth, '1990-04-02');
  assert.equal(decision.ageVerified, true);
  assert.equal(decision.identityVerified, true);
  assert.equal(decision.jurisdiction, 'ZW');
  assert.equal(decision.locationVerified, true);
});

test('an under-age date of birth is declined rather than verified', () => {
  const decision = normalizeProviderDecision({
    session_id: 'sess_under', status: 'Approved',
    decision: { document: { date_of_birth: '2011-05-01', country_code: 'ZW' } },
  }, { ageThreshold: 18, trustIdForAge: true, now });
  assert.equal(decision.ageVerified, false);
  assert.ok(decision.notes.includes('date_of_birth_below_18'));
});

test('without an age signal the account is not marked 18+ unless the operator opts in', () => {
  const payload = { session_id: 'sess_id', status: 'Approved', decision: { document_type: 'NATIONAL_ID' } };
  const strict = normalizeProviderDecision(payload, { ageThreshold: 18, trustIdForAge: false, now });
  assert.equal(strict.identityVerified, true);
  assert.equal(strict.ageVerified, false);
  assert.ok(strict.notes.includes('age_signal_missing'));

  const trusting = normalizeProviderDecision(payload, { ageThreshold: 18, trustIdForAge: true, now });
  assert.equal(trusting.ageVerified, true);
  assert.ok(trusting.notes.includes('age_from_approved_id_document'));
});

test('an age-estimation workflow with no document still verifies 18+', () => {
  // The cheaper "Age verification" template returns a number, not a DOB.
  const decision = normalizeProviderDecision({
    session_id: 'sess_age', status: 'Approved',
    decision: { age_estimation: { estimated_age: 27, country_code: 'ZW' } },
  }, { ageThreshold: 18, trustIdForAge: false, now });
  assert.equal(decision.approved, true);
  assert.equal(decision.dateOfBirth, null);
  assert.equal(decision.ageVerified, true);
  assert.ok(decision.notes.includes('age_from_provider_estimate'));

  const minor = normalizeProviderDecision({
    session_id: 'sess_minor', status: 'Approved',
    decision: { age_estimation: { estimated_age: 15 } },
  }, { ageThreshold: 18, trustIdForAge: false, now });
  assert.equal(minor.ageVerified, false);
  assert.ok(minor.notes.includes('provider_estimated_age_below_18'));
});

test('a date of birth beats an age estimate when a payload carries both', () => {
  const decision = normalizeProviderDecision({
    session_id: 'sess_both', status: 'Approved',
    decision: { document: { date_of_birth: '2012-01-02' }, age_estimation: { age: 24 } },
  }, { ageThreshold: 18, trustIdForAge: false, now });
  assert.equal(decision.ageVerified, false, 'the document DOB is authoritative');
  assert.ok(decision.notes.includes('date_of_birth_below_18'));
});

test('declined and unknown statuses never verify anything', () => {
  const declined = normalizeProviderDecision(
    { session_id: 's1', status: 'Declined', decision: { document: { date_of_birth: '1990-01-01', country_code: 'ZW' } } },
    { ageThreshold: 18, trustIdForAge: true, now },
  );
  assert.equal(declined.approved, false);
  assert.equal(declined.ageVerified, false);
  assert.equal(declined.identityVerified, false);

  const unknown = normalizeProviderDecision({ session_id: 's2', status: 'weird-vendor-status' }, { ageThreshold: 18, trustIdForAge: true, now });
  assert.equal(unknown.status, 'review');
  assert.equal(unknown.approved, false);
});

test('deepFind prefers the named key and ignores empty values', () => {
  assert.equal(deepFind({ a: { country: '' }, b: { country: 'ZW' } }, ['country']), 'ZW');
  assert.equal(deepFind([{ session_id: 'x' }], ['session_id']), 'x');
  assert.equal(deepFind({ nothing: 1 }, ['country']), undefined);
});

test('webhook signatures are HMAC over the raw body and fail closed', () => {
  const raw = '{"session_id":"s1","status":"Approved"}';
  const secret = 'test-kyc-secret';
  const hex = createHmac('sha256', secret).update(raw).digest('hex');
  const base64 = createHmac('sha256', secret).update(raw).digest('base64');

  assert.equal(verifyWebhookSignature(raw, { 'x-signature': hex }, secret).ok, true);
  assert.equal(verifyWebhookSignature(raw, { 'x-kyc-signature': `sha256=${hex}` }, secret).ok, true);
  assert.equal(verifyWebhookSignature(raw, { 'x-signature-v2': base64 }, secret).ok, true);
  // Key order alone is tolerated (canonical form), but any changed value is not:
  // a signature over one payload can never authorise a different decision.
  assert.equal(verifyWebhookSignature('{"status":"Approved","session_id":"s1"}', { 'x-signature': hex }, secret).ok, true);
  assert.equal(verifyWebhookSignature('{"status":"Declined","session_id":"s1"}', { 'x-signature': hex }, secret).ok, false);
  assert.equal(verifyWebhookSignature(raw, {}, secret).ok, false);
  assert.equal(verifyWebhookSignature(raw, {}, secret).reason, 'missing_signature');
  assert.equal(verifyWebhookSignature(raw, { 'x-signature': hex }, '').ok, false, 'no secret means no accepted webhook');
});

test('Didit X-Signature-V2 is verified over canonical JSON, not the transmitted bytes', () => {
  const secret = 'didit-webhook-secret';
  // Didit sorts keys and uses compact separators when signing.
  const body = { status: 'Approved', session_id: 'sess_v2', vendor_data: 'user-9', decision: { document_type: 'PASSPORT', date_of_birth: '1990-04-02' } };
  const canonical = canonicalJson(JSON.stringify(body))!;
  const signature = createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');
  // The same logical payload, re-encoded with whitespace and different key order.
  const transmitted = JSON.stringify({ vendor_data: 'user-9', session_id: 'sess_v2', status: 'Approved', decision: { date_of_birth: '1990-04-02', document_type: 'PASSPORT' } }, null, 2);
  const result = verifyWebhookSignature(transmitted, { 'x-signature-v2': signature }, secret);
  assert.equal(result.ok, true);
  assert.equal(result.scheme, 'canonical');

  // A frame that reshapes the payload must still fail.
  const tampered = transmitted.replace('1990-04-02', '2012-04-02');
  assert.equal(verifyWebhookSignature(tampered, { 'x-signature-v2': signature }, secret).ok, false);
});

test('stale webhook timestamps are rejected when the sender supplies one', () => {
  const secret = 'timestamp-secret';
  const raw = JSON.stringify({ session_id: 's', status: 'Approved' });
  const signature = createHmac('sha256', secret).update(raw, 'utf8').digest('hex');
  const nowSeconds = 1_800_000_000;
  assert.equal(
    verifyWebhookSignature(raw, { 'x-signature': signature, 'x-timestamp': String(nowSeconds - 30) }, secret, { nowSeconds }).ok,
    true,
  );
  const stale = verifyWebhookSignature(raw, { 'x-signature': signature, 'x-timestamp': String(nowSeconds - 3600) }, secret, { nowSeconds });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'stale_timestamp');
});

test('KYC settings report exactly which variables are missing', () => {
  const keys = ['KYC_PROVIDER', 'KYC_API_KEY', 'DIDIT_API_KEY', 'KYC_WORKFLOW_ID', 'DIDIT_WORKFLOW_ID', 'KYC_SESSION_URL', 'KYC_WEBHOOK_SECRET', 'KYC_AUTH_SCHEME'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const restore = () => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };
  try {
    for (const key of keys) delete process.env[key];

    const disabled = kycSettings();
    assert.equal(disabled.provider, 'disabled');
    assert.equal(disabled.configured, false);

    process.env.KYC_PROVIDER = 'didit';
    const partial = kycSettings();
    assert.equal(partial.configured, false);
    assert.ok(partial.missing.some((item) => item.includes('KYC_API_KEY')));
    assert.ok(partial.missing.some((item) => item.includes('KYC_WORKFLOW_ID')));

    process.env.KYC_API_KEY = 'key';
    process.env.KYC_WORKFLOW_ID = 'wf';
    const ready = kycSettings();
    assert.equal(ready.configured, true, 'a session can start without a webhook secret');
    process.env.KYC_WEBHOOK_SECRET = 'secret';
    assert.equal(kycSettings().webhookConfigured, true);
    assert.equal(ready.sessionUrl, 'https://verification.didit.me/v3/session/');
    assert.equal(ready.ageThreshold, 18);

    process.env.KYC_PROVIDER = 'generic';
    delete process.env.KYC_SESSION_URL;
    assert.ok(kycSettings().missing.some((item) => item.includes('KYC_SESSION_URL')), 'generic providers need an explicit endpoint');
  } finally {
    restore();
  }
});
