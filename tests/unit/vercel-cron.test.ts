import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import handler from '../../api/[...path].js';

function request(method: string, authorization?: string): IncomingMessage {
  return {
    method,
    url: '/api/cron/maintenance',
    headers: authorization ? { authorization } : {},
  } as IncomingMessage;
}

function response(): ServerResponse & { body: string } {
  const out = {
    statusCode: 200,
    headersSent: false,
    body: '',
    setHeader() { return this; },
    end(body?: string) { this.body = body ?? ''; this.headersSent = true; return this; },
  };
  return out as unknown as ServerResponse & { body: string };
}

test('maintenance endpoint fails closed and requires a bearer secret', async () => {
  const previous = process.env.CRON_SECRET;
  try {
    delete process.env.CRON_SECRET;
    const unconfigured = response();
    await handler(request('GET'), unconfigured);
    assert.equal(unconfigured.statusCode, 503);

    process.env.CRON_SECRET = 'test-only-cron-secret-that-is-long-enough';
    const wrong = response();
    await handler(request('GET', 'Bearer wrong-secret'), wrong);
    assert.equal(wrong.statusCode, 401);

    const wrongMethod = response();
    await handler(request('POST', `Bearer ${process.env.CRON_SECRET}`), wrongMethod);
    assert.equal(wrongMethod.statusCode, 405);
  } finally {
    if (previous === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previous;
  }
});
