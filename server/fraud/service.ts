/**
 * Fraud and anti-smurf signals.
 *
 * This layer never decides guilt. It collects what the platform can actually
 * observe, scores it, and files a card for a person to read:
 *
 *   low     — recorded, nothing else happens
 *   medium  — queued for review
 *   high    — queued for review, and prize money is held meanwhile
 *
 * A shared IP address on its own is not evidence: clubs, cafés, campuses and
 * families share addresses. It only counts alongside something else.
 */
import type { Database, Row } from '../db/client.js';
import type { AppLogger } from '../services/logger.js';
import { audit, notify } from '../services/audit.js';
import { badRequest, notFound } from '../services/errors.js';
import { uuid } from '../services/ids.js';
import type { TournamentMoneyService } from '../tournament/money.js';

export type FraudConfidence = 'low' | 'medium' | 'high';
export type FraudDecision = 'approve-release' | 'disqualify' | 'dismiss';

export interface FraudEvidence {
  sharedIpGroups: Array<{ users: string[]; sessions: number }>;
  sharedDevicePairs: string[][];
  sharedPayouts: Array<{ users: string[]; number: string }>;
  newAccounts: string[];
  similarEmails: string[][];
  repeatOpponents: Array<{ users: string[]; meetings: number }>;
  shortResignations: string[];
}

export interface ScoredFlag {
  userId: string;
  score: number;
  confidence: FraudConfidence;
  categories: string[];
  explanation: string;
  evidence: FraudEvidence;
}

/** Gmail dots and plus tags are cosmetic, so they are removed before comparing. */
export function emailKey(email: string): string {
  const [local, domain] = String(email ?? '').toLowerCase().split('@');
  if (!local || !domain) return String(email ?? '').toLowerCase();
  if (domain !== 'gmail.com' && domain !== 'googlemail.com') return `${local}@${domain}`;
  return `${local.split('+')[0].replace(/\./g, '')}@gmail.com`;
}

export function confidenceFor(score: number, strongCorroboration: boolean): FraudConfidence {
  if (score >= 60 && strongCorroboration) return 'high';
  if (score >= 30) return 'medium';
  return 'low';
}

export class FraudService {
  constructor(
    private readonly db: Database,
    private readonly money: TournamentMoneyService,
    private readonly log: AppLogger,
  ) {}

