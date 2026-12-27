import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { canonicalJson } from '../../server/kyc/decision.js';
import { createHarness, createAdmin } from '../helpers.js';

const KYC_ENV = {
  KYC_PROVIDER: 'generic',
  KYC_API_KEY: 'test-kyc-key',
  KYC_SESSION_URL: 'http://127.0.0.1:9/session',
  KYC_WEBHOOK_SECRET: 'test-kyc-webhook-secret',
};

const sign = (raw: string, secret = KYC_ENV.KYC_WEBHOOK_SECRET) =>
  createHmac('sha256', secret).update(raw).digest('hex');

/**
 * End-to-end automation: the user starts a session, the vendor calls back with
 * a signed payload, and the server — not an operator — writes the flags. Age is
 * derived from the provider-verified date of birth.
 */
test('signed provider webhooks verify age and identity automatically', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const saved = Object.fromEntries(Object.keys(KYC_ENV).map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const key of Object.keys(KYC_ENV)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  const player = harness.client();
  const registered = await player.register('KycPlayer', 'kyc@example.com');

  // ---- no provider connected: the server refuses to fake a session
  const unconfigured = await player.post('/api/auth/kyc/session', {});
  assert.equal(unconfigured.status, 503, JSON.stringify(unconfigured.body));
  assert.match(String(unconfigured.body.error.message), /not connected/i);
  const noWebhook = await player.post('/api/auth/kyc/webhook', '{}', {});
  assert.equal(noWebhook.status, 503, 'a webhook cannot be accepted while no provider is configured');

  // ---- provider configured, but unreachable: a clear failure, not a fake pass
  Object.assign(process.env, KYC_ENV);
  const eligibility = await player.get('/api/eligibility');
  assert.equal(eligibility.body.verification.providerConfigured, true);
  const unreachable = await player.post('/api/auth/kyc/session', {});
  assert.equal(unreachable.status, 503, JSON.stringify(unreachable.body));
  const failedSession = await harness.ctx.db.query<{ status: string; failure_reason: string }>(
    'SELECT status, failure_reason FROM kyc_sessions WHERE user_id = $1', [registered.user.id]);
  assert.equal(failedSession.rows[0]?.status, 'failed');
  assert.match(String(failedSession.rows[0]?.failure_reason), /provider_unreachable/);
  // A failed attempt must not look like a pending verification to the user.
  const afterFailure = await player.get('/api/me/international');
  assert.equal(afterFailure.body.verification.pending, false);

  // ---- an unsigned or badly signed webhook is rejected outright
  const approvedPayload = JSON.stringify({
    session_id: 'prov-session-1',
    vendor_data: registered.user.id,
    status: 'Approved',
    decision: {
      status: 'Approved',
      document: { document_type: 'PASSPORT', date_of_birth: '1990-04-02', issuing_country: 'ZW' },
    },
  });
  const unsigned = await player.post('/api/auth/kyc/webhook', approvedPayload, {});
  assert.equal(unsigned.status, 401, JSON.stringify(unsigned.body));
  const wrongKey = await player.post('/api/auth/kyc/webhook', approvedPayload, {
    headers: { 'x-signature': sign(approvedPayload, 'not-the-secret') },
  });
  assert.equal(wrongKey.status, 401);

  // ---- a real session, then the signed approval
  const sessionId = '11111111-1111-4111-8111-111111111111';
  await harness.ctx.db.query(
    `INSERT INTO kyc_sessions (id, user_id, provider, provider_session_id, status)
     VALUES ($1,$2,'generic','prov-session-1','pending')`, [sessionId, registered.user.id]);
  const pendingView = await player.get('/api/me/international');
  assert.equal(pendingView.body.verification.pending, true, 'an open session is reported as pending');

  const approved = await player.post('/api/auth/kyc/webhook', approvedPayload, {
    headers: { 'x-signature': sign(approvedPayload) },
  });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.applied, true);
  assert.equal(approved.body.status, 'approved');

  const user = await harness.ctx.db.query<{
    age_verified: boolean; identity_verified: boolean; eligibility_jurisdiction: string;
    eligibility_verified_at: Date | null; location_verified_at: Date | null;
  }>(
    `SELECT age_verified, identity_verified, eligibility_jurisdiction,
            eligibility_verified_at, location_verified_at
     FROM users WHERE id = $1`, [registered.user.id]);
  assert.equal(user.rows[0]?.age_verified, true, 'the server derived 18+ from the DOB');
  assert.equal(user.rows[0]?.identity_verified, true);
  assert.equal(String(user.rows[0]?.eligibility_jurisdiction).trim(), 'ZW');
  assert.ok(user.rows[0]?.location_verified_at);

  const stored = await harness.ctx.db.query<{ status: string; decision: Record<string, unknown> }>(
    'SELECT status, decision FROM kyc_sessions WHERE id = $1', [sessionId]);
  assert.equal(stored.rows[0]?.status, 'approved');
  assert.equal((stored.rows[0]?.decision as any)?.dateOfBirth, '1990-04-02');

  const audit = await harness.ctx.db.query<{ event: string }>(
    "SELECT event FROM audit_events WHERE event = 'eligibility.provider_verified' AND entity_id = $1",
    [registered.user.id]);
  assert.equal(audit.rows.length, 1, 'the provider decision is audited');

  const notified = await harness.ctx.db.query<{ title: string }>(
    "SELECT title FROM notifications WHERE user_id = $1 AND type = 'verification'", [registered.user.id]);
  assert.equal(notified.rows.length, 1);

  // The account view reflects it, and the platform gate still explains itself.
  const verified = await player.get('/api/me/international');
  assert.equal(verified.body.verification.ageVerified, true);
  assert.equal(verified.body.verification.identityVerified, true);
  assert.equal(verified.body.verification.pending, false);
  assert.ok(
    verified.body.moneyMatches.blockers.every((reason: string) => !/18\+ age check is required/i.test(reason)),
    'the age blocker is gone once the provider verified it',
  );

  // ---- replaying the same webhook is idempotent
  const replay = await player.post('/api/auth/kyc/webhook', approvedPayload, {
    headers: { 'x-signature': sign(approvedPayload) },
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.applied, false);
  assert.equal(replay.body.reason, 'already_applied');

  // ---- unknown session ids are acknowledged but change nothing
  const unknown = await player.post('/api/auth/kyc/webhook', JSON.stringify({ session_id: 'does-not-exist', status: 'Approved' }), {
    headers: { 'x-signature': sign(JSON.stringify({ session_id: 'does-not-exist', status: 'Approved' })) },
  });
  assert.equal(unknown.status, 200);
  assert.equal(unknown.body.reason, 'unknown_session');

  // ---- Didit signs X-Signature-V2 over canonical JSON, so a re-encoded body
  // (whitespace, key order) must still verify.
  const canonicalPlayer = harness.client();
  const canonicalAccount = await canonicalPlayer.register('KycCanonical', 'kyc-canonical@example.com');
  await harness.ctx.db.query(
    `INSERT INTO kyc_sessions (id, user_id, provider, provider_session_id, status)
     VALUES ('55555555-5555-4555-8555-555555555555',$1,'generic','prov-session-5','pending')`, [canonicalAccount.user.id]);
  const canonicalBody = {
    session_id: 'prov-session-5',
    vendor_data: canonicalAccount.user.id,
    status: 'Approved',
    decision: { document: { document_type: 'NATIONAL_ID', date_of_birth: '1995-02-02', country_code: 'ZW' } },
  };
  const canonicalSignature = createHmac('sha256', KYC_ENV.KYC_WEBHOOK_SECRET)
    .update(canonicalJson(JSON.stringify(canonicalBody))!, 'utf8').digest('hex');
  const reordered = JSON.stringify({
    status: 'Approved',
    decision: { document: { country_code: 'ZW', date_of_birth: '1995-02-02', document_type: 'NATIONAL_ID' } },
    vendor_data: canonicalAccount.user.id,
    session_id: 'prov-session-5',
  }, null, 2);
  const canonicalResult = await canonicalPlayer.post('/api/auth/kyc/webhook', reordered, {
    headers: { 'x-signature-v2': canonicalSignature, 'x-timestamp': String(Math.floor(Date.now() / 1000)) },
  });
  assert.equal(canonicalResult.status, 200, JSON.stringify(canonicalResult.body));
  assert.equal(canonicalResult.body.applied, true);
  const canonicalRow = await harness.ctx.db.query<{ age_verified: boolean; identity_verified: boolean }>(
    'SELECT age_verified, identity_verified FROM users WHERE id = $1', [canonicalAccount.user.id]);
  assert.equal(canonicalRow.rows[0]?.age_verified, true);
  assert.equal(canonicalRow.rows[0]?.identity_verified, true);

  // A stale timestamp is refused even with a valid signature.
  const stale = await canonicalPlayer.post('/api/auth/kyc/webhook', reordered, {
    headers: { 'x-signature-v2': canonicalSignature, 'x-timestamp': String(Math.floor(Date.now() / 1000) - 3600) },
  });
  assert.equal(stale.status, 401, 'replayed deliveries outside the window are rejected');
  assert.match(String(stale.body.error.message), /timestamp/i);

  // ---- an under-age document is declined, not verified
  const minor = harness.client();
  const minorAccount = await minor.register('KycMinor', 'kyc-minor@example.com');
  await harness.ctx.db.query(
    `INSERT INTO kyc_sessions (id, user_id, provider, provider_session_id, status)
     VALUES ('22222222-2222-4222-8222-222222222222',$1,'generic','prov-session-2','pending')`, [minorAccount.user.id]);
  const minorPayload = JSON.stringify({
    session_id: 'prov-session-2', status: 'Approved',
    decision: { document: { document_type: 'BIRTH_CERTIFICATE', date_of_birth: '2012-01-01', country_code: 'ZW' } },
  });
  const minorResult = await minor.post('/api/auth/kyc/webhook', minorPayload, {
    headers: { 'x-signature': sign(minorPayload) },
  });
  assert.equal(minorResult.status, 200, JSON.stringify(minorResult.body));
  assert.equal(minorResult.body.applied, true, 'identity can still be verified');
  const minorRow = await harness.ctx.db.query<{ age_verified: boolean }>(
    'SELECT age_verified FROM users WHERE id = $1', [minorAccount.user.id]);
  assert.equal(minorRow.rows[0]?.age_verified, false, 'a minor must never be marked 18+');
  const minorSession = await harness.ctx.db.query<{ status: string; decision: Record<string, unknown> }>(
    "SELECT status, decision FROM kyc_sessions WHERE id = '22222222-2222-4222-8222-222222222222'");
  assert.equal(minorSession.rows[0]?.status, 'approved');
  assert.ok(
    ((minorSession.rows[0]?.decision as any)?.notes ?? []).includes('date_of_birth_below_18'),
    'the refusal to infer 18+ is recorded on the session',
  );

  // ---- a declined decision notifies the user and verifies nothing
  const declinedAccount = await harness.client().register('KycDeclined', 'kyc-declined@example.com');
  await harness.ctx.db.query(
    `INSERT INTO kyc_sessions (id, user_id, provider, provider_session_id, status)
     VALUES ('33333333-3333-4333-8333-333333333333',$1,'generic','prov-session-3','pending')`, [declinedAccount.user.id]);
  const declinedPayload = JSON.stringify({ session_id: 'prov-session-3', status: 'Declined', decision: { status: 'Declined' } });
  const declined = await player.post('/api/auth/kyc/webhook', declinedPayload, {
    headers: { 'x-signature': sign(declinedPayload) },
  });
  assert.equal(declined.status, 200);
  assert.equal(declined.body.status, 'declined');
  const declinedRow = await harness.ctx.db.query<{ age_verified: boolean; identity_verified: boolean }>(
    'SELECT age_verified, identity_verified FROM users WHERE id = $1', [declinedAccount.user.id]);
  assert.equal(declinedRow.rows[0]?.age_verified, false);
  assert.equal(declinedRow.rows[0]?.identity_verified, false);
  const declinedNote = await harness.ctx.db.query<{ title: string }>(
    "SELECT title FROM notifications WHERE user_id = $1 AND type = 'verification'", [declinedAccount.user.id]);
  assert.match(String(declinedNote.rows[0]?.title), /not completed/i);

  // ---- the user can see their own sessions, and the operator gets diagnostics
  const sessions = await player.get('/api/auth/kyc/sessions');
  assert.equal(sessions.status, 200, JSON.stringify(sessions.body));
  assert.equal(sessions.body.providerConfigured, true);
  assert.ok(sessions.body.items.length >= 2);

  const admin = await createAdmin(harness.ctx, 'KycAdmin', 'kyc-admin@example.com');
  const adminClient = harness.client();
  await adminClient.login(admin.email, admin.password);
  const overview = await adminClient.get('/api/admin/kyc');
  assert.equal(overview.status, 200, JSON.stringify(overview.body));
  assert.equal(overview.body.provider, 'generic');
  assert.equal(overview.body.configured, true);
  assert.match(String(overview.body.webhookUrl), /\/api\/auth\/kyc\/webhook$/);
  assert.ok(overview.body.counts.approved >= 2);
  assert.ok(Array.isArray(overview.body.sessions) && overview.body.sessions.length > 0);
  const playerOverview = await player.get('/api/admin/kyc');
  assert.equal(playerOverview.status, 403, 'provider diagnostics are administrator-only');
});
