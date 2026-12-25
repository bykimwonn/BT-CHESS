import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { getVercelRuntime } from '../server/services/vercel-runtime.js';
import { runMaintenance } from '../server/services/maintenance.js';

function hasCronAuthorization(req: IncomingMessage, secret: string): boolean {
  const authorization = req.headers.authorization;
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return false;
  const supplied = Buffer.from(authorization.slice(7));
  const expected = Buffer.from(secret);
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

/** HTTP API entrypoint; migrations and admin provisioning run separately. */
export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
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
    const { app } = await getVercelRuntime();
    await new Promise<void>((resolve, reject) => {
      res.once('finish', resolve);
      res.once('close', resolve);
      try { app(req, res); }
      catch (error) { reject(error); }
    });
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
