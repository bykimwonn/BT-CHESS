import { z } from 'zod';
import type { Database, Row } from '../db/client.js';
import type { AppLogger } from '../services/logger.js';
import { audit, notify } from '../services/audit.js';
import { notifyAdminEmail, playerName } from '../services/admin-alerts.js';
import { uuid } from '../services/ids.js';

const CATEGORIES = ['account', 'game', 'feature', 'fair-play', 'other'] as const;

export const supportTicketSchema = z.object({
  category: z.enum(CATEGORIES),
  email: z.string().trim().email().max(200),
  message: z.string().trim().min(20).max(4000),
  page: z.string().trim().max(200).optional(),
  diagnostics: z.object({
    userAgent: z.string().trim().max(400).optional(),
    viewport: z.string().trim().max(40).optional(),
    latencyMs: z.number().int().min(0).max(600_000).optional(),
    appVersion: z.string().trim().max(40).optional(),
    route: z.string().trim().max(200).optional(),
    username: z.string().trim().max(40).optional(),
  }).default({}),
});

export interface SupportTicketView {
  id: string;
  reference: string;
  email: string;
  category: string;
  message: string;
  page: string | null;
  status: string;
  createdAt: string;
  username: string | null;
  diagnostics: Record<string, unknown>;
}

/**
 * Support requests are stored, not just emailed: a message without the browser,
 * route and latency context costs a round trip of follow-up questions. The
 * reference lets the player quote one code instead of re-describing the bug.
 */
export class SupportService {
  constructor(private readonly db: Database, private readonly log: AppLogger) {}

  private reference(): string {
    // UUID-derived, unambiguous alphabet (no 0/O/1/I), 6 characters.
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let raw = '';
    for (const byte of Buffer.from(uuid().replaceAll('-', ''), 'hex')) raw += alphabet[byte % alphabet.length];
    return `RS-${raw.slice(0, 6)}`;
  }

  async create(userId: string | null, input: unknown): Promise<{ reference: string; createdAt: string }> {
    const data = supportTicketSchema.parse(input);
    const id = uuid();
    const reference = this.reference();
    await this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO support_tickets (id, reference, user_id, email, category, message, page, diagnostics)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
        [id, reference, userId, data.email, data.category, data.message, data.page ?? null,
          JSON.stringify(data.diagnostics ?? {})],
      );
      await audit(tx, 'support.ticket_created', 'support_ticket', id, {
        category: data.category, page: data.page ?? null, authenticated: Boolean(userId),
      }, userId ? { type: 'user' as const, id: userId } : { type: 'system' as const, id: null });
      if (userId) {
        await notify(tx, userId, {
          type: 'support',
          title: `Support request ${reference} received`,
          body: 'We recorded your message with diagnostics. Expect a reply within 24 hours.',
          link: '/support',
        });
      }
    });
    this.log.info({ reference, category: data.category, authenticated: Boolean(userId) }, 'support ticket created');
    // The player's message is read in the admin queue. The alert carries the
    // ticket reference and the category only: a message can contain anything.
    void notifyAdminEmail({
      subject: 'A support message arrived',
      fields: [
        { label: 'Player', value: await playerName(this.db, userId) },
        { label: 'Action', value: 'Sent a support message' },
        { label: 'Category', value: data.category },
        { label: 'Ticket', value: reference },
      ],
      path: '/admin',
    });
    const created = await this.db.query<Row>('SELECT created_at FROM support_tickets WHERE id = $1', [id]);
    return { reference, createdAt: created.rows[0]?.created_at ? String(created.rows[0].created_at) : new Date().toISOString() };
  }

  async list(limit = 50): Promise<SupportTicketView[]> {
    const result = await this.db.query<Row>(
      `SELECT s.*, u.username FROM support_tickets s
       LEFT JOIN users u ON u.id = s.user_id
       ORDER BY s.created_at DESC LIMIT $1`, [Math.min(limit, 200)]);
    return result.rows.map((row) => ({
      id: String(row.id),
      reference: String(row.reference),
      email: String(row.email),
      category: String(row.category),
      message: String(row.message),
      page: row.page ? String(row.page) : null,
      status: String(row.status),
      createdAt: String(row.created_at),
      username: row.username ? String(row.username) : null,
      diagnostics: (row.diagnostics ?? {}) as Record<string, unknown>,
    }));
  }
}
