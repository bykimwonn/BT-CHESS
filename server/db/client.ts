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

class PgDatabase implements Database {
  readonly driver = 'postgres' as const;
  constructor(private readonly pool: pg.Pool) {}

  async query<T extends Row = Row>(sql: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
    return normalise(await this.pool.query(sql, params)) as { rows: T[]; rowCount: number };
  }

  async transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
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

const isLocalHost = (hostname: string): boolean =>
  hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname.endsWith('.local');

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

  const tlsOff = sslmode === 'disable';
  const explicitTls = sslmode !== null && sslmode !== 'disable';
  // Supabase (and any remote host) always needs TLS; the previous behaviour only
  // enabled it when the URL said sslmode=require, so a URL missing that parameter
  // silently connected in plaintext and was refused.
  const remote = hostname !== '' && !isLocalHost(hostname);
  const ssl = tlsOff ? undefined
    : explicitTls || remote ? { rejectUnauthorized: /^(require|verify-ca|verify-full)$/.test(sslmode ?? 'require') } : undefined;

  return {
    connectionString: url,
    // Serverless instances are short-lived and multiply across concurrent requests;
    // keep each warm Vercel function's pool deliberately small.
    max: Number(process.env.DB_POOL_SIZE ?? (process.env.VERCEL ? 2 : 12)),
    connectionTimeoutMillis: Number(process.env.DB_CONNECT_TIMEOUT_MS ?? 10_000),
    // A statement that never returns must not pin a request (or a deploy) forever.
    statement_timeout: Number(process.env.DB_STATEMENT_TIMEOUT_MS ?? 30_000),
    query_timeout: Number(process.env.DB_STATEMENT_TIMEOUT_MS ?? 30_000),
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
