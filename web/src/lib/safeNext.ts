/**
 * Sign-in must never strand a player on a page they cannot use, and `next` comes
 * from a URL that anyone can craft. Two rules:
 *
 * 1. Only same-origin relative paths are honoured. `//evil.example`, `https://…`
 *    and backslash tricks are all dropped in favour of the fallback.
 * 2. A path that needs a role the signed-in account does not have falls back to
 *    the fallback page — being sent to `/admin` and told "Administrator access
 *    required" straight after a successful login reads as a broken sign-in.
 */

const FALLBACK = '/play';

export function isSafeNextPath(value: string | null | undefined): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false;
  if (!value.startsWith('/')) return false;
  // Protocol-relative ("//host") and backslash variants ("/\\host") escape the origin.
  if (value.startsWith('//') || value.includes('\\')) return false;
  // Control characters and whitespace have no business in an internal path.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  // Signing in again to reach sign-in is a loop.
  if (value === '/auth' || value.startsWith('/auth?') || value.startsWith('/auth#')) return false;
  return true;
}

export function safeNextPath(value: string | null | undefined, fallback = FALLBACK): string {
  return isSafeNextPath(value) ? value : fallback;
}

export interface LandingUser {
  role?: string | null;
}

/**
 * Where a freshly authenticated account should land: the validated `next` when
 * the account may actually open it, otherwise the dashboard.
 */
export function landingPath(
  next: string | null | undefined,
  user: LandingUser | null | undefined,
  fallback = FALLBACK,
): string {
  const target = safeNextPath(next, fallback);
  if (target === fallback) return fallback;
  // A signed-in player who lands on "/＂ is sent to /play by the landing page itself,
  // but that should never be the success page: the fallback is the play screen.
  // Compare on the path only; "/admin?tab=users" and "/admin/queue" are both admin.
  const path = target.split(/[?#]/)[0].replace(/\/+$/, '') || '/';
  const role = user?.role ?? null;
  if ((path === '/admin' || path.startsWith('/admin/')) && role !== 'admin') return fallback;
  if ((path === '/agent' || path.startsWith('/agent/')) && role !== 'agent' && role !== 'admin') return fallback;
  return target;
}
