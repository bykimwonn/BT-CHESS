import type { Database, Queryable, Row } from '../db/client.js';
import { adminAction } from './audit.js';
import { badRequest } from './errors.js';

export class ConfigService {
  constructor(private readonly db: Database) {}

  async all(): Promise<Row[]> {
    const result = await this.db.query<Row>('SELECT key, value, version, updated_at FROM platform_config ORDER BY key');
    return result.rows;
  }

  /**
   * The two flags /api/status publishes, in ONE round trip.
   *
   * Status used to make two sequential config queries (plus an engine spawn)
   * on every call; on a cold serverless instance each round trip can cost a
   * fresh pool connection, which is how the lobby's most-hit endpoint timed
   * out at 10s while /api/health stayed fine. This read is informational:
   * a database hiccup falls back to the seeded defaults (500 bps, free play
   * on) instead of failing the whole status payload — /api/health is the
   * surface that reports database trouble. Quoting paths still use the
   * strict commissionBps() above.
   */
  async statusFlags(): Promise<{ feeBps: number; freePlayEnabled: boolean }> {
    try {
      const result = await this.db.query<Row>(
        "SELECT key, value FROM platform_config WHERE key IN ('commission_bps', 'global_free_play_enabled')",
      );
      const byKey = new Map(result.rows.map((row) => [String(row.key), row.value]));
      const fee = Number(byKey.get('commission_bps') ?? 500);
      return {
        feeBps: Number.isInteger(fee) && fee >= 0 && fee <= 2500 ? fee : 500,
        freePlayEnabled: Boolean(byKey.get('global_free_play_enabled') ?? true),
      };
    } catch {
      return { feeBps: 500, freePlayEnabled: true };
    }
  }

  async commissionBps(): Promise<number> {
    const result = await this.db.query<Row>("SELECT value FROM platform_config WHERE key = 'commission_bps'");
    const value = Number(result.rows[0]?.value ?? 500);
    if (!Number.isInteger(value) || value < 0 || value > 2500) throw new Error('commission_bps configuration is invalid');
    return value;
  }

  async setCommissionBps(actorId: string, bps: number, reason: string): Promise<number> {
    if (!Number.isInteger(bps) || bps < 0 || bps > 2500) throw badRequest('Commission must be 0–2500 basis points');
    if (reason.trim().length < 8) throw badRequest('A documented reason is required');
    return this.db.transaction(async (tx: Queryable) => {
      await tx.query(
        `UPDATE platform_config SET value = $1::jsonb, version = version + 1,
           updated_by = $2, updated_at = now() WHERE key = 'commission_bps'`,
        [JSON.stringify(bps), actorId],
      );
      await adminAction(tx, {
        actorId, action: 'config.commission', targetType: 'platform_config',
        targetId: 'commission_bps', reason, outcome: `set to ${bps} bps`,
        metadata: { bps },
      });
      return bps;
    });
  }
}
