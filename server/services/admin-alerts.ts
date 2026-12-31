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
 * caller only has to describe the field honestly.
 */
const SENSITIVE_LABEL = /(national\s*id|id\s*number|document|photo|image|selfie|password|passcode|secret|token|session|card|cvv|pin|email|phone|mobile.number|account.number|iban)/i;

/** Values that are obviously a credential or a document, whatever the label. */
const SENSITIVE_VALUE: RegExp[] = [
  /eyJ[A-Za-z0-9_-]{10,}\./, // JWT
  /^data:image\//i,
  /^https?:\/\/\S+\.(jpe?g|png|webp|heic)(\?\S*)?$/i,
  /sb_(secret|publishable)_/,
  /^\d{10,}$/, // long digit runs: ID and account numbers
];

export type AlertSink = { mailer: Pick<Mailer, 'send'>; log: AppLogger };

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

/**
 * Fire and forget. The promise is returned for tests, but callers in the request
 * path deliberately do not await it: `void notifyAdminEmail(...)`.
 */
export async function notifyAdminEmail(alert: AdminAlert): Promise<{ delivered: boolean; reason?: string }> {
  const current = sink;
  if (!current) return { delivered: false, reason: 'alerts are not configured' };
  try {
    const rendered = renderAdminAlert(alert);
    const delivery = await current.mailer.send(rendered.to, rendered.subject, rendered.text);
    if (!delivery.delivered) {
      current.log.warn({ subject: rendered.subject, reason: delivery.reason }, 'admin alert not delivered');
    }
    return delivery;
  } catch (error) {
    // A broken mail server must never surface to the player who caused the
    // alert, so the failure stops here.
    current.log.warn({ subject: alert.subject, err: (error as Error).message }, 'admin alert failed');
    return { delivered: false, reason: (error as Error).message };
  }
}

/**
 * The player name for an alert. Only the username is ever shown: the address a
 * person registered with is not an operator's business in an email.
 */
export async function playerName(db: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> }, userId: string | null): Promise<string> {
  if (!userId) return 'guest';
  const result = await db.query('SELECT username FROM users WHERE id = $1', [userId]);
  return String(result.rows[0]?.username ?? 'unknown player');
}
