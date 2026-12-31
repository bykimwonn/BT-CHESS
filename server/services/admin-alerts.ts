import crypto from 'node:crypto';
import { env } from '../config/env.js';
import type { AppLogger } from './logger.js';
import type { Mailer } from './mailer.js';

/**
 * Operator alerts: "something is waiting for a person".
 *
 * These are the opposite of player email. A player message is worth retrying and
 * worth reporting when it fails; an operator alert is a nudge, so it is sent
 * best-effort and its failure is only ever a log line. Nothing a player does may
 * be blocked, slowed or failed because the operator's phone did not buzz.
 *
 * Privacy rule, enforced here rather than at each call site: an alert carries a
 * player name, what happened, an amount and a link. It never carries a National
 * ID image or number, a password, a session token, an email address or a phone
 * number. Field-level redaction below is the single place that decides this, so a
 * future caller cannot leak one by accident.
 *
 * Delivery, when a database is available, goes through a small outbox in
 * `admin_alert_queue`. The row is written *before* the mail is attempted, so an
 * alert cannot be lost when the host freezes the process the moment the HTTP
 * response ends: whatever is still `queued` is retried by the maintenance pass.
 */

export interface AdminAlertField {
  label: string;
  value: string | number | null | undefined;
}

export interface AdminAlert {
  subject: string;
  fields: AdminAlertField[];
  path?: string;
}

/**
 * Labels whose values never belong in an email. Matching is on the label, so a
 * caller only has to describe the field honestly. The short words are bounded so
 * "Shipping" is not treated as "PIN".
 */
const SENSITIVE_LABEL = /(national\s*id|id\s*number|document|photo|image|selfie|password|passcode|secret|\btoken\b|\bsession\b|\bcard\b|\bcvv\b|\bpin\b|\bemail\b|\bphone\b|mobile.number|account.number|iban)/i;

/**
 * Values that are obviously a credential, a document or a way to contact someone,
 * whatever the label says. An alert names a player by username; if an address or
 * a number reaches this list, it was a mistake upstream and it stops here.
 */
const SENSITIVE_VALUE: RegExp[] = [
  /eyJ[A-Za-z0-9_-]{10,}\./, // JWT
  /^data:image\//i,
  /^https?:\/\/\S+\.(jpe?g|png|webp|heic)(\?\S*)?$/i,
  /sb_(secret|publishable)_/,
  /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i, // an email address
  /^\+?\d[\d\s()-]{7,}\d$/, // a phone number, with or without separators
  /^\d{10,}$/, // long digit runs: ID and account numbers
];

export type AlertStore = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
};

export type AlertSink = { mailer: Pick<Mailer, 'send'>; log: AppLogger; db?: AlertStore };

let sink: AlertSink | null = null;

/** Called once when the application context is built. */
export function configureAdminAlerts(next: AlertSink): void {
  sink = next;
}

/** Tests use this to assert the wiring without a live mail server. */
export function resetAdminAlerts(): void {
  sink = null;
}

/** True when a value must not leave the server in an alert. */
export function isSensitiveAlertField(field: AdminAlertField): boolean {
  if (SENSITIVE_LABEL.test(field.label)) return true;
  const value = field.value === null || field.value === undefined ? '' : String(field.value);
  return SENSITIVE_VALUE.some((pattern) => pattern.test(value.trim()));
}

/** The subject and body as they would be sent, with sensitive fields dropped. */
export function renderAdminAlert(alert: AdminAlert): { subject: string; text: string; to: string } {
  const path = alert.path ?? '/admin';
  const link = `${env.publicOrigin.replace(/\/+$/, '')}${path}`;
  const kept = alert.fields
    .filter((field) => field.value !== null && field.value !== undefined && String(field.value).trim() !== '')
    .filter((field) => !isSensitiveAlertField(field));
  const lines = kept.map((field) => `${field.label}: ${String(field.value).trim()}`);
  return {
    subject: `[UniChess] ${alert.subject}`,
    text: [
      alert.subject,
      '',
      ...lines,
      '',
      `Open: ${link}`,
      '',
      'This is an automatic alert. It never contains identity documents, ID numbers, passwords or session tokens.',
    ].join('\n'),
    to: env.adminAlertEmail,
  };
}

