import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { env } from '../config/env.js';
import type { AppContext } from '../services/context.js';
import type { AppLogger } from '../services/logger.js';
import { createApiRouter, apiErrorHandler } from './routes.js';
import { corsOptions } from './origins.js';

/** Create the HTTP application without opening a listener or starting background work. */
export function createHttpApp(ctx: AppContext, log: AppLogger, options: { serveWeb?: boolean } = {}): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', env.trustProxy);
  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        objectSrc: ["'none'"],
        // The hash authorizes only the static boot recovery script in web/index.html.
        // tests/unit/boot-recovery.test.ts recomputes it, because a stale hash
        // silently blocks the one script that can rescue a stuck splash.
        // Google Identity Services is the only third party that may run script
        // here, and only its sign-in client. It is inert when GOOGLE_CLIENT_ID is
        // unset because nothing loads it.
        scriptSrc: ["'self'", "'wasm-unsafe-eval'", 'https://accounts.google.com/gsi/client', "'sha256-RyRm6xBEiIE6+B9WLlmkO6JMnq1X0KpJsqHQvslgNJ0='"],
        workerSrc: ["'self'", 'blob:'],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://accounts.google.com'],
        imgSrc: ["'self'", 'data:', 'blob:', 'https://*.gstatic.com', 'https://*.googleusercontent.com'],
        fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'],
        frameSrc: ['https://accounts.google.com'],
        connectSrc: ["'self'", 'ws:', 'wss:', 'https://accounts.google.com'],
        formAction: ["'self'"],
      },
    },
    crossOriginEmbedderPolicy: false,
    // Deliberately off. `same-origin` would isolate the Google popup from
    // `window.opener`, and the credential could never come back through
    // postMessage — the exact stall the redirect flow exists to avoid.
    crossOriginOpenerPolicy: false,
    crossOriginResourcePolicy: false,
    frameguard: false,
    hsts: env.isProduction ? { maxAge: 15_768_000, includeSubDomains: true, preload: false } : false,
  }));
  app.use(cors(corsOptions));
  app.use((req, res, next) => {
    const started = Date.now();
    res.on('finish', () => {
      if (req.path.startsWith('/api') || req.path.startsWith('/socket.io')) {
        log.info({ method: req.method, path: req.path, status: res.statusCode, durationMs: Date.now() - started }, 'http request');
      }
    });
    next();
  });

  // Provider callbacks need exact raw bytes for signature verification.
  app.use('/api/payments/webhook', express.text({ type: '*/*', limit: '256kb' }));
  app.use('/api/auth/kyc/webhook', express.text({ type: '*/*', limit: '256kb' }));
  app.use(express.json({ limit: '256kb' }));
  // Google Identity Services posts its credential to the redirect endpoint as a
  // normal HTML form (the one thing every embedded browser can do). That route
  // attaches its own urlencoded parser, so the host does not need to know.
  app.use('/api', createApiRouter(ctx));
  app.use('/api', (_req, res) => res.status(404).json({ error: { code: 'not_found', message: 'API endpoint not found' } }));

  if (options.serveWeb !== false) {
    const webRoot = path.join(env.root, 'dist', 'web');
    if (fs.existsSync(path.join(webRoot, 'index.html'))) {
      app.use(express.static(webRoot, { index: false, maxAge: env.isProduction ? '1h' : 0, setHeaders: (res, filePath) => {
        if (filePath.endsWith('.wasm')) res.setHeader('Content-Type', 'application/wasm');
        // Vite emits content-hashed filenames under /assets/, and a new deploy
        // gets new names — so those may be cached forever. index.html and sw.js
        // are revalidated instead (see the catch-all below and Cache-Control on
        // the static maxAge), which is what makes a deploy actually visible.
        if (env.isProduction && filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      } }));
      app.get('*', (_req, res) => {
        res.setHeader('Cache-Control', 'no-cache');
        res.sendFile(path.join(webRoot, 'index.html'));
      });
    } else {
      app.get('/', (_req, res) => res.type('text/plain').send(
        'UniChess API is running. Build the React client with `npm run build:web` or run `npm run dev`.'));
    }
  }
  app.use(apiErrorHandler);
  return app;
}
