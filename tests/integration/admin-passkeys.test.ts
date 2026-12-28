import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, createAdmin } from '../helpers.js';

/**
 * Device management is the recovery path for a lost or replaced phone, so it is
 * exercised directly: the passkey row is seeded, then renamed, refused without
 * the current password, and revoked. WebAuthn itself is the browser's job and is
 * covered end to end elsewhere; here the rule is that only the owner can manage
 * a credential and that the password — not the session alone — authorises removal.
 */
test('an administrator can recognise and remove their own device passkeys', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const admin = await createAdmin(harness.ctx, 'DeviceAdmin', 'device-admin@example.com');
  const adminClient = harness.client();
  await adminClient.login(admin.email, admin.password);

  const empty = await adminClient.get('/api/admin/passkeys');
  assert.equal(empty.status, 200, JSON.stringify(empty.body));
  assert.deepEqual(empty.body.items, []);

  const credentialId = 'Y3JlZGVudGlhbC1mb3ItZGV2aWNlLXRlc3QtMDAx';
  await harness.ctx.db.query(
    `INSERT INTO admin_passkeys(credential_id,user_id,public_key,counter,transports,device_type,backed_up)
     VALUES($1,$2,$3,0,'[]'::jsonb,'multiDevice',TRUE)`,
    [credentialId, admin.id, 'cHVibGljLWtleS1wbGFjZWhvbGRlcg'],
  );

  const listed = await adminClient.get('/api/admin/passkeys');
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.items.length, 1);
  assert.equal(listed.body.items[0].label, null);
  assert.equal(listed.body.items[0].fingerprint, credentialId.slice(-6));
  assert.equal(listed.body.items[0].deviceType, 'multiDevice');
  assert.equal(listed.body.items[0].backedUp, true);

  const invalidName = await adminClient.post(`/api/admin/passkeys/${credentialId}/label`, { label: '' });
  assert.equal(invalidName.status, 400, JSON.stringify(invalidName.body));
  const renamed = await adminClient.post(`/api/admin/passkeys/${credentialId}/label`, { label: '  Pixel 8 · Chrome  ' });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.equal(renamed.body.items[0].label, 'Pixel 8 · Chrome');

  // A different administrator cannot touch, rename or remove this credential.
  const other = await createAdmin(harness.ctx, 'OtherAdmin', 'other-admin@example.com');
  const otherClient = harness.client();
  await otherClient.login(other.email, other.password);
  const strangerRename = await otherClient.post(`/api/admin/passkeys/${credentialId}/label`, { label: 'mine now' });
  assert.equal(strangerRename.status, 404, JSON.stringify(strangerRename.body));
  const strangerRevoke = await otherClient.post(`/api/admin/passkeys/${credentialId}/revoke`, { password: other.password });
  assert.equal(strangerRevoke.status, 404, JSON.stringify(strangerRevoke.body));
  assert.equal((await otherClient.get('/api/admin/passkeys')).body.items.length, 0);

  // A passkey approval issued for a pending action must not survive a removal.
  await harness.ctx.db.query(
    `INSERT INTO admin_passkey_approvals(token_hash,user_id,intent,expires_at) VALUES('hash-1',$1,'POST:/admin/x:0',now()+interval '90 seconds')`,
    [admin.id],
  );
  const noPassword = await adminClient.post(`/api/admin/passkeys/${credentialId}/revoke`, {});
  assert.equal(noPassword.status, 400, JSON.stringify(noPassword.body));
  const wrongPassword = await adminClient.post(`/api/admin/passkeys/${credentialId}/revoke`, { password: 'not-the-password' });
  assert.equal(wrongPassword.status, 401, JSON.stringify(wrongPassword.body));
  assert.equal((await harness.ctx.db.query('SELECT count(*)::int AS n FROM admin_passkeys WHERE user_id=$1', [admin.id])).rows[0].n, 1);

  const revoked = await adminClient.post(`/api/admin/passkeys/${credentialId}/revoke`, { password: admin.password });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  assert.equal(revoked.body.remaining, 0);
  assert.deepEqual(revoked.body.items, []);
  assert.equal((await harness.ctx.db.query('SELECT count(*)::int AS n FROM admin_passkeys WHERE user_id=$1', [admin.id])).rows[0].n, 0);
  assert.equal((await harness.ctx.db.query('SELECT count(*)::int AS n FROM admin_passkey_approvals WHERE user_id=$1', [admin.id])).rows[0].n, 0);

  const auditRows = await harness.ctx.db.query(
    `SELECT event FROM audit_events WHERE event IN ('admin_passkey.enrolled','admin_passkey.relabelled','admin_passkey.revoked') ORDER BY created_at`,
  );
  assert.ok(auditRows.rows.some((row: { event: string }) => row.event === 'admin_passkey.relabelled'));
  assert.ok(auditRows.rows.some((row: { event: string }) => row.event === 'admin_passkey.revoked'));

  // Registration still demands the current password before a device is bound.
  const noPwOptions = await adminClient.post('/api/admin/passkeys/register/options', {});
  assert.equal(noPwOptions.status, 400, JSON.stringify(noPwOptions.body));
  const wrongPwOptions = await adminClient.post('/api/admin/passkeys/register/options', { password: 'nope' });
  assert.equal(wrongPwOptions.status, 401, JSON.stringify(wrongPwOptions.body));
});
