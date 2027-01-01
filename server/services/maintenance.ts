import type { AppContext } from './context.js';
import { drainAdminAlerts } from './admin-alerts.js';

export type MaintenanceScope = 'full' | 'light';

export interface MaintenanceRun {
  skipped: boolean;
  timedOutGames: number;
  abandonedGames: number;
  challengesExpired: number;
  ticketsExpired: number;
  cashItemsExpired: number;
  tournamentsFinished: number;
  tournamentsCancelled: number;
  settlements: Awaited<ReturnType<AppContext['settlement']['settlePending']>> | null;
  payments: Awaited<ReturnType<AppContext['payments']['reconcilePending']>> | null;
  kyc: Awaited<ReturnType<AppContext['kyc']['reconcilePending']>> | null;
  /** Alerts the request path could not finish, retried here. */
  adminAlerts: { sent: number; failed: number; remaining: number } | null;
  /** Finished human games copied into the anonymous opening book. */
  archive: Awaited<ReturnType<AppContext['archive']['ingestPending']>> | null;
}

/**
 * One durable maintenance pass for an external scheduler. The transaction-scoped
 * advisory lock prevents overlapping serverless invocations; individual business
 * operations retain their own idempotency and ledger invariants.
 */
const skippedRun = (): MaintenanceRun => ({
  skipped: true, timedOutGames: 0, abandonedGames: 0, challengesExpired: 0,
  ticketsExpired: 0, cashItemsExpired: 0, tournamentsFinished: 0, tournamentsCancelled: 0,
  settlements: null, payments: null, kyc: null, adminAlerts: null, archive: null,
});

/**
 * The light pass is everything that must happen on traffic rather than on a
 * schedule: events that have ended, and alerts that never left the building. It
 * is DB-only and cheap enough to run after a request on a host with no scheduler
 * at all; the full pass adds the provider reconciliation that wants a clock.
 */
async function executeLightMaintenance(ctx: AppContext): Promise<MaintenanceRun> {
  const tournaments = await ctx.tournaments.sweep();
  if (tournaments.finished.length || tournaments.cancelled.length) ctx.realtime?.emitTournamentsChanged?.();
  const adminAlerts = await drainAdminAlerts();
  return {
    skipped: false, timedOutGames: 0, abandonedGames: 0, challengesExpired: 0,
    ticketsExpired: 0, cashItemsExpired: 0,
    tournamentsFinished: tournaments.finished.length,
    tournamentsCancelled: tournaments.cancelled.length,
    settlements: null, payments: null, kyc: null, adminAlerts, archive: null,
  };
}

async function executeMaintenance(ctx: AppContext): Promise<MaintenanceRun> {
    const timedOut = await ctx.games.checkTimeouts();
    const abandoned = await ctx.games.checkAbandonment();
    const [challengesExpired, ticketsExpired, cashItemsExpired] = await Promise.all([
      ctx.competition.expireChallenges(),
      ctx.competition.cleanupTickets(),
      ctx.cash.expireStale(),
    ]);
    const settlements = await ctx.settlement.settlePending();
    const payments = await ctx.payments.reconcilePending();
    // Verification outcomes must land without an operator: poll the provider for
    // sessions whose webhook never arrived.
    const kyc = await ctx.kyc.reconcilePending();
    // The lifecycle guard is the only thing that closes a tournament on a
    // deployment without a long-running server loop.
    const tournaments = await ctx.tournaments.sweep();
    // An operator alert written by a request that was frozen mid-SMTP is still
    // in the queue; this is the pass that gets it out.
    const adminAlerts = await drainAdminAlerts();
    // Learning from human games happens on the clock, not on a page view: the
    // batch is small, idempotent per game, and skips anything under review.
    const archive = await ctx.archive.ingestPending(25);
    if (tournaments.finished.length || tournaments.cancelled.length) ctx.realtime?.emitTournamentsChanged();
    return {
      skipped: false,
      timedOutGames: timedOut.stateGameIds.length,
      abandonedGames: abandoned.stateGameIds.length,
      challengesExpired,
      ticketsExpired,
      cashItemsExpired: cashItemsExpired.expired,
      tournamentsFinished: tournaments.finished.length,
      tournamentsCancelled: tournaments.cancelled.length,
      settlements,
      payments,
      kyc,
      adminAlerts,
      archive,
    };
}

export async function runMaintenance(
  ctx: AppContext,
  options: { scope?: MaintenanceScope } = {},
): Promise<MaintenanceRun> {
  // The exhibition pool is data, not schema. Seeding it here means the boards
  // are ready on the first page view after a deploy instead of waiting for one,
  // and it is why the lobby is never empty. Deliberately before the advisory-lock
  // transaction below: seeding opens its own transaction, and nesting the two
  // would need a second pooled connection on the serverless pool size.
  try {
    await ctx.exhibitions.warm();
  } catch (error) {
    ctx.log.warn({ err: error }, 'exhibition warm-up failed; boards retry on the next pass');
  }
  const run = options.scope === 'light' ? executeLightMaintenance : executeMaintenance;
  // PGlite integration tests have no concurrent serverless invocations and its
  // transaction wrapper is not re-entrant; production PostgreSQL uses the lock.
  if (ctx.db.driver !== 'postgres') return run(ctx);
  return ctx.db.transaction(async (tx) => {
    const lock = await tx.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_xact_lock(727002) AS acquired',
    );
    return lock.rows[0]?.acquired ? run(ctx) : skippedRun();
  });
}
