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
  const response = await fetch(`${API_PREFIX}${path}`, {
    ...rest,
    method,
    // Cookies are first-party against the proxy. If a build is pointed straight
    // at another origin (VITE_API_URL), the request must ask for them explicitly.
    credentials: API_BASE ? 'include' : 'same-origin',
    headers: requestHeaders,
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
    signal: signal ?? undefined,
  });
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

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return 'Something went wrong';
}
