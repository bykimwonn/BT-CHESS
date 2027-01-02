import { recordFailure, recordLatency } from './connection';

/**
 * Retry policy for read queries that must not flash an error on a transient
 * serverless 500/network blip (the ladder and game history after login were
 * the live offenders). Two retries with backoff, and never for a 4xx — a
 * refused request stays refused, fast. Spread into the query options:
 * `useQuery({ ..., ...transientReadRetry })`.
 */
export const transientReadRetry = {
  retry: (failureCount: number, error: Error): boolean =>
    failureCount < 2 && !(error instanceof ApiError && error.status >= 400 && error.status < 500),
  retryDelay: (attemptIndex: number): number => Math.min(400 * 2 ** attemptIndex, 2_000),
} as const;

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly detail?: unknown,
    /** Per-field messages from the server, keyed by request field name. */
    public readonly fields?: Record<string, string>,
  ) { super(message); this.name = 'ApiError'; }
}

/**
 * A request that never got an answer: the network dropped, the phone changed
 * towers, the tab was backgrounded mid-flight. It is a *different thing* from a
 * server saying no, and the UI treats it that way — the board stays exactly where
 * it is and the signal bars say what happened.
 */
export class NetworkError extends Error {
  constructor(message = NETWORK_MESSAGE, public readonly cause?: unknown) {
    super(message);
    this.name = 'NetworkError';
  }
}

/** The one sentence a player ever sees for a network failure. */
export const NETWORK_MESSAGE = 'We could not reach UniChess. Check your connection and we will try again.';
export const TIMEOUT_MESSAGE = 'That took too long, so we stopped waiting. Try again.';

/** Raw strings browsers and proxies produce for a network failure. */
const RAW_NETWORK = /failed to fetch|load failed|networkerror|network error|fetch failed|connection (reset|refused|closed)|err_(connection|network|internet|name_not_resolved|address_unreachable)/i;

export function isAbortError(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { name?: string }).name === 'AbortError';
}

/**
 * Did this come from the network rather than from the server? Browsers only ever
 * throw a bare `TypeError` for a failed fetch, which is why the message has to be
 * sniffed rather than typed.
 */
export function isNetworkError(error: unknown): boolean {
  if (error instanceof NetworkError) return true;
  if (isAbortError(error)) return false;
  if (!(error instanceof Error)) return false;
  if (error.name === 'NetworkError') return true;
  return RAW_NETWORK.test(error.message);
}

/**
 * Strip anything a player must never read. Used as the last gate before a string
 * reaches a banner, a toast or a title attribute: whatever the caller passed,
 * what comes out is a sentence.
 */
export function sanitizeMessage(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return 'Something went wrong. Please try again.';
  if (RAW_NETWORK.test(trimmed) || /\b(TypeError|undefined|NaN|\[object Object\])\b/.test(trimmed)) return NETWORK_MESSAGE;
  return trimmed;
}

/**
 * The API lives behind the same origin by default: Vercel (or Express in
 * production) proxies /api, so cookies stay first-party and no CORS round trip
 * happens. Setting VITE_API_URL points the client straight at another origin
 * (a Render service during the split test) without changing any call site.
 */
function normaliseBase(raw: string | undefined): string {
  if (!raw) return '';
  try {
    const base = typeof window === 'undefined' ? undefined : window.location.origin;
    const url = new URL(raw, base);
    if (url.pathname === '/' || url.pathname === '') return url.origin;
    return url.toString().replace(/\/+$/, '');
  } catch { return ''; }
}

export const API_BASE = normaliseBase(import.meta.env.VITE_API_URL);
export const API_PREFIX = API_BASE ? `${API_BASE}/api` : '/api';

/**
 * Socket.IO is optional: nothing in the client requires it, because every live
 * view polls over HTTP. When VITE_SOCKET_URL is configured a socket-aware client
 * can connect to it; when it is not, we stay on polling instead of failing.
 */
export function socketOrigin(): string | null {
  const raw = import.meta.env.VITE_SOCKET_URL;
  if (!raw) return null;
  try {
    const base = typeof window === 'undefined' ? undefined : window.location.origin;
    return new URL(raw, base).origin;
  } catch { return null; }
}

export function cookie(name: string): string {
  const prefix = `${name}=`;
  for (const part of document.cookie.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) return decodeURIComponent(trimmed.slice(prefix.length));
  }
  return '';
}

export interface ApiOptions extends Omit<RequestInit, 'body'> {
  body?: unknown;
  raw?: boolean;
  signal?: AbortSignal | null;
}

export async function api<T = unknown>(path: string, options: ApiOptions = {}): Promise<T> {
  const { body, raw, headers, signal, ...rest } = options;
  const method = (rest.method ?? 'GET').toUpperCase();
  const requestHeaders = new Headers(headers);
  if (body !== undefined && !(body instanceof FormData)) requestHeaders.set('Content-Type', 'application/json');
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    const csrf = cookie('rs_csrf');
    if (csrf) requestHeaders.set('X-CSRF-Token', csrf);
  }
  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  let response: Response;
  try {
    response = await fetch(`${API_PREFIX}${path}`, {
      ...rest,
      method,
      // Cookies are first-party against the proxy. If a build is pointed straight
      // at another origin (VITE_API_URL), the request must ask for them explicitly.
      credentials: API_BASE ? 'include' : 'same-origin',
      headers: requestHeaders,
      body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
      signal: signal ?? undefined,
    });
  } catch (error) {
    // A deliberate abort is not a connection problem, so it earns no red bars.
    if (isAbortError(error)) throw error;
    recordFailure();
    throw new NetworkError(NETWORK_MESSAGE, error);
  }
  recordLatency((typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt);
  const contentType = response.headers.get('content-type') ?? '';
  const payload = raw ? await response.text()
    : contentType.includes('application/json') ? await response.json()
      : await response.text();
  if (!response.ok) {
    const error = typeof payload === 'object' && payload && 'error' in payload
      ? (payload as { error: { code?: string; message?: string; detail?: unknown; fields?: Record<string, string> } }).error
      : { code: 'http_error', message: `Request failed with status ${response.status}` };
    throw new ApiError(response.status, error.code ?? 'http_error', error.message ?? 'Request failed', error.detail, error.fields);
  }
  return payload as T;
}

export function apiUrl(path: string): string { return `${API_PREFIX}${path}`; }

/**
 * The only function that turns an error into words a player sees.
 *
 * Server messages are already written for humans and pass through. Anything the
 * browser produced — `TypeError: Failed to fetch`, `Load failed`, an aborted
 * fetch on a backgrounded tab — becomes one calm sentence, so the raw string can
 * never appear in a banner, a toast or a console-facing tooltip.
 */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return sanitizeMessage(error.message);
  if (isAbortError(error)) return TIMEOUT_MESSAGE;
  if (isNetworkError(error)) return NETWORK_MESSAGE;
  if (error instanceof Error) return sanitizeMessage(error.message);
  return 'Something went wrong. Please try again.';
}
