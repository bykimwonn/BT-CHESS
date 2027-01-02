import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  describeDatabaseTarget,
  explainDatabaseError,
  fatalDatabaseUrlProblems,
  formatDatabaseTarget,
  isPersistentDatabaseFailure,
} from '../../server/db/diagnostics.js';
import { poolOptions } from '../../server/db/client.js';

/**
 * Startup failures must explain themselves. A Render deploy once answered only
 * `password authentication failed for user "postgres"`; the cause was a password
 * that needed percent-encoding, which these hints now say out loud.
 */

test('28P01 explains the URL, encoding and Supabase pooler username', () => {
  const hints = explainDatabaseError({
    code: '28P01',
    message: 'password authentication failed for user "postgres"',
  });
  const text = hints.join(' ');
  assert.match(text, /percent-encoded/i);
  assert.match(text, /postgres\.<project-ref>/);
  assert.match(text, /pooler/i);
  assert.ok(hints.length >= 3);
});

test('unreachable IPv6 direct host points at the IPv4 pooler', () => {
  const text = explainDatabaseError({ code: 'ENETUNREACH', message: 'connect ENETUNREACH' }).join(' ');
  assert.match(text, /IPv6-only/i);
  assert.match(text, /pooler/i);
});

test('host, port, database and role mistakes each get their own advice', () => {
  assert.match(explainDatabaseError({ code: 'ENOTFOUND' }).join(' '), /does not resolve/i);
  assert.match(explainDatabaseError({ code: 'ECONNREFUSED' }).join(' '), /5432/);
  assert.match(explainDatabaseError({ code: '3D000' }).join(' '), /database name/i);
  assert.match(explainDatabaseError({ code: '28000' }).join(' '), /role/i);
  assert.match(explainDatabaseError({ code: '53300' }).join(' '), /DB_POOL_SIZE/);
});

test('message-only failures (no code) still produce a hint', () => {
  assert.match(
    explainDatabaseError(new Error('password authentication failed for user "postgres"')).join(' '),
    /rejected the password/i,
  );
  assert.match(explainDatabaseError(new Error('no pg_hba.conf entry for host')).join(' '), /sslmode=require/);
  assert.match(explainDatabaseError(new Error('self-signed certificate in certificate chain')).join(' '), /sslmode=require/);
  assert.deepEqual(explainDatabaseError(new Error('something else entirely')), []);
});

test('hints never echo a connection string or a password', () => {
  const url = 'postgresql://postgres:sup3r-s3cret@db.example.supabase.co:5432/postgres';
  const hints = explainDatabaseError({
    code: '28P01',
    message: `password authentication failed for user "postgres" (${url})`,
  });
  const text = hints.join(' ');
  assert.ok(!text.includes('sup3r-s3cret'), 'a hint must never repeat the credential');
  assert.ok(!text.includes('postgresql://'), 'a hint must never repeat the URL');
});

test('describeDatabaseTarget summarises the target without the credential', () => {
  const url = 'postgresql://postgres:sup3r-s3cret@db.xvuredrlstxzlsxfvota.supabase.co:5432/postgres?sslmode=require';
  const target = describeDatabaseTarget(url);
  assert.equal(target.host, 'db.xvuredrlstxzlsxfvota.supabase.co:5432');
  assert.equal(target.user, 'postgres');
  assert.equal(target.database, 'postgres');
  assert.equal(target.ssl, true);
  assert.deepEqual(target.warnings, [], 'a correct direct Supabase URL needs no warnings');
  const line = formatDatabaseTarget(target);
  assert.equal(
    line,
    'host=db.xvuredrlstxzlsxfvota.supabase.co:5432 db=postgres user=postgres ssl=on',
  );
  assert.ok(!line.includes('sup3r-s3cret'));
});

test('a pooler host with a bare user is called out before the first query', () => {
  const target = describeDatabaseTarget(
    'postgresql://postgres:pw@aws-0-eu-central-1.pooler.supabase.com:6543/postgres?sslmode=require',
  );
  const warnings = target.warnings.join(' ');
  assert.match(warnings, /bare user "postgres"/);
  assert.match(warnings, /postgres\.<project-ref>/);
  assert.match(warnings, /transaction mode/);
});

test('a Supabase host without sslmode=require is a warning, not silence', () => {
  const target = describeDatabaseTarget('postgresql://postgres:pw@db.ref.supabase.co:5432/postgres');
  assert.equal(target.ssl, false);
  assert.match(target.warnings.join(' '), /without sslmode=require/);
});

test('an unparseable value returns advice instead of throwing', () => {
  const target = describeDatabaseTarget('postgres://postgres:pw@[bad/json/postgres');
  assert.equal(target.host, 'unparseable');
  assert.match(target.warnings.join(' '), /not a parseable/i);
  assert.equal(describeDatabaseTarget('postgres://u:p@h:5432/db?sslmode=disable').ssl, false);
});

