import type { Database, Queryable, Row } from '../db/client.js';
import { badRequest, forbidden, notFound } from '../services/errors.js';
import type {
  PlayerSearchResult, PresenceState, SearchPrivacySettings,
} from '../../shared/matchmaking.js';

/**
 * Finding another player, and deciding who is allowed to find you.
 *
 * Player search is the one place where one account can learn about another
 * without a game existing, so it is deliberately narrow:
 *
 * - it is signed-in only, so the user list cannot be scraped by a visitor;
 * - it returns four fields and no more — never an id, email, wallet, rating
 *   history or exact last-seen time;
 * - presence is coarse (`online` / `recent` / `hidden`), and a player who hides
 *   it is not distinguishable from one who is simply not here;
 * - anyone who blocked the viewer, or whom the viewer blocked, is absent.
 *
 * Blocks are one-directional: A blocking B stops B from finding or challenging A
 * without telling B why, which is the only version of blocking that does not
 * turn into a notification of its own.
 */

/** A session seen this recently counts as online. */
const ONLINE_WITHIN_MS = 3 * 60_000;

/** `%` and `_` are characters in a username, not wildcards in a query. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

export class PlayerDirectoryService {
  constructor(private readonly db: Database) {}

  async privacy(userId: string): Promise<SearchPrivacySettings> {
    const result = await this.db.query<Row>(
      'SELECT hide_online_status, allow_direct_challenges FROM profiles WHERE user_id = $1',
      [userId],
    );
    const row = result.rows[0];
    return {
      hideOnlineStatus: row ? Boolean(row.hide_online_status) : false,
      allowDirectChallenges: row ? row.allow_direct_challenges !== false : true,
    };
  }

  async setPrivacy(userId: string, patch: Partial<SearchPrivacySettings>): Promise<SearchPrivacySettings> {
    const assignments: string[] = [];
    const params: unknown[] = [userId];
    if (patch.hideOnlineStatus !== undefined) {
      params.push(patch.hideOnlineStatus);
      assignments.push(`hide_online_status = $${params.length}`);
    }
    if (patch.allowDirectChallenges !== undefined) {
      params.push(patch.allowDirectChallenges);
      assignments.push(`allow_direct_challenges = $${params.length}`);
    }
    if (assignments.length) {
      await this.db.query(
        `UPDATE profiles SET ${assignments.join(', ')}, updated_at = now() WHERE user_id = $1`,
        params,
      );
    }
    return this.privacy(userId);
  }

  /**
   * Search by username.
   *
   * Prefix matches come first because that is what a player means when they type
   * the first letters of a name they already know; the rest is a contains match
   * so a half-remembered name still works. `ESCAPE '\'` makes `%` and `_` literal,
   * which matters: `_` alone would otherwise match every account.
   */
  async search(viewerId: string, rawQuery: string, limit = 10): Promise<PlayerSearchResult[]> {
    const query = rawQuery.trim().toLowerCase();
    if (query.length < 2) throw badRequest('Type at least two characters to search');
    const capped = Math.min(Math.max(Math.trunc(limit), 1), 10);
    const pattern = `%${escapeLike(query)}%`;
    const prefix = `${escapeLike(query)}%`;
    const result = await this.db.query<Row>(`
      SELECT u.username, p.display_name, p.rating, p.hide_online_status,
             (SELECT max(s.last_seen_at) FROM auth_sessions s
               WHERE s.user_id = u.id AND s.revoked_at IS NULL) AS last_seen
        FROM users u
        JOIN profiles p ON p.user_id = u.id
       WHERE u.status = 'active'
         AND u.id <> $1
         AND (u.needs_username IS NOT TRUE)
         AND lower(u.username) LIKE $2 ESCAPE '\\'
         AND NOT EXISTS (
           SELECT 1 FROM user_blocks b
            WHERE (b.blocker_id = u.id AND b.blocked_id = $1)
               OR (b.blocker_id = $1 AND b.blocked_id = u.id)
         )
       ORDER BY (lower(u.username) LIKE $3 ESCAPE '\\') DESC, u.username ASC
       LIMIT $4`,
      [viewerId, pattern, prefix, capped],
    );
    return result.rows.map((row) => ({
      username: String(row.username),
      displayName: String(row.display_name ?? row.username),
      rating: Number(row.rating ?? 1200),
      presence: presenceOf(row.last_seen, Boolean(row.hide_online_status)),
    }));
  }

  async blocked(userId: string): Promise<string[]> {
    const result = await this.db.query<Row>(`
      SELECT u.username FROM user_blocks b
        JOIN users u ON u.id = b.blocked_id
       WHERE b.blocker_id = $1
       ORDER BY b.created_at DESC`, [userId]);
    return result.rows.map((row) => String(row.username));
  }

  async block(userId: string, username: string): Promise<{ username: string }> {
    const target = await this.findUser(username);
    if (target.id === userId) throw badRequest('You cannot block yourself');
    await this.db.query(
      `INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1,$2)
       ON CONFLICT (blocker_id, blocked_id) DO NOTHING`,
      [userId, target.id],
    );
    return { username: target.username };
  }

  async unblock(userId: string, username: string): Promise<{ username: string }> {
    const target = await this.findUser(username);
    await this.db.query(
      'DELETE FROM user_blocks WHERE blocker_id = $1 AND blocked_id = $2',
      [userId, target.id],
    );
    return { username: target.username };
  }

  private async findUser(username: string): Promise<{ id: string; username: string }> {
    const result = await this.db.query<Row>(
      'SELECT id, username FROM users WHERE lower(username) = lower($1)', [username.trim()],
    );
    if (!result.rows.length) throw notFound('Player not found');
    return { id: String(result.rows[0].id), username: String(result.rows[0].username) };
  }

  /**
   * True when either side has blocked the other.
   *
   * `queryable` exists because the embedded database has a single connection: a
   * read on `this.db` from inside an open transaction deadlocks against it. A
   * caller already in a transaction must pass that transaction.
   */
  async blockedBetween(a: string, b: string, queryable: Queryable = this.db): Promise<boolean> {
    const result = await queryable.query<Row>(
      `SELECT 1 FROM user_blocks
        WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)
        LIMIT 1`, [a, b],
    );
    return result.rows.length > 0;
  }

  /**
   * Whether `challengerId` may send a direct challenge to `targetId`.
   *
   * The refusal message is the same for a block, an opt-out and a closed account,
   * because a distinguishable message turns blocking into a way of telling
   * someone they have been blocked.
   */
  async assertCanChallenge(challengerId: string, targetId: string): Promise<void> {
    if (challengerId === targetId) throw badRequest('You cannot challenge yourself');
    const target = await this.db.query<Row>(
      `SELECT u.status, p.allow_direct_challenges
         FROM users u JOIN profiles p ON p.user_id = u.id
        WHERE u.id = $1`, [targetId],
    );
    const row = target.rows[0];
    if (!row || row.status !== 'active') throw forbidden('This player cannot be challenged right now');
    const blocked = await this.blockedBetween(challengerId, targetId);
    if (blocked) throw forbidden('This player cannot be challenged right now');
    if (row.allow_direct_challenges === false) throw forbidden('This player is not accepting direct challenges right now');
  }

  /** Whether the target accepts direct challenges at all (used by the search UI copy). */
  async acceptsDirect(targetId: string): Promise<boolean> {
    const result = await this.db.query<Row>(
      'SELECT allow_direct_challenges FROM profiles WHERE user_id = $1', [targetId],
    );
    return result.rows[0] ? result.rows[0].allow_direct_challenges !== false : true;
  }
}

/** Coarse presence. An exact timestamp is never sent to another player. */
export function presenceOf(lastSeen: unknown, hidden: boolean): PresenceState {
  if (hidden) return 'hidden';
  if (!lastSeen) return 'recent';
  const seen = new Date(String(lastSeen)).getTime();
  if (!Number.isFinite(seen)) return 'recent';
  return Date.now() - seen <= ONLINE_WITHIN_MS ? 'online' : 'recent';
}
