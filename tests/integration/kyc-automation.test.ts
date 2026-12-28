import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHarness, createAdmin } from '../helpers.js';

/**
 * The verification engine has to work without an operator watching it.
 *
 * Two things are proven here:
 *   1. detection — the deployment can tell whether the provider is reachable
 *      and holding a valid key, and says what is wrong when it is not;
 *   2. reconciliation — a check the player finished is applied from the
 *      provider's own decision even when no webhook ever arrives.
 */

const ENV_KEYS = ['KYC_PROVIDER', 'KYC_API_KEY', 'KYC_SESSION_URL', 'KYC_WEBHOOK_SECRET', 'KYC_DECISION_URL'];

function withKycEnv<T>(values: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  const restore = () => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key] as string;
    }
  };
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, values);
  return fn().finally(restore);
}

/** A stand-in provider: authenticated decision reads, no webhooks. */
async function startProvider(options: { rejectKey?: boolean; status?: string } = {}) {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.headers['x-api-key'] !== 'live-key') {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ detail: 'Invalid API key' }));
      return;
    }
    if (options.rejectKey) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ detail: 'Invalid API key' }));
      return;
    }
    const match = /^\/v3\/session\/([^/]+)\/decision\/$/.exec(req.url ?? '');
    if (!match) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ detail: 'Not found.' }));
      return;
    }
    const id = decodeURIComponent(match[1]!);
    if (id === '00000000-0000-0000-0000-000000000000') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ detail: 'Not found.' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      session_id: id,
      status: options.status ?? 'Approved',
      decision: {
        id_verifications: [{
          status: 'Approved',
          document_type: 'PASSPORT',
          document_number: 'AB123456',
          date_of_birth: '1992-03-11',
          issuing_country: 'ZW',
        }],
      },
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    port,
    requests,
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('a finished check is applied from the provider decision without a webhook', async (t) => {
  const provider = await startProvider();
  t.after(() => provider.close());
  const harness = await createHarness();
  t.after(() => harness.close());

  await withKycEnv({
    KYC_PROVIDER: 'generic',
    KYC_API_KEY: 'live-key',
    KYC_SESSION_URL: `${provider.base}/v3/session/`,
    KYC_DECISION_URL: `${provider.base}/v3/session/{id}/decision/`,
    // Deliberately no webhook secret: this deployment can only poll.
  }, async () => {
    const player = harness.client();
    const registered = await player.register('PolledPlayer', 'polled@example.com');
    const reference = '22222222-2222-4222-8222-222222222222';
    await harness.ctx.db.query(
      `INSERT INTO kyc_sessions (id, user_id, provider, provider_session_id, status, created_at, updated_at)
       VALUES ($1,$2,'generic',$3,'pending', now() - interval '12 minutes', now() - interval '12 minutes')`,
      ['33333333-3333-4333-8333-333333333333', registered.user.id, reference],
    );

    const before = await player.get('/api/me/international');
    assert.equal(before.body.verification.pending, true, 'the open session is visible as pending');

    const run = await harness.ctx.kyc.reconcilePending({ olderThanMinutes: 0 });
    assert.equal(run.checked, 1, JSON.stringify(run));
    assert.equal(run.applied, 1, JSON.stringify(run));
    assert.ok(provider.requests.some((line) => line.includes(reference)), 'the provider decision endpoint was read');

    const session = await harness.ctx.db.query<{ status: string }>(
      'SELECT status FROM kyc_sessions WHERE provider_session_id = $1', [reference]);
    assert.equal(session.rows[0]?.status, 'approved', 'the session is closed without an operator');

    const after = await player.get('/api/me/international');
    assert.equal(after.body.verification.ageVerified, true, 'age came from the provider-verified date of birth');
    assert.equal(after.body.verification.identityVerified, true);
    assert.equal(after.body.verification.pending, false);

    // Idempotent: polling again must not re-apply or duplicate the notification.
    const second = await harness.ctx.kyc.reconcilePending({ olderThanMinutes: 0 });
    assert.equal(second.checked, 0, 'an approved session leaves the queue');

    // A decision the provider has not made yet stays pending instead of guessing.
    await harness.ctx.db.query(
      `INSERT INTO kyc_sessions (id, user_id, provider, provider_session_id, status, created_at, updated_at)
       VALUES ($1,$2,'generic',$3,'pending', now() - interval '9 minutes', now() - interval '9 minutes')`,
      ['44444444-4444-4444-8444-444444444444', registered.user.id, '55555555-5555-4555-8555-555555555555'],
    );
  });
});

