import { env } from '../config/env.js';
import type { AppLogger } from './logger.js';
import type { Mailer } from './mailer.js';

const PRIVATE_FIELD = /\b(?:national\s?id|id\s?number|password|session\s?token|photo|image\s?bytes)\b/i;

/** Render only short, non-sensitive operator context; never accept secrets in alert copy. */
export function adminAlertText(subject: string, lines: string[], path = '/admin'): string {
  const safePath = /^\/admin(?:[/?#][a-z0-9/_?=&-]*)?$/i.test(path) ? path : '/admin';
  const safeLines = lines
    .filter((line) => !PRIVATE_FIELD.test(line))
    .map((line) => line.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 240))
    .filter(Boolean);
  return [subject.slice(0, 120), '', ...safeLines.map((line) => `• ${line}`), '', `Review safely: https://btchess.vercel.app${safePath}`].join('\n');
}

/** Non-blocking admin notification. Delivery failure never affects the player action. */
export function notifyAdminEmail(mailer: Pick<Mailer, 'send'>, log: AppLogger, subject: string, lines: string[], path = '/admin'): void {
  const text = adminAlertText(subject, lines, path);
  void Promise.resolve().then(() => mailer.send(env.adminAlertEmail, subject.slice(0, 120), text))
    .catch((error: unknown) => log.warn({ err: error instanceof Error ? error.message : 'unknown error' }, 'admin alert email was not delivered'));
}
