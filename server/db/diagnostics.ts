/**
 * Turn a Postgres connection failure into something a person can act on.
 *
 * Two days of a deploy loop were spent on `password authentication failed for
 * user "postgres"` while the fix was a percent-encoded character in the URL.
 * These hints print next to the error in the startup log, never include the
 * URL, the password or any secret, and name the exact host/provider mistake a
 * code implies.
 */

interface PostgresErrorLike {
  code?: unknown;
  message?: unknown;
}

function codeOf(error: unknown): string {
  const code = (error as PostgresErrorLike | null)?.code;
  return typeof code === 'string' ? code : '';
}

function messageOf(error: unknown): string {
  const message = (error as PostgresErrorLike | null)?.message;
  return typeof message === 'string' ? message : '';
}

const ENCODE_HINT =
  'If the password contains #, ?, %, / or : it must be percent-encoded in the URL (# → %23, ? → %3F, % → %25, / → %2F, : → %3A) or copy the connection string from the provider instead of retyping it.';

export function explainDatabaseError(error: unknown): string[] {
  const code = codeOf(error);
  const message = messageOf(error).toLowerCase();

  switch (code) {
    // ------------------------------------------------------- authentication
    case '28P01':
      return [
        'The database accepted the username and rejected the password, so DATABASE_URL is malformed or stale rather than unreachable.',
        ENCODE_HINT,
        'Supabase: the pooler host (port 6543, *.pooler.supabase.com) needs the username postgres.<project-ref>; the direct host (db.<ref>.supabase.co) uses postgres. Copy the value from Connect → Connection pooling → Transaction.',
        'Rotating the database password invalidates every deployment still holding the old one — update each host, not just this one.',
      ];
    case '28000':
      return [
        'The database rejected the role itself, so the username in DATABASE_URL is wrong.',
        'Supabase pooler needs postgres.<project-ref> as the user; a bare postgres only works on the direct db.<ref>.supabase.co host.',
      ];
    // --------------------------------------------------------- unreachable
    case 'ENOTFOUND':
      return [
        'The database hostname does not resolve. Check for a typo, a project that was renamed, or a paused database.',
      ];
    case 'ENETUNREACH':
    case 'EHOSTUNREACH':
    case 'EAI_AGAIN':
      return [
        'The database host is unreachable from this network. Supabase direct hosts (db.<ref>.supabase.co) are IPv6-only; on hosts without outbound IPv6 use the pooler host (*.pooler.supabase.com, IPv4) with username postgres.<project-ref>.',
      ];
    case 'ECONNREFUSED':
      return [
        'Nothing is listening on that host/port. Postgres is normally 5432; Supabase transaction pooler is 6543. Check the port in DATABASE_URL.',
      ];
    case 'ETIMEDOUT':
    case 'ETIMEDOUT2':
      return [
        'The connection timed out. The database may be paused, the provider firewall may block this host, or outbound traffic on the port is filtered.',
      ];
    // ------------------------------------------------------------ database
    case '3D000':
      return ['The database name in DATABASE_URL does not exist. Supabase uses postgres as both the user and the default database.'];
    case '42P01':
      return ['A table is missing, so migrations have not run against this database. Confirm DATABASE_URL points at the deployment database, then restart so migrations apply.'];
    case '53300':
      return [
        'The server is out of connection slots. Lower DB_POOL_SIZE for this host (2 is plenty behind a pooler) and use the Supabase pooler rather than the direct host.',
      ];
    default:
      break;
  }

  if (message.includes('self-signed certificate') || message.includes('self signed certificate')) {
    return ['The database presented an untrusted certificate. Append ?sslmode=require to DATABASE_URL and ship the provider CA if it is a private deployment.'];
  }
  if (message.includes('no pg_hba.conf entry')) {
    return ['The server refused this host by policy. Add ?sslmode=require, and confirm the provider allows connections from this host (Supabase: Network Restrictions).'];
  }
  if (message.includes('password authentication failed')) {
    return [
      'The database rejected the password in DATABASE_URL.',
      ENCODE_HINT,
      'Copy the connection string straight from the provider rather than retyping it.',
    ];
  }
  if (message.includes('timeout')) {
    return ['The database did not answer in time. Check that it is running, not paused, and reachable from this host.'];
  }
  return [];
}

export interface DatabaseTarget {
  /** `host:port`, safe to log. */
  host: string;
  /** Role name only — never the password. */
  user: string;
  ssl: boolean;
  database: string;
  /** Non-fatal problems worth printing before the first query runs. */
  warnings: string[];
}

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isSupabaseHost(hostname: string): boolean {
  return hostname.endsWith('.supabase.co') || hostname.endsWith('.supabase.com') || hostname.endsWith('.pooler.supabase.com');
}

/**
 * Describe a connection string without leaking it, and flag the two mistakes
 * that produce the most confusing Supabase auth errors:
 *   - the pooler host with a bare `postgres` user (needs `postgres.<ref>`),
 *   - a Supabase host without `sslmode=require` (TLS stays off, auth is refused).
 */