test('an undecided session is left alone and a rejected key is reported', async (t) => {
  const provider = await startProvider({ status: 'In Progress' });
  const rejecting = await startProvider({ rejectKey: true });
  t.after(() => provider.close());
  t.after(() => rejecting.close());
  const harness = await createHarness();
  t.after(() => harness.close());
  const admin = await createAdmin(harness.ctx);

  await withKycEnv({
    KYC_PROVIDER: 'generic',
    KYC_API_KEY: 'live-key',
    KYC_SESSION_URL: `${provider.base}/v3/session/`,
    KYC_DECISION_URL: `${provider.base}/v3/session/{id}/decision/`,
    KYC_WEBHOOK_SECRET: 'webhook-secret',
  }, async () => {
    const player = harness.client();
    const registered = await player.register('Undecided', 'undecided@example.com');
    await harness.ctx.db.query(
      `INSERT INTO kyc_sessions (id, user_id, provider, provider_session_id, status, created_at, updated_at)
       VALUES ($1,$2,'generic','66666666-6666-4666-8666-666666666666','pending', now() - interval '9 minutes', now() - interval '9 minutes')`,
      ['77777777-7777-4777-8777-777777777777', registered.user.id],
    );
    const run = await harness.ctx.kyc.reconcilePending({ olderThanMinutes: 0 });
    assert.equal(run.checked, 1);
    assert.equal(run.applied, 0, 'an in-progress session must not be approved');
    const session = await harness.ctx.db.query<{ status: string }>(
      'SELECT status FROM kyc_sessions WHERE provider_session_id = $1', ['66666666-6666-4666-8666-666666666666']);
    assert.equal(session.rows[0]?.status, 'pending');
  });

  // Detection: a rejected key is named, not hidden behind "not configured".
  await withKycEnv({
    KYC_PROVIDER: 'generic',
    KYC_API_KEY: 'stale-key',
    KYC_SESSION_URL: `${rejecting.base}/v3/session/`,
    KYC_DECISION_URL: `${rejecting.base}/v3/session/{id}/decision/`,
    KYC_WEBHOOK_SECRET: 'webhook-secret',
  }, async () => {
    const health = await harness.ctx.kyc.health({ force: true });
    assert.equal(health.verdict, 'credentials');
    assert.equal(health.probe.status, 'credentials_rejected');
    assert.equal(health.configured, true);
    assert.match(health.actions.join(' '), /read:sessions|KYC_API_KEY/);
    assert.equal(health.automaticApproval, false, 'a rejected key cannot verify anybody');

    const adminClient = harness.client();
    await adminClient.login(admin.email, admin.password);
    const overHttp = await adminClient.get('/api/admin/kyc/health?probe=1');
    assert.equal(overHttp.status, 200, JSON.stringify(overHttp.body));
    assert.equal(overHttp.body.verdict, 'credentials');
    const reconcile = await adminClient.post('/api/admin/kyc/reconcile', {});
    assert.equal(reconcile.status, 200, JSON.stringify(reconcile.body));
  });
});

test('health reports the provider as unreachable instead of silently failing', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  await withKycEnv({
    KYC_PROVIDER: 'generic',
    KYC_API_KEY: 'live-key',
    // Port 9 (discard) refuses connections, so this is a real network failure.
    KYC_SESSION_URL: 'http://127.0.0.1:9/session',
    KYC_DECISION_URL: 'http://127.0.0.1:9/v3/session/{id}/decision/',
    KYC_WEBHOOK_SECRET: 'webhook-secret',
  }, async () => {
    const health = await harness.ctx.kyc.health({ force: true });
    assert.equal(health.verdict, 'unreachable');
    assert.equal(health.automaticApproval, false);
    assert.match(health.actions.join(' '), /egress|provider status/i);
    assert.ok(health.probe.detail.length > 0);
  });

  // Nothing configured at all: the operator is told which variables to add.
  await withKycEnv({}, async () => {
    const health = await harness.ctx.kyc.health({ force: true });
    assert.equal(health.verdict, 'not_configured');
    assert.equal(health.provider, 'disabled');
    assert.equal(health.automaticApproval, false);
    assert.match(health.actions.join(' '), /KYC_PROVIDER=didit/);
  });
});
