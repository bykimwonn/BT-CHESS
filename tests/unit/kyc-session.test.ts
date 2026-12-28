import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KycService } from '../../server/kyc/service.js';
import type { Database } from '../../server/db/client.js';
import type { AppLogger } from '../../server/services/logger.js';

/** Silent logger: the unit tests assert behaviour, not log output. */
const logger = {
  info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, fatal: () => {}, trace: () => {},
  child: () => logger,
} as unknown as AppLogger;

interface Recorded { sql: string; params: unknown[] }

function stubDb(rowsByQuery: { user?: Record<string, unknown> } = {}): { db: Database; statements: Recorded[] } {
  const statements: Recorded[] = [];
  const db = {
    query: async (sql: string, params: unknown[] = []) => {
      statements.push({ sql, params });
      if (/SELECT email, username, status FROM users/.test(sql)) {
        return { rows: rowsByQuery.user ? [rowsByQuery.user] : [] };
      }
      if (/SELECT id FROM kyc_sessions/.test(sql)) return { rows: [] };
      return { rows: [] };
    },
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
  } as unknown as Database;
  return { db, statements };
}

const eligibility = {} as never;
const settings = {
  KYC_PROVIDER: 'didit',
  KYC_API_KEY: 'didit-key',
  KYC_WORKFLOW_ID: 'wf_123',
  KYC_WEBHOOK_SECRET: 'webhook-secret',
};

function withEnv<T>(values: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  const restore = () => {
    for (const key of Object.keys(values)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };
  Object.assign(process.env, values);
  return fn().finally(restore);
}

test('a provider session posts the documented request and returns the hosted URL', async () => {
  await withEnv(settings, async () => {
    const { db, statements } = stubDb({ user: { email: 'p@example.com', username: 'Player', status: 'active' } });
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const service = new KycService(db, eligibility, logger, {
      fetchImpl: async (url, init) => {
        calls.push({ url, init: init ?? {} });
        return new Response(JSON.stringify({ session_id: 'didit-session-1', url: 'https://verify.didit.me/s/abc' }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      },
    });

    const result = await service.startSession('user-1');
    assert.equal(result.url, 'https://verify.didit.me/s/abc');
    assert.equal(result.reference, 'didit-session-1');
    assert.equal(result.provider, 'didit');

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, 'https://verification.didit.me/v3/session/');
    const headers = calls[0]!.init.headers as Record<string, string>;
    assert.equal(headers['x-api-key'], 'didit-key');
    const body = JSON.parse(String(calls[0]!.init.body));
    assert.equal(body.workflow_id, 'wf_123');
    assert.equal(body.vendor_data, 'user-1');
    // No fragment: a `#` in a callback is stripped by browsers and refused by
    // strict provider validators. The tab travels as a query parameter instead.
    assert.match(String(body.callback), /\/settings\?kyc=return&tab=verification$/);
    assert.doesNotMatch(String(body.callback), /#/);

    // The local row is created before the provider call, then linked.
    const insert = statements.find((entry) => /INSERT INTO kyc_sessions/.test(entry.sql));
    const update = statements.find((entry) => /UPDATE kyc_sessions SET provider_session_id/.test(entry.sql));
    assert.ok(insert, 'session row created first');
    assert.ok(update, 'provider reference stored afterwards');
    assert.equal(update!.params[1], 'didit-session-1');
  });
});

test('a provider failure is a clear 503 and marks the session failed', async () => {
  await withEnv(settings, async () => {
    const { db, statements } = stubDb({ user: { email: 'p@example.com', username: 'Player', status: 'active' } });
    const service = new KycService(db, eligibility, logger, {
      fetchImpl: async () => new Response('vendor exploded', { status: 500 }),
    });
    await assert.rejects(service.startSession('user-1'), (error: any) => {
      assert.equal(error.status, 503);
      assert.match(String(error.message), /provider rejected/i);
      return true;
    });
    assert.ok(statements.some((entry) => /failure_reason/.test(entry.sql) && /provider_http_500/.test(JSON.stringify(entry.params))));
  });
});

test('a 400 stores the vendor\'s explanation, not just the status code', async () => {
  // This is the failure that actually happened in production: Didit answered
  // 400, the database kept only `provider_http_400`, and the useful sentence —
  // which field was wrong — existed only in the runtime log.
  await withEnv(settings, async () => {
    const { db, statements } = stubDb({ user: { email: 'p@example.com', username: 'Player', status: 'active' } });
    const service = new KycService(db, eligibility, logger, {
      fetchImpl: async () => new Response(
        JSON.stringify({ workflow_id: ['Invalid pk "nope" - object does not exist.'] }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      ),
    });
    await assert.rejects(service.startSession('user-1'), (error: any) => {
      assert.equal(error.status, 503);
      assert.match(String(error.message), /provider rejected/i);
      return true;
    });
    const recorded = statements.find((entry) => /failure_reason/.test(entry.sql));
    assert.ok(recorded, 'the failed session is recorded');
    const reason = String((recorded!.params as unknown[])[1]);
    assert.match(reason, /^provider_http_400: /);
    assert.match(reason, /workflow_id/);
    assert.match(reason, /Invalid pk/);
    // Never the raw JSON envelope.
    assert.doesNotMatch(reason, /[{}]/);
  });
});

test('a provider that returns no usable URL never produces a fake session', async () => {
  await withEnv(settings, async () => {
    const { db, statements } = stubDb({ user: { email: 'p@example.com', username: 'Player', status: 'active' } });
    const service = new KycService(db, eligibility, logger, {
      fetchImpl: async () => new Response(JSON.stringify({ session_id: 'x' }), { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    await assert.rejects(service.startSession('user-1'), (error: any) => {
      assert.equal(error.status, 503);
      assert.match(String(error.message), /unusable session/i);
      return true;
    });
    assert.ok(statements.some((entry) => /provider_returned_no_url/.test(JSON.stringify(entry.params))));
  });
});

test('starting a session without a configured provider refuses instead of self-declaring', async () => {
  await withEnv({ KYC_PROVIDER: '', KYC_API_KEY: '', DIDIT_API_KEY: '', KYC_WORKFLOW_ID: '', KYC_WEBHOOK_SECRET: '' }, async () => {
    const { db } = stubDb({ user: { email: 'p@example.com', username: 'Player', status: 'active' } });
    const service = new KycService(db, eligibility, logger, {
      fetchImpl: async () => { throw new Error('must not be called'); },
    });
    await assert.rejects(service.startSession('user-1'), (error: any) => {
      assert.equal(error.status, 503);
      assert.match(String(error.message), /not connected/i);
      return true;
    });
  });
});
