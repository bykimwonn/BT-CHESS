import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { getVercelRuntime } from './vercel-runtime.js';
import { runMaintenance } from './maintenance.js';

function hasCronAuthorization(req: IncomingMessage, secret: string): boolean {
  const authorization = req.headers.authorization;
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return false;
  const supplied = Buffer.from(authorization.slice(7));
  const expected = Buffer.from(secret);
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

let lastLightPassAt = 0;
const LIGHT_PASS_INTERVAL_MS = 60_000;

/**
 * Opportunistic maintenance. Best-effort by design: if the instance is frozen
 * before it finishes, the cron entry and the workflow pick the work up next time.
 */
async function maybeRunLightMaintenance(ctx: Parameters<typeof runMaintenance>[0]): Promise<void> {
  const now = Date.now();
  if (now - lastLightPassAt < LIGHT_PASS_INTERVAL_MS) return;
  lastLightPassAt = now;
  try {
    await runMaintenance(ctx, { scope: 'light' });
  } catch {
    // A failed pass must never change the response the player already received.
  }
}

/** Shared handler for Vercel's one-segment and nested API function routes. */
export default async function handleVercelRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (new URL(req.url ?? '/', 'https://vercel.invalid').pathname === '/api/cron/maintenance') {
    res.setHeader('cache-control', 'no-store');
    if (req.method !== 'GET') {
      res.statusCode = 405;
      res.setHeader('allow', 'GET');
      res.end();
      return;
    }
    const cronSecret = process.env.CRON_SECRET ?? '';
    if (cronSecret.length < 32) {
      res.statusCode = 503;
      res.end(JSON.stringify({ error: 'Maintenance scheduler is not configured' }));
      return;
    }
    if (!hasCronAuthorization(req, cronSecret)) {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    try {
      const { ctx } = await getVercelRuntime();
      const result = await runMaintenance(ctx);
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(result));
    } catch {
      res.statusCode = 500;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: 'Maintenance run failed' }));
    }
    return;
  }

  try {
    const { app, ctx } = await getVercelRuntime();
    await new Promise<void>((resolve, reject) => {
      res.once('finish', resolve);
      res.once('close', resolve);
      try { app(req, res); }
      catch (error) { reject(error); }
    });
    // The client already has its answer, so this is free time. On a host with no
    // scheduler, traffic is the scheduler: events that have ended close and
    // queued operator alerts go out while the instance is still warm. It runs at
    // most once a minute per instance, and the advisory lock in the runner stops
    // two instances from duplicating the work.
    await maybeRunLightMaintenance(ctx);
  } catch (error) {
    if (!res.headersSent) {
      res.statusCode = 503;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.end(JSON.stringify({ error: { code: 'service_unavailable', message: 'Service is temporarily unavailable' } }));
    } else {
      res.destroy(error instanceof Error ? error : undefined);
    }
  }
}
