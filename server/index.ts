import http from 'node:http';
import type { Express } from 'express';
import { Server as SocketServer } from 'socket.io';
import { env, assertProductionSafety, ConfigurationError, googleConfigurationProblems } from './config/env.js';
import { openDatabase, type Database } from './db/client.js';
import {
  describeDatabaseTarget,
  explainDatabaseError,
  fatalDatabaseUrlProblems,
  formatDatabaseTarget,
  isPersistentDatabaseFailure,
} from './db/diagnostics.js';
import { describeSchema, runMigrations } from './db/migrate.js';
import { createContext } from './services/context.js';
import { bootstrapDefaultAdmin } from './auth/bootstrap-admin.js';
import { createLogger } from './services/logger.js';
import { RealtimeService } from './games/realtime.js';
import { createHttpApp } from './http/app.js';
import { socketOriginCallback } from './http/origins.js';

type BootPhase = 'starting' | 'ready' | 'error';

interface BootState {
  phase: BootPhase;
  problems: string[];
}

const CONFIG_HELP = [
  'Set the missing values in the hosting dashboard, then redeploy. See docs/DEPLOYMENT.md.',
  'Build command: npm ci --include=dev && npm run build',
  'Start command: npm start (the compatibility `node server.js` works too)',
  'Node version:  22.x (verified on 22.22.3)',
];

function printConfigurationFailure(problems: string[]): void {
  console.error('');
  console.error('UniChess cannot start because its production configuration is incomplete.');
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error('');
  for (const line of CONFIG_HELP) console.error(line);
  console.error('');
  console.error('The port stays bound and /api/health reports 503 with this list so the platform');
  console.error('shows a health-check failure instead of a misleading "no open ports" error.');
  console.error('');
}

