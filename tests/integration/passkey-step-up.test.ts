import { test } from 'node:test';
import assert from 'node:assert/strict';

// The step-up middleware only exists in production, so this file opts into it.
process.env.TEST_NODE_ENV = 'production';
process.env.OPERATING_MODE = 'test';
process.env.TEST_OPERATING_MODE = 'test';
process.env.MOBILE_MONEY_MANUAL_ENABLED = 'true';
const { createHarness, createAdmin } = await import('../helpers.js');

/**
 * A bootstrapped administrator arrives with a temporary password and no device.
 * The WebAuthn step-up has to allow exactly one way out of that state — rotating
 * the temporary password — and then lock itself again.
 */
test('production admin step-up allows the first password rotation and nothing else', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const admin = await createAdmin(harness.ctx, 'ProdAdmin', 'prod-admin@example.com');
  await harness.ctx.db.query('UPDATE users SET must_change_password=true WHERE id=$1', [admin.id]);
  const client = harness.client();
  await client.login(admin.email, admin.password);

  const rotated = await client.post('/api/auth/change-password', { currentPassword: admin.password, newPassword: 'BrandNewPassword123!' });
  assert.equal(rotated.status, 200, JSON.stringify(rotated.body));

  // No passkey exists yet, so every other administrative mutation is refused.
  const blocked = await client.put('/api/admin/mobile-money/settings', {
    operatorName: 'Nope', operatorNumber: '+263776544035', supportPhone: '+263783291237',
    supportEmail: 'nope@example.com', depositNotice: 'No', withdrawalNotice: 'No',
  });
  assert.equal(blocked.status, 401, JSON.stringify(blocked.body));
  assert.match(String(blocked.body?.error?.message ?? ''), /passkey/i);

  const approvalBlocked = await client.post('/api/admin/passkeys/approval/options', { intent: 'POST:/admin/x:' + '0'.repeat(64) });
  assert.equal(approvalBlocked.status, 403, JSON.stringify(approvalBlocked.body));

  // Once a device is registered a later forced rotation must be approved too.
  await harness.ctx.db.query(
    `INSERT INTO admin_passkeys(credential_id,user_id,public_key,counter,transports,device_type,backed_up)
     VALUES('cHJvZC1hZG1pbi1kZXZpY2UtY3JlZGVudGlhbA',$1,'cHVibGljLWtleQ',0,'[]'::jsonb,'singleDevice',FALSE)`,
    [admin.id],
  );
  await harness.ctx.db.query('UPDATE users SET must_change_password=true WHERE id=$1', [admin.id]);
  const needsDevice = await client.post('/api/auth/change-password', { currentPassword: 'BrandNewPassword123!', newPassword: 'AnotherPassword123!' });
  assert.equal(needsDevice.status, 401, JSON.stringify(needsDevice.body));
  assert.match(String(needsDevice.body?.error?.message ?? ''), /passkey/i);
});