test('only failures a restart cannot fix are treated as persistent', () => {
  assert.equal(isPersistentDatabaseFailure({ code: '28P01', message: 'password authentication failed' }), true);
  assert.equal(isPersistentDatabaseFailure({ code: '28000' }), true);
  assert.equal(isPersistentDatabaseFailure({ code: '3D000' }), true);
  assert.equal(isPersistentDatabaseFailure(new Error('password authentication failed for user "postgres"')), true);
  assert.equal(isPersistentDatabaseFailure({ code: 'ECONNREFUSED' }), false, 'a refused port may be transient');
  assert.equal(isPersistentDatabaseFailure({ code: 'ENOTFOUND' }), false, 'DNS may still come up');
  assert.equal(isPersistentDatabaseFailure({ code: '53300' }), false, 'pool exhaustion can clear on restart');
});

test('a connection string that swallowed pasted text is named as such', () => {
  // Exactly what one Render deploy held: a note appended to the URI, so the
  // database name became "postgres.  Is that correct structure".
  const target = describeDatabaseTarget(
    'postgresql://postgres.xvuredrlstxzlsxfvota:secret@aws-0-eu-central-1.pooler.supabase.com:6543/postgres.%20%20Is%20that%20correct%20structure',
  );
  const warnings = target.warnings.join(' ');
  assert.match(warnings, /contains spaces/);
  assert.match(warnings, /pasted prose/);
  assert.match(warnings, /ssl=require|sslmode=require/);
  assert.match(warnings, /port 5432/, 'transaction-mode pooler port is called out');
  assert.equal(target.ssl, false);

  const clean = describeDatabaseTarget(
    'postgresql://postgres.xvuredrlstxzlsxfvota:secret@aws-0-eu-central-1.pooler.supabase.com:5432/postgres?sslmode=require',
  );
  assert.equal(clean.database, 'postgres');
  assert.equal(clean.ssl, true);
  assert.ok(!clean.warnings.join(' ').includes('pasted prose'));
  assert.ok(!clean.warnings.join(' ').includes('port 5432'), 'session mode is the recommended port, not a warning');
});

test('a DATABASE_URL that swallowed pasted prose is fatal, not merely a warning', () => {
  // Verbatim shape of a Render deploy that hung for fifteen minutes: the value
  // ended with prose, so the database name became 'postgres.  Is that correct...'.
  const url = 'postgresql://postgres.xvuredrlstxzlsxfvota:pw@aws-0-eu-central-1.pooler.supabase.com:6543/postgres.%20%20Is%20that%20correct%20structure';
  const problems = fatalDatabaseUrlProblems(url).join(' ');
  assert.match(problems, /contains spaces/i);
  assert.match(problems, /pasted prose/i);
  assert.match(problems, /Session pooler/i);
});

test('an empty, unparseable or non-postgres DATABASE_URL is fatal', () => {
  assert.match(fatalDatabaseUrlProblems('').join(' '), /empty/i);
  assert.match(fatalDatabaseUrlProblems('not a url at all').join(' '), /not a parseable/i);
  assert.match(fatalDatabaseUrlProblems('mysql://user:pass@host:3306/db').join(' '), /scheme/i);
});

test('a missing database name is fatal', () => {
  assert.match(
    fatalDatabaseUrlProblems('postgresql://postgres:pw@db.example.supabase.co:5432').join(' '),
    /no database name/i,
  );
});

test('a correct connection string produces no fatal problems', () => {
  assert.deepEqual(
    fatalDatabaseUrlProblems('postgresql://postgres.ref:pw@aws-0-eu-central-1.pooler.supabase.com:5432/postgres?sslmode=require'),
    [],
  );
});

test('pool timeouts are bounded so a dead database cannot hang a deploy', () => {
  const options = poolOptions('postgresql://postgres:pw@db.example.supabase.co:5432/postgres?sslmode=require');
  // 5s + one transient retry in PgDatabase.query: the old 10s default is
  // exactly how a cold /api/health burned 10.88s before 500ing.
  assert.equal(options.connectionTimeoutMillis, 5_000, 'node-postgres defaults to waiting forever');
  assert.equal(options.query_timeout, 30_000);
  // `statement_timeout` is a server startup parameter; a pooler may reject it and
  // fail the connection, which is a worse outage than the hang it prevents.
  assert.equal((options as Record<string, unknown>).statement_timeout, undefined);
  assert.equal(options.application_name, 'rookstone-arena');
  assert.deepEqual(options.ssl, { rejectUnauthorized: true });
});

test('TLS follows the URL exactly, and a missing sslmode is warned about rather than guessed', () => {
  // Forcing TLS on a remote host without sslmode broke the Vercel deployment:
  // the connection failed before any query was sent. The URL decides.
  const remoteNoMode = poolOptions('postgresql://postgres:pw@aws-0-eu-central-1.pooler.supabase.com:5432/postgres');
  assert.equal(remoteNoMode.ssl, undefined);
  assert.match(
    describeDatabaseTarget('postgresql://postgres.pw@aws-0-eu-central-1.pooler.supabase.com:5432/postgres').warnings.join(' '),
    /without sslmode=require/,
    'the operator still gets told TLS is off',
  );

  const required = poolOptions('postgresql://postgres:pw@db.example.supabase.co:5432/postgres?sslmode=require');
  assert.deepEqual(required.ssl, { rejectUnauthorized: true });

  const disabled = poolOptions('postgresql://postgres:pw@db.example.supabase.co:5432/postgres?sslmode=disable');
  assert.equal(disabled.ssl, undefined);
});
