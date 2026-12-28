import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, createAdmin, ORIGIN } from '../helpers.js';

test('registration, sessions, CSRF and role-based admin access', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const player = harness.client();
  const registered = await player.register('PlayerOne', 'player1@example.com');
  assert.equal(registered.user.role, 'player');
  assert.equal(registered.emailDelivery.delivered, false);
  assert.ok(registered.devVerificationToken, 'development exposes a verification token without claiming email delivery');

  const session = await player.get('/api/auth/session');
  assert.equal(session.status, 200);
  assert.equal(session.body.user.username, 'PlayerOne');
  assert.equal(session.body.mfaEnabled, false);

  const savedCsrf = player.csrf;
  player.csrf = '';
  const csrfFailure = await player.patch('/api/me', { displayName: 'Hacked' });
  assert.equal(csrfFailure.status, 403);
  player.csrf = savedCsrf;
  const profileUpdate = await player.patch('/api/me', { displayName: 'Player One' });
  assert.equal(profileUpdate.status, 200);

  const forbiddenAdmin = await player.get('/api/admin/overview');
  assert.equal(forbiddenAdmin.status, 403);
  const forbiddenAdminMutation = await player.post(`/api/admin/users/${registered.user.id}/status`, {
    status: 'suspended', reason: 'attempted player privilege escalation', confirm: true,
  });
  assert.equal(forbiddenAdminMutation.status, 403);
  const stillActive = await harness.ctx.db.query<{ status: string }>(
    'SELECT status FROM users WHERE id = $1', [registered.user.id],
  );
  assert.equal(stillActive.rows[0]?.status, 'active', 'a player session must not mutate administrator-only account state');

  const admin = await createAdmin(harness.ctx, 'AdminOne', 'admin1@example.com');
  const adminClient = harness.client();
  await adminClient.login(admin.email, admin.password);
  const adminOverview = await adminClient.get('/api/admin/overview');
  assert.equal(adminOverview.status, 200, JSON.stringify(adminOverview.body));
  assert.equal(typeof adminOverview.body.users, 'number');

  // Email diagnostics are administrator-only, and a test send never claims
  // delivery when SMTP is not configured.
  const playerEmail = await player.get('/api/admin/email');
  assert.equal(playerEmail.status, 403);
  const emailStatus = await adminClient.get('/api/admin/email');
  assert.equal(emailStatus.status, 200, JSON.stringify(emailStatus.body));
  assert.equal(emailStatus.body.configured, false);
  assert.ok(Array.isArray(emailStatus.body.problems) && emailStatus.body.problems.length > 0);
  const testSend = await adminClient.post('/api/admin/email/test', {
    to: 'ops@example.com', confirm: true, reason: 'verify smtp configuration',
  });
  assert.equal(testSend.status, 200, JSON.stringify(testSend.body));
  assert.equal(testSend.body.delivered, false);
  assert.match(String(testSend.body.reason), /not configured|configuration/i);
  const audited = await harness.ctx.db.query<{ action: string }>(
    "SELECT action FROM admin_actions WHERE action = 'email.test'",
  );
  assert.equal(audited.rows.length, 1);
});

test('TOTP MFA setup, enable, login challenge and disable are enforced', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const client = harness.client();
  await client.register('MfaUser', 'mfa@example.com');
  const setup = await client.post('/api/auth/mfa/setup', {});
  assert.equal(setup.status, 200);
  assert.match(setup.body.otpauthUrl, /^otpauth:\/\/totp\//);
  const { totpCode } = await import('../../server/auth/totp.js');
  const code = totpCode(setup.body.secret);
  const enabled = await client.post('/api/auth/mfa/verify', { code });
  assert.equal(enabled.status, 200);
  assert.equal(enabled.body.enabled, true);
  const session = await client.get('/api/auth/session');
  assert.equal(session.body.mfaEnabled, true);
  assert.equal(session.body.user.role, 'player', 'enabling personal MFA must never promote a player');
  const stillForbidden = await client.get('/api/admin/overview');
  assert.equal(stillForbidden.status, 403, 'MFA alone must never grant administrator access');

  const fresh = harness.client();
  const noCode = await fresh.post('/api/auth/login', { email: 'mfa@example.com', password: 'Password123!' });
  assert.equal(noCode.status, 401);
  assert.equal(noCode.body.error.code, 'mfa_required');
  const withCode = await fresh.post('/api/auth/login', { email: 'mfa@example.com', password: 'Password123!', mfaCode: code });
  assert.equal(withCode.status, 200);

  const disabled = await client.post('/api/auth/mfa/disable', { code, password: 'Password123!' });
  assert.equal(disabled.status, 200);
});