/** How long a repeat of the same alert is folded into the one already sent. */
const DEDUPE_WINDOW = '5 minutes';
/** After this many transport failures the row is kept but no longer retried. */
const MAX_ATTEMPTS = 5;

/**
 * Fire and forget. The promise is returned for tests, but callers in the request
 * path deliberately do not await it: `void notifyAdminEmail(...)`.
 *
 * With a database the order is: write the row, then try to send. If the process
 * dies between the two, the row is still there for the drain to finish.
 */
export async function notifyAdminEmail(alert: AdminAlert): Promise<{ delivered: boolean; reason?: string }> {
  const current = sink;
  if (!current) return { delivered: false, reason: 'alerts are not configured' };

  let rendered: { subject: string; text: string; to: string };
  try {
    rendered = renderAdminAlert(alert);
  } catch (error) {
    current.log.warn({ subject: alert.subject, err: (error as Error).message }, 'admin alert could not be rendered');
    return { delivered: false, reason: (error as Error).message };
  }

  const queued = await enqueue(current, rendered);
  if (queued.duplicate) {
    // The same alert, word for word, went out minutes ago. Sending it again
    // teaches an operator to ignore the mailbox.
    return { delivered: false, reason: 'the same alert was sent in the last few minutes' };
  }
  const alertId = queued.id;

  try {
    const delivery = await current.mailer.send(rendered.to, rendered.subject, rendered.text);
    if (delivery.delivered) {
      await settle(current, alertId, 'sent');
    } else {
      current.log.warn({ subject: rendered.subject, reason: delivery.reason }, 'admin alert not delivered');
      await settle(current, alertId, 'failed', delivery.reason);
    }
    return delivery;
  } catch (error) {
    // A broken mail server must never surface to the player who caused the
    // alert, so the failure stops here — and the queue keeps the message.
    current.log.warn({ subject: alert.subject, err: (error as Error).message }, 'admin alert failed');
    await settle(current, alertId, 'failed', (error as Error).message);
    return { delivered: false, reason: (error as Error).message };
  }
}

/**
 * Write the pending row, unless the same alert was already sent moments ago.
 * `id` is null when there is no database to write to (tests, a CLI call).
 */
async function enqueue(
  current: AlertSink,
  rendered: { subject: string; text: string; to: string },
): Promise<{ id: string | null; duplicate: boolean }> {
  const db = current.db;
  if (!db) return { id: null, duplicate: false };
  try {
    const duplicate = await db.query(
      `SELECT 1 FROM admin_alert_queue
        WHERE subject = $1 AND body = $2 AND status IN ('queued', 'sent')
          AND created_at > now() - $3::interval
        LIMIT 1`,
      [rendered.subject, rendered.text, DEDUPE_WINDOW],
    );
    if (duplicate.rows.length) return { id: null, duplicate: true };
    const id = crypto.randomUUID();
    await db.query(
      `INSERT INTO admin_alert_queue (id, recipient, subject, body) VALUES ($1,$2,$3,$4)`,
      [id, rendered.to, rendered.subject, rendered.text],
    );
    return { id, duplicate: false };
  } catch (error) {
    // A schema that predates the outbox must not break a player's request; the
    // alert simply becomes as best-effort as it was before.
    current.log.warn({ subject: rendered.subject, err: (error as Error).message }, 'admin alert not queued');
    return { id: null, duplicate: false };
  }
}

/** Record the outcome of a send attempt without ever throwing at the caller. */
async function settle(current: AlertSink, alertId: string | null, outcome: 'sent' | 'failed', reason?: string): Promise<void> {
  if (!alertId || !current.db) return;
  try {
    if (outcome === 'sent') {
      await current.db.query(
        `UPDATE admin_alert_queue SET status = 'sent', sent_at = now(), attempts = attempts + 1 WHERE id = $1`,
        [alertId],
      );
      return;
    }
    await current.db.query(
      `UPDATE admin_alert_queue
          SET attempts = attempts + 1,
              last_error = $2,
              status = CASE WHEN attempts + 1 >= $3 THEN 'failed' ELSE 'queued' END
        WHERE id = $1`,
      [alertId, (reason ?? 'not delivered').slice(0, 500), MAX_ATTEMPTS],
    );
  } catch (error) {
    current.log.warn({ err: (error as Error).message }, 'admin alert queue could not be updated');
  }
}

