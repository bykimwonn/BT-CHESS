import type { Express } from 'express';
import { assertProductionSafety } from '../config/env.js';
import { openDatabase, type Database } from '../db/client.js';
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
      const ctx = createContext(db, log);
      ctx.games.useDurablePresence = true;
      const app = createHttpApp(ctx, log, { serveWeb: false });
      return { app, db, ctx };
    })().catch((error) => {
      delete shared.__rookstoneVercelRuntime;
      throw error;
    });
  }
  return shared.__rookstoneVercelRuntime;
}
