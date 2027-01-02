import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { env } from '../config/env.js';

export type Row = Record<string, unknown>;

export interface Queryable {
  query<T extends Row = Row>(sql: string, params?: unknown[]): Promise<{ rows: T[]; rowCount: number }>;
}

export interface Database extends Queryable {
  driver: 'postgres' | 'pglite';
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const normalise = (result: { rows?: unknown[]; rowCount?: number | null }): { rows: Row[]; rowCount: number } => ({
  rows: (result.rows ?? []) as Row[],
  rowCount: result.rowCount ?? result.rows?.length ?? 0,
});

/**
 * Postgres error codes for "the connection itself failed" (cannot connect now,
 * connection failure, admin shutdown) plus the pool's own saturation code.
 * These are the cold-serverless failures: a pooled connection through a
 * pooler that is still waking up. Statement-level errors (unique violation,
 * syntax, data) are never retried — replaying them cannot help.
 */
const TRANSIENT_PG_CODES = new Set(['57P03', '08000', '08001', '08003', '08004', '08006', '08007', '53300']);

function isTransientPgError(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  if (typeof code === 'string' && TRANSIENT_PG_CODES.has(code)) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /timeout expired|timeout waiting for (a )?(client|connection)|connection (terminated|reset|closed|refused|failed)|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|socket hang up|client has encountered a connection error/i.test(message);
}

const RETRY_DELAY_MS = 300;
const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

class PgDatabase implements Database {
  readonly driver = 'postgres' as const;
  constructor(private readonly pool: pg.Pool) {}

  /**
   * One retry, after a short pause, on transient connection failures only.
   * Live symptom this fixes: the first /api/bots/ladder and /api/health calls
   * on a cold Vercel instance 500'd at ~10.9s (pool connect timeout), then
   * succeeded instantly — the pooler was warm by the second attempt. A
   * single retry turns that into one slightly slower 200. Non-transient
   * errors (constraint violations, bad SQL) surface immediately, unchanged.
   */
  async query<T extends Row = Row>(sql: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
    try {
      return normalise(await this.pool.query(sql, params)) as { rows: T[]; rowCount: number };
    } catch (error) {
      if (!isTransientPgError(error)) throw error;
      await wait(RETRY_DELAY_MS);
      return normalise(await this.pool.query(sql, params)) as { rows: T[]; rowCount: number };
    }
  }

  /** pool.connect() is connect-phase only (nothing has run yet), so retrying it is always safe. */
  private async connect(): Promise<pg.PoolClient> {
    try {
      return await this.pool.connect();
    } catch (error) {
      if (!isTransientPgError(error)) throw error;
      await wait(RETRY_DELAY_MS);
      return this.pool.connect();
    }
  }

  async transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
    const client = await this.connect();
    const tx: Queryable = {
      query: async <R extends Row = Row>(sql: string, params: unknown[] = []) =>
        normalise(await client.query(sql, params)) as { rows: R[]; rowCount: number },
    };
    try {
      await client.query('BEGIN');
      const value = await fn(tx);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> { await this.pool.end(); }
}

class PGliteDatabase implements Database {
  readonly driver = 'pglite' as const;
  private constructor(private readonly db: PGlite) {}

  static async open(dataDir: string): Promise<PGliteDatabase> {
    fs.mkdirSync(path.dirname(dataDir), { recursive: true });
    const db = new PGlite(dataDir);
    await db.waitReady;
    return new PGliteDatabase(db);
  }

  async query<T extends Row = Row>(sql: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
    return normalise(await this.db.query(sql, params)) as { rows: T[]; rowCount: number };
  }

  async transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      const wrapped: Queryable = {
        query: async <R extends Row = Row>(sql: string, params: unknown[] = []) =>
          normalise(await tx.query(sql, params)) as { rows: R[]; rowCount: number },
      };
      return fn(wrapped);
    });
  }

  async close(): Promise<void> { await this.db.close(); }
}

let instance: Database | null = null;

/**
 * Pool settings, exported so the timeouts can be asserted in a unit test.
 *
 * Every one of these exists because a real deploy hung: `connectionTimeoutMillis`
 * defaults to 0 (wait forever) in node-postgres, so a pooler that accepts TCP and
 * never answers turns a bad DATABASE_URL into a 15-minute platform timeout with
 * no error at all. Bounding the attempt turns that into a one-line diagnosis.
 */
export function poolOptions(url: string): pg.PoolConfig {
  let hostname = '';
  let sslmode: string | null = null;
  try {
    const parsed = new URL(url);
    hostname = parsed.hostname;
    sslmode = parsed.searchParams.get('sslmode');
  } catch {
    // Unparseable URLs are rejected before the pool is built; keep defaults.
  }

  // TLS is enabled exactly when the URL asks for it. Forcing it for remote hosts
  // without an explicit sslmode broke production once: the connection failed
  // before a single query was sent, and the diagnostics only warned. The warning
  // stays (`describeDatabaseTarget`), the behaviour does not guess.
  const ssl = sslmode !== null && sslmode !== 'disable'
    ? { rejectUnauthorized: /^(require|verify-ca|verify-full)$/.test(sslmode) }
    : undefined;

  return {
    connectionString: url,
    // Serverless instances are short-lived and multiply across concurrent requests;
    // keep each warm Vercel function's pool deliberately small.
    max: Number(process.env.DB_POOL_SIZE ?? (process.env.VERCEL ? 2 : 12)),
    // 5s, not 10s: the old default is exactly how a cold /api/health burned
    // 10.88s before 500ing. PgDatabase.query retries a transient connect
    // failure once, so a pooler that needs a moment to wake gets a second
    // attempt instead of a 10-second wait followed by an error.
    connectionTimeoutMillis: Number(process.env.DB_CONNECT_TIMEOUT_MS ?? 5_000),
    // Client-side only: node-postgres cancels a query that outlives this and
    // rejects the promise. Deliberately NOT `statement_timeout`, which pg sends
    // as a *startup parameter* — a pooler that rejects unknown parameters fails
    // the connection outright, which is worse than the hang it would prevent.
    query_timeout: Number(process.env.DB_QUERY_TIMEOUT_MS ?? 30_000),
    idleTimeoutMillis: 30_000,
    application_name: 'rookstone-arena',
    ssl,
  };
}

export async function openDatabase(options: { databaseUrl?: string; driver?: 'postgres' | 'pglite'; pgliteDir?: string } = {}): Promise<Database> {
  const driver = options.driver ?? (options.databaseUrl ? 'postgres' : env.dbDriver);
  if (driver === 'postgres') {
    const url = options.databaseUrl ?? env.databaseUrl;
    if (!url) throw new Error('DATABASE_URL is required for the postgres driver');
    return new PgDatabase(new pg.Pool(poolOptions(url)));
  }
  return PGliteDatabase.open(options.pgliteDir ?? env.pgliteDir);
}

/** Shared process-wide connection. Tests create their own isolated databases. */
export async function getDatabase(): Promise<Database> {
  if (!instance) instance = await openDatabase();
  return instance;
}

export async function closeDatabase(): Promise<void> {
  if (instance) await instance.close();
  instance = null;
}