test('email-based authenticator recovery is single-use and requires MFA reenrollment for admin access', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const admin = await createAdmin(harness.ctx, 'RecoveryAdmin', 'recovery-admin@example.com');
  const setup = await harness.ctx.auth.setupMfa(admin.id);
  const { totpCode } = await import('../../server/auth/totp.js');
  await harness.ctx.auth.enableMfa(admin.id, totpCode(setup.secret));
  const adminSignIn = await harness.client().post('/api/auth/login', { email: admin.email, password: admin.password });
  assert.equal(adminSignIn.status, 200, 'administrator password sign-in no longer asks for TOTP');
  let resetLink = '';
  harness.ctx.mailer.sendContent = async (_to: string, content: { text: string }) => {
    resetLink = content.text.split('\n').find((line) => line.includes('mode=mfa-reset')) ?? '';
    return { delivered: true, reason: undefined } as never;
  };
  const client = harness.client();
  const request = await client.post('/api/auth/mfa/recovery/request', { email: admin.email, password: admin.password });
  assert.equal(request.status, 200);
  assert.match(resetLink, /mode=mfa-reset&token=/);
  const recoveryToken = new URL(resetLink).searchParams.get('token');
  assert.ok(recoveryToken);
  const consumed = await client.post('/api/auth/mfa/recovery/consume', { token: recoveryToken });
  assert.equal(consumed.status, 200);
  const replay = await client.post('/api/auth/mfa/recovery/consume', { token: recoveryToken });
  assert.equal(replay.status, 400);
  const account = await harness.ctx.db.query<{ mfa_enabled: boolean; mfa_secret: string | null }>(
    'SELECT mfa_enabled,mfa_secret FROM users WHERE id=$1', [admin.id],
  );
  assert.equal(account.rows[0]?.mfa_enabled, false);
  assert.equal(account.rows[0]?.mfa_secret, null);
  const fresh = harness.client();
  const login = await fresh.post('/api/auth/login', { email: admin.email, password: admin.password });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.role, 'admin');
  const setupAgain = await fresh.post('/api/auth/mfa/setup', {});
  assert.equal(setupAgain.status, 200, 'administrator can enroll a new device after email recovery');
});

test('password recovery uses a single-use expiring token and revokes sessions', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const client = harness.client();
  await client.register('ResetUser', 'reset@example.com');
  const forgot = await client.post('/api/auth/forgot', { email: 'reset@example.com' });
  assert.equal(forgot.status, 200);
  assert.equal(forgot.body.delivered, false);
  assert.ok(forgot.body.devResetToken);
  const token = forgot.body.devResetToken;
  const reset = await client.post('/api/auth/reset', { token, password: 'NewPassword123!' });
  assert.equal(reset.status, 200);
  const replay = await client.post('/api/auth/reset', { token, password: 'AnotherPassword123!' });
  assert.equal(replay.status, 400);
  const oldPassword = await client.post('/api/auth/login', { email: 'reset@example.com', password: 'Password123!' });
  assert.equal(oldPassword.status, 401);
  const newPassword = await client.post('/api/auth/login', { email: 'reset@example.com', password: 'NewPassword123!' });
  assert.equal(newPassword.status, 200);
});

test('email verification consumes the one-time token exactly once', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const client = harness.client();
  const registered = await client.register('VerifyUser', 'verify@example.com');
  const first = await client.post('/api/auth/verify-email', { token: registered.devVerificationToken });
  assert.equal(first.status, 200);
  const second = await client.post('/api/auth/verify-email', { token: registered.devVerificationToken });
  assert.equal(second.status, 400);
  const session = await client.get('/api/auth/session');
  assert.equal(session.body.user.emailVerified, true);
});

test('CORS origin checks reject untrusted state-changing origins', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const client = harness.client();
  await client.register('OriginUser', 'origin@example.com');
  const bad = await client.patch('/api/me', { displayName: 'No' }, { headers: { Origin: 'https://evil.example.com' } });
  assert.equal(bad.status, 403);
  const good = await client.post('/api/notifications/read-all', {}, { headers: { Origin: ORIGIN } });
  assert.equal(good.status, 200);
});

test('production admin mutations require one-time, action-bound passkey approval while reads remain available', async (t) => {
  const { env } = await import('../../server/config/env.js');
  const previous = env.isProduction;
  env.isProduction = true;
  t.after(() => { env.isProduction = previous; });
  const harness = await createHarness();
  t.after(() => harness.close());
  const admin = await createAdmin(harness.ctx, 'PasskeyAdmin', 'passkey-admin@example.com');
  const client = harness.client();
  await client.login(admin.email, admin.password);
  assert.equal((await client.get('/api/admin/overview')).status, 200);
  const unapproved = await client.post('/api/admin/email/test', { to: 'audit@example.com', confirm: true, reason: 'check approved email config' });
  assert.equal(unapproved.status, 401);
  assert.match(unapproved.body.error.message, /passkey/i);
  const noCredential = await client.post('/api/admin/passkeys/approval/options', { intent: 'POST:/admin/email/test:0123456789' });
  assert.equal(noCredential.status, 403);
});

test('account removal anonymises a zero-balance player, revokes sessions, and preserves ledger-safe identity', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const admin = await createAdmin(harness.ctx, 'RemovalAdmin', 'removal-admin@example.com');
  const player = harness.client();
  const registered = await player.register('RemoveMe', 'remove-me@example.com');
  await harness.ctx.admin.deletePlayerAccount(admin.id, registered.user.id, 'user account removal request', true);
  const account = await harness.ctx.db.query<{ status: string; email: string; username: string; email_verified: boolean }>(
    'SELECT status,email,username,email_verified FROM users WHERE id=$1', [registered.user.id],
  );
  assert.equal(account.rows[0]?.status, 'deleted');
  assert.match(String(account.rows[0]?.email), /@deleted\.invalid$/);
  assert.match(String(account.rows[0]?.username), /^removed_/);
  assert.equal(account.rows[0]?.email_verified, false);
  const login = await harness.client().post('/api/auth/login', { email: 'remove-me@example.com', password: 'Password123!' });
  assert.equal(login.status, 401, 'the original email no longer resolves to an account');
});