/**
 * Retry what the request path could not finish.
 *
 * Called by the maintenance pass, so an alert written by a serverless request
 * that was frozen mid-SMTP still arrives a minute later.
 */
export async function drainAdminAlerts(limit = 10): Promise<{ sent: number; failed: number; remaining: number } | null> {
  const current = sink;
  if (!current?.db) return null;
  const db = current.db;
  let sent = 0;
  let failed = 0;
  try {
    const rows = await db.query(
      `SELECT id, recipient, subject, body FROM admin_alert_queue
        WHERE status = 'queued' AND attempts < $2
          AND created_at > now() - interval '3 days'
        ORDER BY created_at ASC LIMIT $1`,
      [limit, MAX_ATTEMPTS],
    );
    for (const row of rows.rows) {
      const id = String(row.id);
      try {
        const delivery = await current.mailer.send(String(row.recipient), String(row.subject), String(row.body));
        if (delivery.delivered) {
          sent += 1;
          await db.query(
            `UPDATE admin_alert_queue SET status = 'sent', sent_at = now(), attempts = attempts + 1 WHERE id = $1`,
            [id],
          );
        } else {
          failed += 1;
          await db.query(
            `UPDATE admin_alert_queue
                SET attempts = attempts + 1, last_error = $2,
                    status = CASE WHEN attempts + 1 >= $3 THEN 'failed' ELSE 'queued' END
              WHERE id = $1`,
            [id, (delivery.reason ?? 'not delivered').slice(0, 500), MAX_ATTEMPTS],
          );
        }
      } catch (error) {
        failed += 1;
        await db.query(
          `UPDATE admin_alert_queue
              SET attempts = attempts + 1, last_error = $2,
                  status = CASE WHEN attempts + 1 >= $3 THEN 'failed' ELSE 'queued' END
            WHERE id = $1`,
          [id, (error as Error).message.slice(0, 500), MAX_ATTEMPTS],
        );
      }
    }
  } catch (error) {
    current.log.warn({ err: (error as Error).message }, 'admin alert drain failed');
    return null;
  }
  const remaining = await queueCounts(db);
  return { sent, failed, remaining };
}

/** What the operator screen shows above the test button. */
export async function adminAlertQueueStatus(): Promise<{ queued: number; failed: number; lastSentAt: string | null }> {
  const current = sink;
  if (!current?.db) return { queued: 0, failed: 0, lastSentAt: null };
  try {
    const counts = await current.db.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'queued')::int AS queued,
              COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
              MAX(sent_at) AS last_sent_at
         FROM admin_alert_queue`,
    );
    const row = counts.rows[0] ?? {};
    return {
      queued: Number(row.queued ?? 0),
      failed: Number(row.failed ?? 0),
      lastSentAt: row.last_sent_at ? new Date(String(row.last_sent_at)).toISOString() : null,
    };
  } catch {
    return { queued: 0, failed: 0, lastSentAt: null };
  }
}

async function queueCounts(db: AlertStore): Promise<number> {
  try {
    const result = await db.query(
      `SELECT COUNT(*)::int AS n FROM admin_alert_queue WHERE status = 'queued' AND attempts < $1`,
      [MAX_ATTEMPTS],
    );
    return Number(result.rows[0]?.n ?? 0);
  } catch {
    return 0;
  }
}

/**
 * The player name for an alert. Only the username is ever shown: the address a
 * person registered with is not an operator's business in an email.
 */
export async function playerName(db: AlertStore, userId: string | null): Promise<string> {
  if (!userId) return 'guest';
  const result = await db.query('SELECT username FROM users WHERE id = $1', [userId]);
  return String(result.rows[0]?.username ?? 'unknown player');
}