export function describeDatabaseTarget(url: string): DatabaseTarget {
  const warnings: string[] = [];
  let hostname = '';
  let port = '5432';
  let user = '';
  let database = '';
  let ssl = /sslmode=require/.test(url);

  try {
    const parsed = new URL(url);
    hostname = parsed.hostname;
    port = parsed.port || '5432';
    user = decodeURIComponent(parsed.username);
    database = parsed.pathname.replace(/^\//, '') || 'unknown';
    const mode = parsed.searchParams.get('sslmode');
    ssl = mode === 'require' || mode === 'verify-full' || mode === 'verify-ca';
    if (mode && mode !== 'require' && mode !== 'verify-full' && mode !== 'verify-ca') {
      warnings.push(`DATABASE_URL asks for sslmode=${mode}; production Postgres should use sslmode=require.`);
    }
  } catch {
    warnings.push('DATABASE_URL is not a parseable postgres:// URL. Copy it from the provider instead of retyping it.');
    return { host: 'unparseable', user: '', ssl, database: '', warnings };
  }

  // A connection string is copied, never typed. A database or role containing
  // spaces, punctuation or prose means the dashboard value swallowed pasted text
  // (a real Render deploy had `db=postgres.  Is that correct structure`), and no
  // amount of retrying will make that authenticate.
  if (/[\s]/.test(url) || /[\s]/.test(decodeSafe(database)) || /[\s]/.test(decodeSafe(user))) {
    warnings.push('DATABASE_URL contains spaces. The value includes pasted text; copy the whole URI from the provider instead of retyping or appending to it.');
  }
  if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(database)) {
    warnings.push(
      `The database name in DATABASE_URL is "${database}", which is not a real database name. It looks like pasted prose; the name should be exactly "postgres" (or whatever the provider shows).`,
    );
  }
  if (user && !/^[A-Za-z0-9_.-]+$/.test(user)) {
    warnings.push(`The user in DATABASE_URL is "${user}", which contains characters a role name cannot have.`);
  }

  const isPooler = hostname.includes('pooler.supabase.com') || port === '6543';
  if (isPooler) {
    if (!user.includes('.')) {
      warnings.push(
        `DATABASE_URL uses the pooler host (${hostname}:${port}) with the bare user "${user}". Supabase pooler requires "${user}.<project-ref>".`,
      );
    }
    if (port !== '5432') {
      warnings.push(
        `Pooler host on port ${port}: use port 5432 (session mode) for migrations and a long-lived server; port 6543 (transaction mode) cannot hold prepared statements across requests.`,
      );
    }
  }
  if (isSupabaseHost(hostname) && !ssl) {
    warnings.push(`DATABASE_URL points at ${hostname} without sslmode=require, so TLS will not be enabled.`);
  }
  if (hostname.endsWith('.supabase.co') && !hostname.startsWith('db.')) {
    warnings.push(`Unexpected Supabase host ${hostname}; the direct host looks like db.<project-ref>.supabase.co.`);
  }

  return { host: `${hostname}:${port}`, user, ssl, database, warnings };
}

/** One-line, secret-free summary for the startup log. */
export function formatDatabaseTarget(target: DatabaseTarget): string {
  const parts = [`host=${target.host}`, `db=${target.database}`, `user=${target.user || '(none)'}`, `ssl=${target.ssl ? 'on' : 'off'}`];
  return parts.join(' ');
}

/**
 * Problems that make connecting pointless.
 *
 * The warnings above are advisory; these are fatal. A connection string that
 * was retyped with prose in it, or that lost its database name, will never
 * authenticate no matter how long the process waits — and on a platform with a
 * 15-minute deploy timeout, "waiting" is exactly what it used to do. Returning
 * them before the first TCP connection lets startup fail in a second with the
 * fix printed, instead of hanging until the platform kills the deploy with a
 * misleading "no open ports" error.
 */
export function fatalDatabaseUrlProblems(url: string): string[] {
  const problems: string[] = [];
  if (!url) return ['DATABASE_URL is empty.'];

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return ['DATABASE_URL is not a parseable URL. Copy the whole postgresql:// URI from the provider instead of retyping it.'];
  }

  if (!/^postgres(ql)?:$/.test(parsed.protocol)) {
    problems.push(`DATABASE_URL uses the scheme "${parsed.protocol}" instead of postgres:, so it cannot be a Postgres connection string.`);
  }
  if (!parsed.hostname) {
    problems.push('DATABASE_URL has no host.');
  }

  const user = decodeSafe(parsed.username);
  const password = decodeSafe(parsed.password);
  const database = decodeSafe(parsed.pathname.replace(/^\//, ''));

  if (/\s/.test(decodeSafe(url))) {
    problems.push('DATABASE_URL contains spaces (encoded or literal). The dashboard value has extra pasted text in it.');
  }
  if (!database) {
    problems.push('DATABASE_URL has no database name after the host (it should end in /postgres).');
  } else if (/\s/.test(database) || !/^[A-Za-z_][A-Za-z0-9_$]*$/.test(database)) {
    problems.push(`DATABASE_URL names the database "${database}", which is not a valid database name — it looks like pasted prose. The name should be exactly "postgres".`);
  }
  if (/\s/.test(user) || (user && !/^[A-Za-z0-9_.-]+$/.test(user))) {
    problems.push('The user in DATABASE_URL contains spaces or characters a role name cannot have. Replace the whole value with the provider\'s connection string.');
  }
  if (/\s/.test(password)) {
    problems.push('The password in DATABASE_URL contains spaces, so it was pasted with surrounding text. Copy the URI again and keep the password percent-encoded.');
  }

  if (problems.length) {
    problems.push('Supabase: Dashboard → Connect → copy the Session pooler URI (port 5432) and paste it as the whole value. Never append prose to it.');
  }
  return problems;
}

/**
 * Some database failures cannot be fixed by restarting: a rejected password,
 * a wrong role or a missing database will fail identically on every attempt.
 * Those are reported as configuration errors so the platform stops cycling the
 * service and the diagnosis stays readable on /api/health.
 */
export function isPersistentDatabaseFailure(error: unknown): boolean {
  const code = codeOf(error);
  if (['28P01', '28000', '3D000', '42501'].includes(code)) return true;
  const message = messageOf(error).toLowerCase();
  return (
    message.includes('password authentication failed') ||
    message.includes('does not exist') ||
    message.includes('no pg_hba.conf entry') ||
    message.includes('self-signed certificate') ||
    message.includes('self signed certificate')
  );
}