async function main(): Promise<void> {
  const log = createLogger();
  const boot: BootState = { phase: 'starting', problems: [] };
  let live: Express | null = null;

  /**
   * Requests are answered by a tiny bootstrap responder until the application
   * is fully initialised. Binding the port first keeps platform port scanners
   * (Render fails a deploy if nothing listens within 60 s) happy while
   * migrations, the engine health check and settlement recovery run.
   */
  const server = http.createServer((req, res) => {
    if (live) {
      live(req, res);
      return;
    }
    const url = req.url ?? '/';
    const isHealth = url === '/api/health' || url.startsWith('/api/health?');
    const failed = boot.phase === 'error';
    const body = failed
      ? isHealth
        ? { status: 'error', ready: false, problems: boot.problems }
        : { error: { code: 'configuration_error', message: 'Service is not configured correctly' }, problems: boot.problems }
      : isHealth
        ? { status: 'starting', ready: false }
        : { error: { code: 'starting', message: 'Service is still initialising' } };
    const payload = JSON.stringify(body);
    res.writeHead(503, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(payload),
      'cache-control': 'no-store',
      'retry-after': '2',
    });
    res.end(payload);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(env.port, env.host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const bootStartedAt = Date.now();
  log.info({ port: env.port, host: env.host, ready: false }, 'port bound; initializing');

  // A startup that never finishes is indistinguishable from a dead service, and
  // platforms report it as a generic timeout minutes later. Bound it: if we are
  // not serving by the deadline, say why in one log line and exit so the deploy
  // fails immediately with a readable cause.
  const deadlineSeconds = Math.max(30, Number(process.env.STARTUP_DEADLINE_SECONDS ?? 0) || 120);
  const watchdog = setTimeout(() => {
    const target = env.dbDriver === 'postgres' && env.databaseUrl ? describeDatabaseTarget(env.databaseUrl) : null;
    console.error('');
    console.error(`UniChess did not finish starting within ${deadlineSeconds}s.`);
    if (target) {
      console.error(`  database target: ${formatDatabaseTarget(target)}`);
      for (const warning of target.warnings) console.error(`  - ${warning}`);
    }
    console.error('  The port was bound but the database never answered. Check DATABASE_URL in the hosting');
    console.error('  dashboard (host, port, database name and percent-encoded password), then redeploy.');
    console.error('');
    log.error({ deadlineSeconds, database: target ? formatDatabaseTarget(target) : null }, 'startup deadline exceeded');
    process.exit(1);
  }, deadlineSeconds * 1000);
  watchdog.unref();

  let io: SocketServer | null = null;
  let db: Database | null = null;
  let ctx: ReturnType<typeof createContext> | null = null;
  const timers: NodeJS.Timeout[] = [];
  let shuttingDown = false;

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, 'graceful shutdown started');
    for (const timer of timers) clearInterval(timer);
    const force = setTimeout(() => process.exit(1), 12_000);
    force.unref();
    try {
      if (ctx) await ctx.games.pauseAllClocks();
      if (io) await new Promise<void>((resolve) => io!.close(() => resolve()));
      const closing = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections?.();
      await closing;
      if (db) await db.close();
      log.info('graceful shutdown complete');
      process.exit(0);
    } catch (error) {
      log.error({ err: (error as Error).message }, 'graceful shutdown failed');
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.on('SIGINT', () => { void shutdown('SIGINT'); });

  try {
    assertProductionSafety();
    // Optional, so a mistake is a loud warning rather than a refusal to boot:
    // the button would appear and every press would fail, which is worse than
    // saying so once at startup.
    for (const problem of googleConfigurationProblems()) log.warn({ problem }, 'Google sign-in is misconfigured');

    // A connection string that cannot possibly authenticate is a configuration
    // error, not an infrastructure one: refuse it here, before the first TCP
    // connection, so the deploy fails in a second instead of hanging.
    if (env.dbDriver === 'postgres') {
      const fatal = fatalDatabaseUrlProblems(env.databaseUrl);
      if (fatal.length) throw new ConfigurationError(fatal);
    }

    // Describe the target before the first query: a misconfigured DATABASE_URL
    // should read as a diagnosis in the log, not only as an auth failure.
    if (env.dbDriver === 'postgres' && env.databaseUrl) {
      const target = describeDatabaseTarget(env.databaseUrl);
      log.info({ database: formatDatabaseTarget(target) }, 'connecting to postgres');
      for (const warning of target.warnings) log.warn({ database: target.host }, warning);
    }

    db = await openDatabase();
    const migrations = await runMigrations(db);
    await bootstrapDefaultAdmin(db, process.env.DEFAULT_ADMIN_EMAIL ?? 'bykimtann@gmail.com', process.env.DEFAULT_ADMIN_PASSWORD ?? '');
    ctx = createContext(db, log);
    ctx.games.useDurablePresence = true;
    ctx.schema = await describeSchema(db);
    // The exhibition pool is data, not schema. Loading it at boot means a fresh
    // database has boards to show before the first visitor asks, instead of
    // making that visitor's poll do the seeding. Database-only work: no engine
    // is started, and maintenance retries if this attempt fails.
    void ctx.exhibitions.warm().catch((error) => log.warn({ err: error }, 'exhibition warm-up failed'));
    if (ctx.schema.state === 'behind') {
      log.warn({ current: ctx.schema.current, expected: ctx.schema.expected }, 'database schema is behind this build');
    }

    const emailStatus = ctx.mailer.status();
    if (!emailStatus.configured) {
      // The split deployment sends all mail from the Vercel function, which owns
      // /api/auth and /api/admin/email. On Render an unconfigured mailer is
      // deliberate, not a misconfiguration, so say where email actually lives.
      const hostedElsewhere = Boolean(process.env.RENDER_EXTERNAL_URL || process.env.RENDER);
      log.warn(
        { provider: emailStatus.provider, problems: emailStatus.problems, mailHandledBy: hostedElsewhere ? 'vercel' : 'this-host' },
        hostedElsewhere
          ? 'email delivery is intentionally disabled on this host; verification and password-reset mail is sent by the Vercel deployment'
          : 'email delivery is not configured; email verification and password reset will not be delivered',
      );
    }

    const app = createHttpApp(ctx, log);

    // Socket.IO attaches to the already-listening server and preserves the
    // bootstrap dispatcher for every non-/socket.io request.
    io = new SocketServer(server, {
      path: '/socket.io',
      cors: { origin: socketOriginCallback, credentials: true },
      transports: ['websocket', 'polling'],
      maxHttpBufferSize: 1_000_000,
    });
    const realtime = new RealtimeService(io, ctx);
    ctx.realtime = realtime;
    realtime.attach();

    const paused = await ctx.games.recoverClocks();
    const settlementRecovery = await ctx.settlement.settlePending();
    const engineHealth = await ctx.engine.health();

    let tickRunning = false;
    const tick = async () => {
      if (tickRunning) return;
      tickRunning = true;
      try {
        const events = await ctx!.games.checkTimeouts();
        await realtime.publishEvents(events);
        const abandoned = await ctx!.games.checkAbandonment();
        await realtime.publishEvents(abandoned);
      } catch (error) {
        log.warn({ err: (error as Error).message }, 'game maintenance tick failed');
      } finally { tickRunning = false; }
    };
    timers.push(
      setInterval(() => { void tick(); }, 1_000),
      setInterval(() => {
        void Promise.all([
          ctx!.competition.expireChallenges(),
          ctx!.competition.cleanupTickets(),
          ctx!.cash.expireStale(),
        ]).catch((error) => log.warn({ err: (error as Error).message }, 'lobby cleanup failed'));
        // Tournaments close themselves: an Arena at its end time, a Swiss event
        // when its final round is over, or an event nobody joined. Every watcher
        // is told, so an open list never shows a stale state.
        void ctx!.tournaments.sweep().then((result) => {
          if (result.finished.length || result.cancelled.length) {
            log.info(result, 'tournament lifecycle sweep');
            realtime.emitTournamentsChanged();
          }
        }).catch((error) => log.warn({ err: (error as Error).message }, 'tournament sweep failed'));
      }, 30_000),
      setInterval(() => {
        void ctx!.settlement.settlePending().then((result) => {
          if (result.posted || result.failed.length) log.info(result, 'settlement recovery');
        }).catch((error) => log.warn({ err: (error as Error).message }, 'settlement recovery failed'));
      }, 60_000),
      setInterval(() => {
        void ctx!.payments.reconcilePending().then((result) => {
          if (result.changed || result.errors.length) log.info(result, 'payment reconciliation');
        }).catch((error) => log.warn({ err: (error as Error).message }, 'payment reconciliation failed'));
      }, 5 * 60_000),
      // Verification provider reconciliation: a player who finished a check must
      // not wait for an operator because a webhook was missed.
      setInterval(() => {
        void ctx!.kyc.reconcilePending().then((result) => {
          if (result.applied || result.failed) log.info(result, 'verification reconciliation');
        }).catch((error) => log.warn({ err: (error as Error).message }, 'verification reconciliation failed'));
      }, 60_000),
    );
    for (const timer of timers) timer.unref();

    clearTimeout(watchdog);
    live = app;
    boot.phase = 'ready';

    log.info({
      migrations,
      pausedGames: paused,
      settlementRecovery,
      engineHealth,
      mode: ctx.compliance.testMode ? 'test' : ctx.compliance.realMoneyEnabled ? 'real' : 'free',
      email: { configured: emailStatus.configured, provider: emailStatus.provider, host: emailStatus.host, from: emailStatus.from },
      database: db.driver,
      publicOrigin: env.publicOrigin,
      publicOriginSource: env.publicOriginSource,
      cwd: env.root,
      readyMs: Date.now() - bootStartedAt,
    }, 'HTTP and WebSocket server ready');
  } catch (error) {
    clearTimeout(watchdog);
    if (error instanceof ConfigurationError) {
      boot.phase = 'error';
      boot.problems = error.problems;
      printConfigurationFailure(error.problems);
      log.error({ problems: error.problems }, 'production configuration is incomplete; refusing all requests');
      // Stay alive so the platform reports a health-check failure with this
      // message. Exiting here would restart-loop and hide the real cause.
      return;
    }
    // Infrastructure failures (database unreachable, migration error, engine
    // bootstrap) are often transient, so exit and let the platform restart the
    // service. Only configuration errors stay alive, because restarting cannot
    // fix a missing secret and would hide the explanation in a crash loop.
    const databaseHints = explainDatabaseError(error);
    const persistent = isPersistentDatabaseFailure(error);
    console.error('');
    console.error('UniChess failed during startup:', error);
    if (databaseHints.length) {
      console.error('');
      console.error('What this means:');
      for (const hint of databaseHints) console.error(`  - ${hint}`);
    }
    console.error('');
    log.error(
      { err: (error as Error).message, ...(databaseHints.length ? { databaseHints } : {}) },
      'startup failed',
    );
    if (persistent) {
      // A rejected credential fails the same way every restart, so cycling the
      // service buries the cause. Keep the port bound and report over 503.
      boot.phase = 'error';
      boot.problems = [
        `Database connection rejected: ${(error as Error).message}`,
        ...databaseHints,
        'Fix DATABASE_URL in the hosting dashboard, then redeploy.',
      ];
      log.error({ problems: boot.problems }, 'database credentials rejected; staying up to report the problem');
      return;
    }
    await new Promise<void>((resolve) => {
      const closing = server.close(() => resolve());
      server.closeIdleConnections?.();
      setTimeout(resolve, 2_000).unref();
      void closing;
    });
    process.exit(1);
  }
}

main().catch((error) => {
  if (error instanceof ConfigurationError) {
    printConfigurationFailure(error.problems);
  } else {
    console.error('Failed to start UniChess:', error);
  }
  process.exit(1);
});
