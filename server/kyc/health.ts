import type { KycSettings } from './config.js';

/**
 * Provider detection.
 *
 * The verification engine is only useful if the deployment knows whether the
 * vendor is actually reachable and holding valid credentials. A missing
 * variable, a revoked key and a vendor outage all look identical from the
 * player's side ("nothing happens"), so every check here answers one question:
 * can this deployment verify somebody right now, and if not, what exactly is
 * wrong?
 *
 * The probe is a read-only GET against the vendor's decision endpoint with a
 * well-formed but non-existent session id. That distinguishes the three states
 * that matter without creating a session or spending a verification credit:
 *   - 404 → the API answered and accepted the key (the id simply does not exist)
 *   - 403 → the API answered and rejected the key
 *   - network error / 5xx → the API is unreachable or unhealthy
 */

export const DIDIT_DECISION_URL = 'https://verification.didit.me/v3/session/';

/** Well-formed UUID that cannot belong to a real session. */
export const PROBE_SESSION_ID = '00000000-0000-0000-0000-000000000000';

export type ProbeStatus =
  | 'ok'
  | 'credentials_rejected'
  | 'unreachable'
  | 'degraded'
  | 'not_configured'
  | 'not_checked';

export interface ProviderProbe {
  status: ProbeStatus;
  at: string | null;
  latencyMs: number | null;
  httpStatus: number | null;
  /** Vendor host that was contacted, safe to show. */
  host: string | null;
  detail: string;
}

export type ProbeFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** The vendor endpoint that returns a session decision, if the provider has one. */
export function decisionUrl(settings: KycSettings, reference: string): string | null {
  if (!reference) return null;
  const template = (process.env.KYC_DECISION_URL ?? '').trim();
  if (template) {
    if (!template.includes('{id}')) return null;
    return template.replace('{id}', encodeURIComponent(reference));
  }
  if (settings.provider === 'didit') {
    const base = settings.sessionUrl || DIDIT_DECISION_URL;
    return `${base.replace(/\/+$/, '')}/${encodeURIComponent(reference)}/decision/`;
  }
  return null;
}

/**
 * Where the health probe points. Hosted-session vendors expose a decision
 * endpoint; anything else is probed at its session URL origin.
 */
function probeTarget(settings: KycSettings): { url: string; method: 'GET' | 'HEAD' } | null {
  if (settings.provider === 'disabled') return null;
  const decision = decisionUrl(settings, PROBE_SESSION_ID);
  if (decision) return { url: decision, method: 'GET' };
  if (settings.sessionUrl) return { url: settings.sessionUrl, method: 'HEAD' };
  return null;
}

export function describeProbeResponse(status: number): Pick<ProviderProbe, 'status' | 'detail'> {
  if (status === 401 || status === 403) {
    return {
      status: 'credentials_rejected',
      detail: `The provider answered ${status}, which means it read the API key and refused it. Replace the key with the current one from the provider console.`,
    };
  }
  if (status === 404 || status === 400 || status === 422) {
    return {
      status: 'ok',
      detail: `The provider answered ${status} for a probe session id, so the endpoint is reachable and the API key was accepted.`,
    };
  }
  if (status === 429) {
    return { status: 'degraded', detail: 'The provider rate-limited the probe (429). Verification still works; retry later.' };
  }
  if (status >= 500) {
    return { status: 'degraded', detail: `The provider returned ${status}. Verification is degraded on their side, not yours.` };
  }
  if (status >= 200 && status < 400) {
    return { status: 'ok', detail: `The provider answered ${status}.` };
  }
  return { status: 'degraded', detail: `Unexpected provider response ${status}.` };
}

export function probeNotConfigured(settings: KycSettings): ProviderProbe {
  return {
    status: 'not_configured',
    at: new Date().toISOString(),
    latencyMs: null,
    httpStatus: null,
    host: safeHost(settings.sessionUrl),
    detail: settings.provider === 'disabled'
      ? 'No verification provider is selected, so nobody can be verified automatically on this deployment.'
      : `The provider is selected but incomplete: set ${settings.missing.join(', ')}.`,
  };
}

