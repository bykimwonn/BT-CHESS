import type { AppContext } from './context.js';
import { drainAdminAlerts, notifyAdminEmail } from './admin-alerts.js';
import type { GameEvents } from '../games/service.js';

export type MaintenanceScope = 'full' | 'light';

export interface MaintenanceRun {
  skipped: boolean;
  timedOutGames: number;
  abandonedGames: number;
  /** Ghost games settled because they were paused or idle for hours. */
  staleGamesSettled: number;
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
  /** Time controls warned about because their cycle is nearly exhausted. */
  exhibitionsLow: string[];
}

/**
 * One durable maintenance pass for an external scheduler. The transaction-scoped
 * advisory lock prevents overlapping serverless invocations; individual business
 * operations retain their own idempotency and ledger invariants.
 */
const skippedRun = (): MaintenanceRun => ({
  skipped: true, timedOutGames: 0, abandonedGames: 0, staleGamesSettled: 0, challengesExpired: 0,
  ticketsExpired: 0, cashItemsExpired: 0, tournamentsFinished: 0, tournamentsCancelled: 0,
  settlements: null, payments: null, kyc: null, adminAlerts: null, archive: null,
  exhibitionsLow: [],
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
    skipped: false, timedOutGames: 0, abandonedGames: 0, staleGamesSettled: 0, challengesExpired: 0,
    ticketsExpired: 0, cashItemsExpired: 0,
    tournamentsFinished: tournaments.finished.length,
    tournamentsCancelled: tournaments.cancelled.length,
    settlements: null, payments: null, kyc: null, adminAlerts, archive: null,
    exhibitionsLow: [],
  };
}

/**
 * Warn the operator when an exhibition cycle is nearly exhausted.
 *
 * A cycle is one shuffled pass through the whole pool, so when only a handful of
 * games are left unshown the hall is about to repeat itself — the moment to run
 * the offline generator again. The cooldown lives in `exhibition_inventory_alerts`
 * so a warning is at most one per control per six hours, and it is cleared as
 * soon as a healthy cycle starts. Best-effort: an alert must never fail a pass.
 */
async function sweepExhibitionInventory(ctx: AppContext): Promise<string[]> {
  const warned: string[] = [];
  const inventory = await ctx.exhibitions.inventory();
  for (const [control, entry] of Object.entries(inventory)) {
    if (!ctx.exhibitions.inventoryIsLow(entry)) {
      await ctx.db.query('DELETE FROM exhibition_inventory_alerts WHERE time_control = $1', [control]);
      continue;
    }
    const previous = await ctx.db.query<{ alerted_at: string }>(
      'SELECT alerted_at FROM exhibition_inventory_alerts WHERE time_control = $1',
      [control],
    );
    const lastAlert = previous.rows[0]?.alerted_at ? new Date(String(previous.rows[0].alerted_at)).getTime() : 0;
    if (lastAlert && Date.now() - lastAlert < 6 * 60 * 60_000) continue;
    warned.push(control);
    await notifyAdminEmail({
      subject: `Bot exhibition pool is nearly exhausted (${control})`,
      fields: [
        { label: 'Time control', value: control },
        { label: 'Games left in this cycle', value: entry.remaining },
        { label: 'Games in the pool', value: entry.pool },
        { label: 'Action', value: 'Run npm run exhibitions:generate to add validated games offline.' },
      ],
      path: '/exhibitions',
    });
    await ctx.db.query(
      `INSERT INTO exhibition_inventory_alerts (time_control, remaining, pool_size, alerted_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (time_control) DO UPDATE
         SET remaining = EXCLUDED.remaining, pool_size = EXCLUDED.pool_size, alerted_at = now()`,
      [control, entry.remaining, entry.pool],
    );
  }
  return warned;
}

async function executeMaintenance(ctx: AppContext): Promise<MaintenanceRun> {
    const timedOut = await ctx.games.checkTimeouts();
    const abandoned = await ctx.games.checkAbandonment();
    // Ghost games: a paused board or one nobody touched for hours never settles
    // on its own, and under the multi-game cap it is exactly what keeps a player
    // out of the lobby forever. Run it in the same pass, before the response.
    const stale: GameEvents = await ctx.games.settleStaleActive(40).catch((error) => {
      ctx.log.warn({ err: (error as Error).message }, 'stale game settlement failed');
      return { stateGameIds: [], notifications: [], terminal: null };
    });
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
    // The exhibition pool is data, not schema: this is the pass that notices it
    // is running out, while there is still time to regenerate it offline.
    let exhibitionsLow: string[] = [];
    try {
      exhibitionsLow = await sweepExhibitionInventory(ctx);
    } catch {
      // A missing table during a rolling deploy must not fail the whole pass.
    }
    if (tournaments.finished.length || tournaments.cancelled.length) ctx.realtime?.emitTournamentsChanged();
    return {
      skipped: false,
      timedOutGames: timedOut.stateGameIds.length,
      abandonedGames: abandoned.stateGameIds.length,
      staleGamesSettled: stale.stateGameIds.length,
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
      exhibitionsLow,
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
