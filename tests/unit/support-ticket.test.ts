import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SupportService, supportTicketSchema } from '../../server/support/service.js';
import type { Database } from '../../server/db/client.js';
import type { AppLogger } from '../../server/services/logger.js';

/**
 * Support is the last line of defence for "the app broke": the stored ticket has
 * to be complete enough on its own, and it must never be creatable with a
 * message so short that nobody can act on it.
 */

const logger = {
  info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, fatal: () => {}, trace: () => {},
  child: () => logger,
} as unknown as AppLogger;

interface Recorded { sql: string; params: unknown[] }

function stubDb(): { db: Database; statements: Recorded[] } {
  const statements: Recorded[] = [];
  const db = {
    query: async (sql: string, params: unknown[] = []) => {
      statements.push({ sql, params });
      if (/SELECT created_at FROM support_tickets/.test(sql)) {
        return { rows: [{ created_at: '2026-01-02T03:04:05.000Z' }] };
      }
      return { rows: [] };
    },
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
  } as unknown as Database;
  return { db, statements };
}

const valid = {
  category: 'game',
  email: 'player@example.com',
  message: 'My clock kept running after the tab was backgrounded and I lost on time.',
  page: '/game/1234',
  diagnostics: { viewport: '390×844', latencyMs: 180, route: '/game/1234' },
};

test('a support ticket gets a quotable reference and is stored with diagnostics', async () => {
  const { db, statements } = stubDb();
  const service = new SupportService(db, logger);
  const result = await service.create('user-1', valid);

  assert.match(result.reference, /^RS-[A-HJ-NP-Z2-9]{6}$/, 'reference is short and unambiguous');
  assert.equal(result.createdAt, '2026-01-02T03:04:05.000Z');

  const insert = statements.find((entry) => /INSERT INTO support_tickets/.test(entry.sql));
  assert.ok(insert, 'ticket is persisted');
  const [, reference, userId, , category, message, page, diagnostics] = insert!.params;
  assert.equal(reference, result.reference);
  assert.equal(userId, 'user-1');
  assert.equal(category, 'game');
  assert.match(String(message), /clock kept running/);
  assert.equal(page, '/game/1234');
  assert.equal(JSON.parse(String(diagnostics)).latencyMs, 180);

  const audit = statements.find((entry) => /INSERT INTO audit_events/.test(entry.sql));
  assert.ok(audit, 'creation is audited');
  // audit_events columns: actor_type, actor_id, event, entity, entity_id, payload.
  assert.equal(audit!.params[2], 'support.ticket_created');
  assert.equal(audit!.params[1], 'user-1');
});

test('an anonymous ticket is still recorded, without notifying anybody', async () => {
  const { db, statements } = stubDb();
  const service = new SupportService(db, logger);
  await service.create(null, valid);
  const insert = statements.find((entry) => /INSERT INTO support_tickets/.test(entry.sql));
  assert.equal(insert!.params[2], null);
  assert.equal(statements.some((entry) => /INSERT INTO notifications/.test(entry.sql)), false);
});

test('a ticket must carry a real email, a known category and at least 20 characters', () => {
  assert.throws(() => supportTicketSchema.parse({ ...valid, email: 'not-an-email' }));
  assert.throws(() => supportTicketSchema.parse({ ...valid, category: 'refund-me' }));
  assert.throws(() => supportTicketSchema.parse({ ...valid, message: 'broken' }));
  assert.doesNotThrow(() => supportTicketSchema.parse({ ...valid, diagnostics: {} }));
});

test('oversized diagnostics are rejected rather than stored', () => {
  assert.throws(() => supportTicketSchema.parse({
    ...valid,
    diagnostics: { userAgent: 'x'.repeat(500) },
  }));
});
