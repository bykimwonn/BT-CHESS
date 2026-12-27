import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, createAdmin } from '../helpers.js';

/**
 * Operator-recorded verification is the accountable fallback when no identity
 * vendor is connected. The security properties that matter: a player can never
 * self-verify, the operator must confirm, document and cite evidence, and every
 * record lands in the admin-action and audit logs.
 */
test('operator-recorded verification is audited and never self-service', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const player = harness.client();
  const registered = await player.register('VerifyPlayer', 'verify@example.com');

  // A player cannot record a verification for themselves or anybody else.
  const selfService = await player.post(`/api/admin/users/${registered.user.id}/verification`, {
    ageVerified: true, identityVerified: true, providerReference: 'self declared',
    reason: 'I am definitely over 18', confirm: true,
  });
  assert.equal(selfService.status, 403);
  const untouched = await harness.ctx.db.query<{ age_verified: boolean; identity_verified: boolean }>(
    'SELECT age_verified, identity_verified FROM users WHERE id = $1', [registered.user.id],
  );
  assert.equal(untouched.rows[0]?.age_verified, false, 'a player must not be able to self-verify their age');

  const admin = await createAdmin(harness.ctx, 'VerifyAdmin', 'verify-admin@example.com');
  const adminClient = harness.client();
  await adminClient.login(admin.email, admin.password);

  // Missing confirmation, documentation or evidence reference is rejected.
  const noConfirm = await adminClient.post(`/api/admin/users/${registered.user.id}/verification`, {
    ageVerified: true, providerReference: 'in-person check 2026-12-27',
    reason: 'checked photo id in person', confirm: false,
  });
  assert.equal(noConfirm.status, 400, JSON.stringify(noConfirm.body));
  const noReference = await adminClient.post(`/api/admin/users/${registered.user.id}/verification`, {
    ageVerified: true, providerReference: '', reason: 'checked photo id in person', confirm: true,
  });
  assert.equal(noReference.status, 400, JSON.stringify(noReference.body));
  const nothingSelected = await adminClient.post(`/api/admin/users/${registered.user.id}/verification`, {
    providerReference: 'in-person check 2026-12-27', reason: 'checked photo id in person', confirm: true,
  });
  assert.equal(nothingSelected.status, 400, JSON.stringify(nothingSelected.body));

  // A documented record succeeds and flips the account state.
  const recorded = await adminClient.post(`/api/admin/users/${registered.user.id}/verification`, {
    ageVerified: true,
    identityVerified: true,
    jurisdiction: 'zw',
    locationVerified: true,
    providerReference: 'in-person check 2026-12-27',
    reason: 'checked government photo id in person at the Harare office',
    confirm: true,
  });
  assert.equal(recorded.status, 200, JSON.stringify(recorded.body));
  assert.equal(recorded.body.verification.ageVerified, true);
  assert.equal(recorded.body.verification.identityVerified, true);
  assert.equal(recorded.body.verification.jurisdiction, 'ZW');

  const row = await harness.ctx.db.query<{
    age_verified: boolean; identity_verified: boolean; eligibility_jurisdiction: string;
    eligibility_verified_at: Date | null; location_verified_at: Date | null;
  }>(
    `SELECT age_verified, identity_verified, eligibility_jurisdiction,
            eligibility_verified_at, location_verified_at
     FROM users WHERE id = $1`, [registered.user.id],
  );
  assert.equal(row.rows[0]?.age_verified, true);
  assert.equal(row.rows[0]?.identity_verified, true);
  assert.equal(String(row.rows[0]?.eligibility_jurisdiction).trim(), 'ZW');
  assert.ok(row.rows[0]?.eligibility_verified_at, 'jurisdiction verification is timestamped');
  assert.ok(row.rows[0]?.location_verified_at, 'location verification is timestamped');

  const action = await harness.ctx.db.query<{ action: string; reason: string; metadata: Record<string, unknown> }>(
    "SELECT action, reason, metadata FROM admin_actions WHERE action = 'user.verification' AND target_id = $1",
    [registered.user.id],
  );
  assert.equal(action.rows.length, 1, 'the record must be an audited admin action');
  assert.match(String(action.rows[0]?.reason), /government photo id/);
  assert.equal(Boolean((action.rows[0]?.metadata as any)?.selfAttestation), false);

  const audit = await harness.ctx.db.query<{ event: string }>(
    "SELECT event FROM audit_events WHERE event = 'eligibility.operator_verified' AND actor_id = $1", [admin.id],
  );
  assert.ok(audit.rows.length >= 1, 'the record must appear in the audit log');

  const notified = await harness.ctx.db.query<{ title: string }>(
    "SELECT title FROM notifications WHERE user_id = $1 AND type = 'verification'", [registered.user.id],
  );
  assert.equal(notified.rows.length, 1, 'the account holder is told the operator changed their verification');

  // The account view reports the new per-step state, while the platform-level
  // money blocker remains because this harness runs in free mode.
  const eligibility = await player.get('/api/me/international');
  assert.equal(eligibility.status, 200, JSON.stringify(eligibility.body));
  assert.equal(eligibility.body.verification.ageVerified, true);
  assert.equal(eligibility.body.verification.identityVerified, true);
  assert.equal(eligibility.body.verification.jurisdictionVerified, true);
  assert.equal(eligibility.body.verification.locationVerified, true);
  assert.equal(eligibility.body.moneyMatches.allowed, false, 'operator verification alone must not enable real money');
  assert.ok(
    eligibility.body.moneyMatches.blockers.some((reason: string) => /free|disabled|legal|provider/i.test(reason)),
    'platform-level blockers still explain why money matches are off',
  );

  // An operator verifying their own account is allowed for testing but must be
  // flagged in the audit metadata so it is never mistaken for an independent check.
  const selfRecord = await adminClient.post(`/api/admin/users/${admin.id}/verification`, {
    ageVerified: true, providerReference: 'self test 2026-12-27',
    reason: 'operator testing the verification flow', confirm: true,
  });
  assert.equal(selfRecord.status, 200, JSON.stringify(selfRecord.body));
  const selfAction = await harness.ctx.db.query<{ metadata: Record<string, unknown> }>(
    "SELECT metadata FROM admin_actions WHERE action = 'user.verification' AND target_id = $1", [admin.id],
  );
  assert.equal(Boolean((selfAction.rows[0]?.metadata as any)?.selfAttestation), true);
});