  /** Collect and score, then store one card per flagged account. */
  async scanTournament(tournamentId: string, actorId: string | null): Promise<{ created: number; flags: ScoredFlag[] }> {
    const tournament = await this.db.query<Row>('SELECT id, name, is_sponsored FROM tournaments WHERE id = $1', [tournamentId]);
    if (!tournament.rows.length) throw notFound('Tournament not found');
    const entrants = await this.db.query<Row>(`
      SELECT te.user_id, u.username, u.email, u.created_at
        FROM tournament_entries te JOIN users u ON u.id = te.user_id
       WHERE te.tournament_id = $1 AND te.status = 'active'`, [tournamentId]);
    const users = entrants.rows.map((row) => ({
      id: String(row.user_id),
      username: String(row.username),
      email: String(row.email),
      createdAt: new Date(String(row.created_at)),
    }));
    if (users.length < 2) return { created: 0, flags: [] };
    const ids = users.map((user) => user.id);

    const sessions = await this.db.query<Row>(`
      SELECT user_id, ip_hash, user_agent FROM auth_sessions
       WHERE user_id = ANY($1::uuid[]) AND revoked_at IS NULL AND ip_hash IS NOT NULL`, [ids]);
    const byIp = new Map<string, Set<string>>();
    const byDevice = new Map<string, Set<string>>();
    for (const row of sessions.rows) {
      const ip = String(row.ip_hash);
      const device = `${row.ip_hash}|${row.user_agent ?? ''}`;
      if (!byIp.has(ip)) byIp.set(ip, new Set());
      byIp.get(ip)!.add(String(row.user_id));
      if (!byDevice.has(device)) byDevice.set(device, new Set());
      byDevice.get(device)!.add(String(row.user_id));
    }
    const sharedIpGroups = [...byIp.entries()]
      .filter(([, members]) => members.size > 1)
      .map(([ip, members]) => ({ users: [...members], sessions: sessions.rows.filter((row) => String(row.ip_hash) === ip).length }));
    const sharedDevicePairs = [...byDevice.values()].filter((members) => members.size > 1).map((members) => [...members]);

    const payouts = await this.db.query<Row>(`
      SELECT DISTINCT user_id, mobile_money_number FROM (
        SELECT user_id, mobile_money_number FROM deposit_requests WHERE user_id = ANY($1::uuid[])
        UNION ALL
        SELECT user_id, mobile_money_number FROM withdrawal_requests WHERE user_id = ANY($1::uuid[])
      ) rows`, [ids]);
    const byNumber = new Map<string, Set<string>>();
    for (const row of payouts.rows) {
      const number = String(row.mobile_money_number);
      if (!byNumber.has(number)) byNumber.set(number, new Set());
      byNumber.get(number)!.add(String(row.user_id));
    }
    const sharedPayouts = [...byNumber.entries()]
      .filter(([, members]) => members.size > 1)
      .map(([number, members]) => ({ users: [...members], number }));

    const now = Date.now();
    const newAccounts = users
      .filter((user) => (now - user.createdAt.getTime()) / 86_400_000 <= 14)
      .map((user) => user.id);

    const byEmail = new Map<string, Set<string>>();
    for (const user of users) {
      const key = emailKey(user.email);
      if (!byEmail.has(key)) byEmail.set(key, new Set());
      byEmail.get(key)!.add(user.id);
    }
    const similarEmails = [...byEmail.values()].filter((members) => members.size > 1).map((members) => [...members]);

    const meetings = await this.db.query<Row>(`
      SELECT white_id, black_id, COUNT(*)::int AS n FROM tournament_pairings
       WHERE tournament_id = $1 GROUP BY white_id, black_id HAVING COUNT(*) > 1`, [tournamentId]);
    const repeatOpponents = meetings.rows.map((row) => ({
      users: [String(row.white_id), String(row.black_id)], meetings: Number(row.n),
    }));

    const shortResignations = await this.db.query<Row>(`
      SELECT g.id, g.white_id, g.black_id, COUNT(m.id)::int AS plies
        FROM games g JOIN tournament_pairings tp ON tp.game_id = g.id
        LEFT JOIN moves m ON m.game_id = g.id
       WHERE tp.tournament_id = $1 AND g.termination = 'resign'
       GROUP BY g.id, g.white_id, g.black_id
      HAVING COUNT(m.id) <= 8`, [tournamentId]);
    const shortResignationGames = shortResignations.rows.map((row) => String(row.id));

    const evidence: FraudEvidence = {
      sharedIpGroups, sharedDevicePairs, sharedPayouts, newAccounts, similarEmails, repeatOpponents,
      shortResignations: shortResignationGames,
    };

    const flags: ScoredFlag[] = [];
    for (const user of users) {
      const categories: string[] = [];
      let score = 0;
      let strong = false;
      const ipGroup = sharedIpGroups.find((group) => group.users.includes(user.id));
      const deviceGroup = sharedDevicePairs.find((group) => group.includes(user.id));
      const payoutGroup = sharedPayouts.find((group) => group.users.includes(user.id));
      const emailGroup = similarEmails.find((group) => group.includes(user.id));
      const repeat = repeatOpponents.find((group) => group.users.includes(user.id));
      const shortLosses = shortResignations.rows.filter((row) =>
        String(row.white_id) === user.id || String(row.black_id) === user.id);

      if (payoutGroup) { score += 30; categories.push('same payout destination'); strong = true; }
      if (ipGroup && deviceGroup) { score += 25; categories.push('same network and browser'); strong = true; }
      else if (ipGroup) { score += 10; categories.push('same network'); }
      if (emailGroup) { score += 20; categories.push('similar email address'); strong = true; }
      if (repeat) { score += 10; categories.push('repeated opponent'); }
      if (shortLosses.length >= 2) { score += 15; categories.push('repeated short resignations'); strong = true; }
      if (newAccounts.includes(user.id)) { score += 10; categories.push('new account'); }

      if (!categories.length) continue;
      const confidence = confidenceFor(score, strong);
      const explanation = [
        `${user.username} shares ${categories.join(', ')} with other entrants in ${String(tournament.rows[0].name)}.`,
        shortLosses.length ? `${shortLosses.length} game(s) resigned inside eight moves.` : '',
        'This is a pattern to look at, not a finding of guilt.',
      ].filter(Boolean).join(' ');
      flags.push({ userId: user.id, score, confidence, categories, explanation, evidence });
    }

    let created = 0;
    for (const flag of flags) {
      // One card per player per tournament. A decision that has already been made
      // stands: a re-scan must not quietly reopen it, or an administrator would be
      // asked the same question twice and could answer it two different ways.
      const existing = await this.db.query<Row>(
        `SELECT id FROM fraud_flags WHERE tournament_id = $1 AND user_id = $2 LIMIT 1`,
        [tournamentId, flag.userId],
      );
      if (existing.rows.length) continue;
      await this.db.query(
        `INSERT INTO fraud_flags (id, tournament_id, user_id, confidence, score, categories, evidence, explanation)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8)`,
        [uuid(), tournamentId, flag.userId, flag.confidence, flag.score,
          JSON.stringify(flag.categories), JSON.stringify(flag.evidence), flag.explanation],
      );
      created += 1;
      if (flag.confidence === 'high') {
        // Money waits while a person reads the card, but play is untouched.
        const prizes = await this.db.query<Row>(
          `SELECT id FROM tournament_prizes
            WHERE tournament_id = $1 AND user_id = $2 AND status IN ('pending','eligible')`,
          [tournamentId, flag.userId],
        );
        for (const prize of prizes.rows) {
          await this.money.holdPrize(actorId ?? '', String(prize.id), 'Held while a fraud review is open');
        }
      }
    }
    if (created) {
      await audit(this.db, 'fraud.scan', 'tournament', tournamentId, { created }, actorId
        ? { type: 'user', id: actorId } : { type: 'system', id: null });
      this.log.info({ tournamentId, created }, 'fraud scan filed cards');
    }
    return { created, flags };
  }