function safeHost(url: string): string | null {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

let cached: { key: string; at: number; probe: ProviderProbe } | null = null;
const CACHE_MS = 60_000;

/** Forget the cached probe (tests, or after the operator changes a key). */
export function resetProbeCache(): void {
  cached = null;
}

export async function probeProvider(
  settings: KycSettings,
  options: { fetchImpl?: ProbeFetch; timeoutMs?: number; now?: () => Date; force?: boolean } = {},
): Promise<ProviderProbe> {
  const now = options.now ?? (() => new Date());
  if (!settings.configured) return probeNotConfigured(settings);

  const target = probeTarget(settings);
  if (!target) {
    return {
      status: 'not_configured',
      at: now().toISOString(),
      latencyMs: null,
      httpStatus: null,
      host: safeHost(settings.sessionUrl),
      detail: 'No decision endpoint is known for this provider, so its status cannot be checked automatically.',
    };
  }

  const key = `${settings.provider}|${settings.sessionUrl}|${target.url}`;
  if (!options.force && cached && cached.key === key && Date.now() - cached.at < CACHE_MS) {
    return cached.probe;
  }

  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as ProbeFetch);
  const started = Date.now();
  const host = safeHost(target.url);
  let probe: ProviderProbe;
  try {
    const response = await fetchImpl(target.url, {
      method: target.method,
      headers: { accept: 'application/json', [settings.authHeader]: settings.authScheme ? `${settings.authScheme} ${settings.apiKey}` : settings.apiKey },
      signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
    });
    const latencyMs = Date.now() - started;
    const described = describeProbeResponse(response.status);
    probe = {
      ...described,
      at: now().toISOString(),
      latencyMs,
      httpStatus: response.status,
      host,
    };
  } catch (error) {
    probe = {
      status: 'unreachable',
      at: now().toISOString(),
      latencyMs: Date.now() - started,
      httpStatus: null,
      host,
      detail: `The provider could not be reached from this host (${(error as Error).message}). Check DNS, egress and whether the vendor is down.`,
    };
  }

  cached = { key, at: Date.now(), probe };
  return probe;
}

/** A short, honest answer for the operator and the player-facing copy. */
export function probeVerdict(probe: ProviderProbe): 'ready' | 'credentials' | 'unreachable' | 'degraded' | 'not_configured' {
  switch (probe.status) {
    case 'ok': return 'ready';
    case 'credentials_rejected': return 'credentials';
    case 'unreachable': return 'unreachable';
    case 'degraded': return 'degraded';
    default: return 'not_configured';
  }
}

/** What the operator has to do, in the order that unblocks the most players. */
export function providerActions(settings: KycSettings, probe: ProviderProbe, backlog: { stalePending: number }): string[] {
  const actions: string[] = [];
  if (settings.provider === 'disabled') {
    actions.push('Set KYC_PROVIDER=didit (or generic) and add the provider credentials, then redeploy.');
    actions.push('Until then, verification is manual and every new player waits for an operator.');
  } else if (!settings.configured) {
    actions.push(`Add the missing variables: ${settings.missing.join(', ')}.`);
  }
  if (probe.status === 'credentials_rejected') {
    actions.push('Replace KYC_API_KEY (DIDIT_API_KEY) with a key that has the read:sessions privilege.');
  }
  if (probe.status === 'unreachable') {
    actions.push('Check outbound egress from the host and the provider status page; no code change is needed once it answers.');
  }
  if (probe.status === 'degraded') {
    actions.push('The provider is answering with errors; sessions started now may need to be retried later.');
  }
  if (settings.configured && !settings.webhookSecret) {
    actions.push('KYC_WEBHOOK_SECRET is empty, so approvals only arrive by polling.');
  }
  if (backlog.stalePending > 0) {
    actions.push(`${backlog.stalePending} session(s) have been open for more than five minutes; reconciliation retries them automatically every minute.`);
  }
  if (!actions.length) actions.push('Nothing to do: the provider is reachable and holding valid credentials.');
  return actions;
}

