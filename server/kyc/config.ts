/**
 * KYC configuration.
 *
 * Read from `process.env` on every call rather than captured once at import so
 * that a preview deployment, an integration test and production can each see
 * their own values, and so an operator can see *why* the provider is unusable
 * instead of a bare "not configured".
 *
 * Supported providers:
 *  - `didit`   hosted session at verification.didit.me (default URL)
 *  - `generic` any hosted-session vendor that accepts our JSON request and
 *              signs webhooks with HMAC-SHA256; supply `KYC_SESSION_URL`
 *  - `disabled`
 */
export const KYC_WEBHOOK_PATH = '/api/auth/kyc/webhook';

export type KycProvider = 'didit' | 'generic' | 'disabled';

export interface KycSettings {
  provider: KycProvider;
  /** Raw value of KYC_PROVIDER for diagnostics. */
  rawProvider: string;
  apiKey: string;
  workflowId: string;
  sessionUrl: string;
  webhookSecret: string;
  /**
   * True when a signing secret exists. It is deliberately *not* part of
   * `configured`: without a secret the webhook refuses deliveries, but sessions
   * still start and the reconciliation poller still applies the vendor's
   * decision. Treating it as mandatory meant a player could not begin a check at
   * all until the operator had created a webhook endpoint in the vendor console.
   */
  webhookConfigured: boolean;
  authHeader: string;
  authScheme: string;
  ageThreshold: number;
  trustIdForAge: boolean;
  webhookToleranceSeconds: number;
  webhookPath: string;
  /** Environment variables that must be set before the provider can be used. */
  missing: string[];
  configured: boolean;
}

const text = (value: string | undefined): string => (value ?? '').trim();

export const DIDIT_SESSION_URL = 'https://verification.didit.me/v3/session/';

export function kycSettings(): KycSettings {
  const rawProvider = text(process.env.KYC_PROVIDER).toLowerCase();
  const diditApiKey = text(process.env.DIDIT_API_KEY);
  const provider: KycProvider = rawProvider === ''
    ? (diditApiKey ? 'didit' : 'disabled')
    : rawProvider === 'didit' || rawProvider === 'generic'
      ? rawProvider
      : 'disabled';

  const apiKey = text(process.env.KYC_API_KEY) || diditApiKey;
  const workflowId = text(process.env.KYC_WORKFLOW_ID) || text(process.env.DIDIT_WORKFLOW_ID);
  const sessionUrl = text(process.env.KYC_SESSION_URL)
    || (provider === 'didit' ? DIDIT_SESSION_URL : '');
  // Didit documents its variable as DIDIT_WEBHOOK_SECRET; accept that spelling too
  // so an operator following the vendor's quick start is not silently unconfigured.
  const webhookSecret = text(process.env.KYC_WEBHOOK_SECRET) || text(process.env.DIDIT_WEBHOOK_SECRET);
  const threshold = Number(text(process.env.KYC_AGE_THRESHOLD));
  const ageThreshold = Number.isFinite(threshold) && threshold >= 13 ? Math.trunc(threshold) : 18;
  const authScheme = text(process.env.KYC_AUTH_SCHEME);
  const toleranceRaw = Number(text(process.env.KYC_WEBHOOK_TOLERANCE_SECONDS));
  const webhookToleranceSeconds = Number.isFinite(toleranceRaw) && toleranceRaw > 0 ? Math.trunc(toleranceRaw) : 300;

  const missing: string[] = [];
  if (provider === 'disabled') {
    if (rawProvider && rawProvider !== 'disabled') {
      missing.push(`KYC_PROVIDER must be "didit" or "generic" (received "${rawProvider}")`);
    }
  } else {
    if (!apiKey) missing.push('KYC_API_KEY (or DIDIT_API_KEY)');
    if (!sessionUrl) missing.push('KYC_SESSION_URL');
    // A workflow id is how hosted vendors bind the check to a configured flow.
    // Generic vendors may describe everything in the session URL instead.
    if (provider === 'didit' && !workflowId) missing.push('KYC_WORKFLOW_ID (or DIDIT_WORKFLOW_ID)');
    // KYC_WEBHOOK_SECRET is intentionally absent: see `webhookConfigured`.
  }

  return {
    provider,
    rawProvider,
    apiKey,
    workflowId,
    sessionUrl,
    webhookSecret,
    webhookConfigured: provider !== 'disabled' && Boolean(webhookSecret),
    authHeader: text(process.env.KYC_AUTH_HEADER) || 'x-api-key',
    authScheme: authScheme === 'none' ? '' : authScheme,
    ageThreshold,
    webhookToleranceSeconds,
    trustIdForAge: /^(1|true|yes|on)$/i.test(text(process.env.KYC_TRUST_ID_FOR_AGE)),
    webhookPath: KYC_WEBHOOK_PATH,
    missing,
    configured: provider !== 'disabled' && missing.length === 0,
  };
}