  async list(status?: string): Promise<Row[]> {
    const params: unknown[] = [];
    let clause = '';
    if (status) { params.push(status); clause = 'AND f.status = $1'; }
    const result = await this.db.query<Row>(`
      SELECT f.*, u.username, t.name AS tournament_name
        FROM fraud_flags f
        JOIN users u ON u.id = f.user_id
        JOIN tournaments t ON t.id = f.tournament_id
       WHERE 1 = 1 ${clause}
       ORDER BY CASE f.confidence WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, f.created_at DESC
       LIMIT 200`, params);
    return result.rows;
  }

  /**
   * An administrator reads the card. Releasing puts held prize money back on
   * track; disqualifying hands it to the next eligible finisher; dismissing
   * records that the pattern had an innocent explanation.
   */
  async decide(actorId: string, flagId: string, decision: FraudDecision, reason: string): Promise<Row> {
    if (!reason || reason.trim().length < 8) throw badRequest('A decision needs a written reason');
    const flag = await this.db.query<Row>('SELECT * FROM fraud_flags WHERE id = $1', [flagId]);
    if (!flag.rows.length) throw notFound('Flag not found');
    const row = flag.rows[0];
    if (String(row.status) !== 'open') throw badRequest('This flag has already been decided');
    const tournamentId = String(row.tournament_id);
    const userId = String(row.user_id);

    const status = decision === 'approve-release' ? 'released' : decision === 'disqualify' ? 'disqualified' : 'dismissed';
    await this.db.query(
      `UPDATE fraud_flags SET status = $2, decision_reason = $3, decided_by = $4, decided_at = now() WHERE id = $1`,
      [flagId, status, reason, actorId],
    );

    if (decision === 'approve-release') {
      const held = await this.db.query<Row>(
        `SELECT id FROM tournament_prizes WHERE tournament_id = $1 AND user_id = $2 AND status = 'pending_fair_play'`,
        [tournamentId, userId],
      );
      for (const prize of held.rows) {
        await this.money.markEligible(actorId, String(prize.id), 'Fraud review released the hold');
      }
    }

    if (decision === 'disqualify') {
      const held = await this.db.query<Row>(
        `SELECT id FROM tournament_prizes
          WHERE tournament_id = $1 AND user_id = $2 AND status IN ('pending','eligible','pending_fair_play')`,
        [tournamentId, userId],
      );
      // The prize moves down the standings, never into the platform's pocket.
      const standings = await this.db.query<Row>(
        `SELECT te.user_id FROM tournament_entries te
          WHERE te.tournament_id = $1 ORDER BY te.points DESC, te.joined_at ASC`, [tournamentId],
      );
      const remaining = standings.rows.map((entry) => String(entry.user_id))
        .filter((id) => id !== userId && !held.rows.some((prize) => String(prize.id) === id));
      for (const prize of held.rows) {
        const next = remaining.shift();
        await this.money.disqualifyPrize(actorId, String(prize.id), reason,
          next ? { userId: next, fairPlayRestricted: false } : undefined);
      }
      await notify(this.db, userId, {
        type: 'fraud_disqualified',
        title: 'Tournament result changed',
        body: `An administrator reviewed your entry: ${reason}`,
        link: `/tournaments/${tournamentId}`,
      });
    }

    await audit(this.db, 'fraud.decision', 'fraud_flag', flagId, { decision, reason }, { type: 'user', id: actorId });
    const updated = await this.db.query<Row>('SELECT * FROM fraud_flags WHERE id = $1', [flagId]);
    return updated.rows[0];
  }
}
