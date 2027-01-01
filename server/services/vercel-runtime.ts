import type { Express } from 'express';
import { assertProductionSafety } from '../config/env.js';
import { openDatabase, type Database } from '../db/client.js';
import { describeSchema, runMigrations, type SchemaStatus } from '../db/migrate.js';
import { createHttpApp } from '../http/app.js';
import { createContext, type AppContext } from './context.js';
import { createLogger } from './logger.js';

export interface VercelRuntime {
  app: Express;
  db: Database;
  ctx: AppContext;
}

type RuntimeGlobal = typeof globalThis & { __rookstoneVercelRuntime?: Promise<VercelRuntime> };

/** One shared DB pool/context per warm function instance; no listeners or timers. */
export async function getVercelRuntime(): Promise<VercelRuntime> {
  const shared = globalThis as RuntimeGlobal;
  if (!shared.__rookstoneVercelRuntime) {
    shared.__rookstoneVercelRuntime = (async () => {
      assertProductionSafety();
      const db = await openDatabase();
      const log = createLogger();
      // Cold-start migrations. This runtime previously skipped them, so a
      // deployment could serve code newer than the schema and fail row by row.
      // They are idempotent and advisory-locked, so concurrent instances race
      // safely; a failure is reported on /api/health instead of being hidden.
      let schema: SchemaStatus;
      try {
        const result = await runMigrations(db);
        schema = await describeSchema(db);
        if (result.applied.length) log.info({ applied: result.applied }, 'migrations applied on cold start');
        if (schema.state === 'behind') {
          log.warn({ current: schema.current, expected: schema.expected }, 'database schema is behind this build');
        }
      } catch (error) {
        schema = { state: 'error', current: null, expected: null, error: (error as Error).message };
        log.error({ err: (error as Error).message }, 'migrations failed; the schema may not match this build');
      }
      const ctx = createContext(db, log);
      ctx.schema = schema;
      ctx.games.useDurablePresence = true;
      // Seed the exhibition pool during the cold start rather than inside the
      // first viewer's poll. Not awaited: it must never delay or fail a request,
      // and the maintenance pass retries it after every response anyway.
      void ctx.exhibitions.warm().catch((error) => log.warn({ err: error }, 'exhibition warm-up failed'));
      const app = createHttpApp(ctx, log, { serveWeb: false });
      return { app, db, ctx };
    })().catch((error) => {
      delete shared.__rookstoneVercelRuntime;
      throw error;
    });
  }
  return shared.__rookstoneVercelRuntime;
}
