import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canPollProvider,
  decisionUrl,
  describeProbeResponse,
  isInFlightStatus,
  probeProvider,
  probeVerdict,
  providerActions,
  resetProbeCache,
  PROBE_SESSION_ID,
} from '../../server/kyc/health.js';
import type { KycSettings } from '../../server/kyc/config.js';

const baseSettings = (overrides: Partial<KycSettings> = {}): KycSettings => ({
  provider: 'didit',
  rawProvider: 'didit',
  apiKey: 'live-key',
  workflowId: 'wf_1',
  sessionUrl: 'https://verification.didit.me/v3/session/',
  webhookSecret: 'secret',
  authHeader: 'x-api-key',
  authScheme: '',
  ageThreshold: 18,
  trustIdForAge: true,
  webhookToleranceSeconds: 300,
  webhookPath: '/api/auth/kyc/webhook',
  missing: [],
  configured: true,
  ...overrides,
});

const json = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** The probe must never create a session: only a read against a fake id. */
test('the provider probe reads a decision endpoint with an impossible session id', async () => {
  resetProbeCache();
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const probe = await probeProvider(baseSettings(), {
    force: true,
    fetchImpl: async (url, init) => {
      calls.push({ url, init: init ?? {} });
      return json(404, { detail: 'Not found.' });
    },
  });
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.url, new RegExp(PROBE_SESSION_ID));
  assert.equal(calls[0]!.init.method, 'GET');
  assert.equal((calls[0]!.init.headers as Record<string, string>)['x-api-key'], 'live-key');
  assert.equal(probe.status, 'ok');
  assert.equal(probe.httpStatus, 404);
  assert.equal(probeVerdict(probe), 'ready');
  assert.ok(probe.latencyMs !== null && probe.latencyMs >= 0);
});

test('a rejected key is distinguished from an outage', async () => {
  resetProbeCache();
  const rejected = await probeProvider(baseSettings(), {
    force: true, fetchImpl: async () => json(403, { detail: 'Invalid API key' }),
  });
  assert.equal(rejected.status, 'credentials_rejected');
  assert.equal(probeVerdict(rejected), 'credentials');
  assert.match(providerActions(baseSettings(), rejected, { stalePending: 0 }).join(' '), /read:sessions/);

  resetProbeCache();
  const unhealthy = await probeProvider(baseSettings(), {
    force: true, fetchImpl: async () => json(503),
  });
  assert.equal(unhealthy.status, 'degraded');
  assert.equal(probeVerdict(unhealthy), 'degraded');

  resetProbeCache();
  const offline = await probeProvider(baseSettings(), {
    force: true, fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND verification.didit.me'); },
  });
  assert.equal(offline.status, 'unreachable');
  assert.equal(probeVerdict(offline), 'unreachable');
  assert.match(offline.detail, /ENOTFOUND/);
});

test('the probe is cached for a minute so a health page cannot hammer the vendor', async () => {
  resetProbeCache();
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return json(404); };
  await probeProvider(baseSettings(), { fetchImpl, force: true });
  await probeProvider(baseSettings(), { fetchImpl });
  await probeProvider(baseSettings(), { fetchImpl });
  assert.equal(calls, 1, 'subsequent reads reuse the cached probe');
  await probeProvider(baseSettings(), { fetchImpl, force: true });
  assert.equal(calls, 2, 'an explicit probe bypasses the cache');
});

test('an unconfigured provider is reported as such without a network call', async () => {
  resetProbeCache();
  let called = false;
  const settings = baseSettings({
    provider: 'disabled', configured: false, apiKey: '', sessionUrl: '', missing: [],
  });
  const probe = await probeProvider(settings, { force: true, fetchImpl: async () => { called = true; return json(200); } });
  assert.equal(called, false);
  assert.equal(probe.status, 'not_configured');
  assert.equal(probeVerdict(probe), 'not_configured');
  assert.equal(canPollProvider(settings), false);
  assert.match(providerActions(settings, probe, { stalePending: 4 }).join(' '), /4 session/);
});

test('polling needs a key and a decision endpoint, not a webhook secret', () => {
  assert.equal(canPollProvider(baseSettings({ webhookSecret: '' })), true);
  assert.equal(canPollProvider(baseSettings({ apiKey: '' })), false);
  assert.equal(canPollProvider(baseSettings({ sessionUrl: '' })), false);
  assert.equal(decisionUrl(baseSettings({ sessionUrl: 'https://verification.didit.me/v3/session/' }), 'abc'),
    'https://verification.didit.me/v3/session/abc/decision/');
  const previous = process.env.KYC_DECISION_URL;
  process.env.KYC_DECISION_URL = 'https://example.test/verify/{id}/decision/';
  try {
    assert.equal(decisionUrl(baseSettings(), 'a b'), 'https://example.test/verify/a%20b/decision/');
  } finally {
    if (previous === undefined) delete process.env.KYC_DECISION_URL;
    else process.env.KYC_DECISION_URL = previous;
  }
});

test('only terminal statuses end polling', () => {
  for (const status of ['Not Started', 'In Progress', 'in_progress', 'Awaiting User', 'Expired', 'Abandoned']) {
    assert.equal(isInFlightStatus(status), true, `${status} must stay in the queue`);
  }
  for (const status of ['Approved', 'Declined', 'In Review', 'Kyc Expired', undefined, 42]) {
    assert.equal(isInFlightStatus(status), false, `${String(status)} is a decision`);
  }
  assert.equal(describeProbeResponse(429).status, 'degraded');
  assert.equal(describeProbeResponse(404).status, 'ok');
  assert.equal(describeProbeResponse(403).status, 'credentials_rejected');
});

test('the vendor spelling of the webhook secret is accepted', async () => {
  const { kycSettings } = await import('../../server/kyc/config.js');
  const keys = ['KYC_PROVIDER', 'DIDIT_API_KEY', 'KYC_API_KEY', 'KYC_WORKFLOW_ID', 'DIDIT_WORKFLOW_ID', 'KYC_WEBHOOK_SECRET', 'DIDIT_WEBHOOK_SECRET', 'KYC_SESSION_URL'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    Object.assign(process.env, { KYC_PROVIDER: 'didit', DIDIT_API_KEY: 'sk_live_example', KYC_WORKFLOW_ID: 'wf-1' });
    // Sessions must start with the API key and workflow alone: a webhook secret
    // only decides whether approvals arrive by push or by the polling fallback.
    assert.equal(kycSettings().configured, true, 'sessions do not need the signing secret');
    assert.equal(kycSettings().webhookConfigured, false);
    assert.doesNotMatch(kycSettings().missing.join(','), /KYC_WEBHOOK_SECRET/);
    process.env.DIDIT_WEBHOOK_SECRET = 'whsec_example';
    const settings = kycSettings();
    assert.equal(settings.webhookSecret, 'whsec_example');
    assert.equal(settings.webhookConfigured, true, 'the vendor spelling is accepted');
    assert.equal(settings.configured, true);
    assert.equal(settings.provider, 'didit');
    assert.equal(settings.sessionUrl, 'https://verification.didit.me/v3/session/');
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key] as string;
    }
  }
});
