import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describeSchema, latestBundledMigration } from '../../server/db/migrate.js';
import type { Database } from '../../server/db/client.js';

/**
 * Production once ran code that expected migration 012 against a database stuck
 * at 009, because the serverless runtime never ran migrations and nothing
 * compared the two. These tests pin the three things that make that impossible
 * to repeat silently: the build knows its newest migration, the schema is
 * compared against it, and the function bundle actually ships the SQL.
 */

const root = path.resolve(import.meta.dirname, '../..');

test('the build knows its newest bundled migration', () => {
  const files = fs.readdirSync(path.join(root, 'server/db/migrations'))
    .filter((file) => /^\d+_[\w-]+\.sql$/.test(file))
    .sort();
  assert.ok(files.length > 0);
  assert.equal(latestBundledMigration(path.join(root, 'server/db/migrations')), files[files.length - 1]!.replace(/\.sql$/, ''));
  assert.match(String(latestBundledMigration(path.join(root, 'server/db/migrations'))), /^\d{3}_/);
});

test('a database behind the build is reported as behind, not as healthy', async () => {
  const stub = (version: string | null): Database => ({
    driver: 'postgres',
    query: async () => ({ rows: [{ version }], rowCount: 1 }),
    transaction: async () => { throw new Error('unused'); },
    close: async () => undefined,
  }) as unknown as Database;

  const expected = latestBundledMigration(path.join(root, 'server/db/migrations'));
  const behind = await describeSchema(stub('009_kyc_sessions'), path.join(root, 'server/db/migrations'));
  assert.equal(behind.state, 'behind');
  assert.equal(behind.current, '009_kyc_sessions');
  assert.equal(behind.expected, expected);

  const ready = await describeSchema(stub(String(expected)), path.join(root, 'server/db/migrations'));
  assert.equal(ready.state, 'ready');

  const empty = await describeSchema(stub(null), path.join(root, 'server/db/migrations'));
  assert.equal(empty.state, 'behind', 'a database with no schema at all is behind');
});

test('the Vercel function bundle ships the migration SQL it now runs', () => {
  const config = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8')) as {
    functions?: Record<string, { includeFiles?: string[] | string }>;
  };
  const func = config.functions?.['api/index.ts'];
  assert.ok(func, 'api/index.ts must stay a declared function');
  // Vercel validates this field as a single glob string; an array fails the
  // deploy with "includeFiles should be string" before anything is built.
  assert.equal(typeof func.includeFiles, 'string', 'includeFiles must be one glob string, not a list');
  assert.match(String(func.includeFiles), /server\/db\/migrations/, 'cold-start migrations read SQL files, so they must be bundled');
});

test('the serverless runtime runs migrations and reports the result on health', () => {
  const runtime = fs.readFileSync(path.join(root, 'server/services/vercel-runtime.ts'), 'utf8');
  assert.match(runtime, /runMigrations\(/, 'the runtime must apply migrations instead of trusting the schema');
  assert.match(runtime, /ctx\.schema\s*=/, 'the schema state must reach the context so /api/health can report it');

  const routes = fs.readFileSync(path.join(root, 'server/http/routes.ts'), 'utf8');
  assert.match(routes, /schema: ctx\.schema/, '/api/health must expose schema drift');
});