/** Raw provider statuses that mean "no decision yet" — polling must leave these alone. */
const IN_FLIGHT = new Set([
  'not started', 'in progress', 'in_progress', 'started', 'created', 'submitted',
  'awaiting user', 'awaiting_user', 'processing', 'open', 'pending', 'expired', 'abandoned',
]);

export function isInFlightStatus(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const text = raw.trim().toLowerCase().replace(/[_-]+/g, ' ');
  return IN_FLIGHT.has(text) || IN_FLIGHT.has(raw.trim().toLowerCase());
}

/** True when the deployment can resolve sessions by polling, secret or not. */
export function canPollProvider(settings: KycSettings): boolean {
  return settings.provider !== 'disabled'
    && Boolean(settings.apiKey && settings.sessionUrl)
    && decisionUrl(settings, 'probe') !== null;
}

/**
 * Identity-document storage readiness.
 *
 * Uploading a National ID needs three variables that live in a different place
 * from the verification keys: the Supabase project URL, a service-role key and
 * the private bucket name. Plus `ID_HASH_SECRET`, which is what survives after
 * the image is destroyed. A deployment that is missing any of them fails closed
 * — every upload is refused — but the player only sees "not configured", so the
 * operator needs the exact list. Values are never echoed here: only booleans and
 * the bucket name, which is not a secret.
 */
export interface IdentityStorageReport {
  /** True when an upload can be stored right now. */
  configured: boolean;
  /** Host of the storage project, e.g. `abc.supabase.co`. Null when unset. */
  host: string | null;
  bucket: string | null;
  /** True when the HMAC key used to fingerprint a document is present. */
  hashSecret: boolean;
  /** Missing variable names, in the order they should be filled in. */
  missing: string[];
  actions: string[];
  /**
   * True once approvals may exist. Rotating the HMAC key afterwards changes
   * every stored fingerprint, so an approved document stops matching its owner.
   */
  rotationLocked: boolean;
}

function hostOf(url: string): string | null {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return 'invalid-url';
  }
}

export function identityStorageReport(read: (key: string) => string | undefined = (key) => process.env[key]): IdentityStorageReport {
  const url = (read('SUPABASE_URL') ?? '').trim();
  const key = (read('SUPABASE_SERVICE_ROLE_KEY') ?? '').trim();
  const bucket = (read('SUPABASE_ID_BUCKET') ?? '').trim();
  const hashSecret = Boolean((read('ID_HASH_SECRET') ?? '').trim());

  const missing: string[] = [];
  if (!url) missing.push('SUPABASE_URL');
  if (!key) missing.push('SUPABASE_SERVICE_ROLE_KEY');
  if (!bucket) missing.push('SUPABASE_ID_BUCKET');
  if (!hashSecret) missing.push('ID_HASH_SECRET');

  const configured = missing.length === 0;
  const actions: string[] = [];
  if (missing.length) {
    actions.push(`Add the missing variables, then redeploy: ${missing.join(', ')}.`);
    actions.push('Until then every National ID upload is refused rather than written somewhere it would be lost.');
  } else {
    actions.push('Nothing to do: documents are written to the private bucket and the image is destroyed once a decision is recorded.');
  }
  if (hostOf(url) === 'invalid-url') {
    actions.push('SUPABASE_URL is not a valid URL; use the project URL, e.g. https://<ref>.supabase.co.');
  }
  return {
    configured, host: hostOf(url), bucket: bucket || null, hashSecret,
    missing, actions,
    // Rotating this changes every stored fingerprint, so an approved document
    // would no longer match the account it was approved for.
    rotationLocked: hashSecret,
  };
}
