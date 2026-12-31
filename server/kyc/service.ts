import type { Database, Row } from '../db/client.js';
import type { EligibilityService } from '../eligibility/service.js';
import type { AppLogger } from '../services/logger.js';
import { audit, notify } from '../services/audit.js';
import { badRequest, notFound, unauthorized, unavailable } from '../services/errors.js';
import { uuid } from '../services/ids.js';
import { env } from '../config/env.js';
import { kycSettings, type KycSettings } from './config.js';
import { deepFind, normalizeProviderDecision, verifyWebhookSignature, type ProviderDecision } from './decision.js';
import { providerFailureReason } from './detail.js';
import {
  canPollProvider,
  decisionUrl,
  identityStorageReport,
  isInFlightStatus,
  probeProvider,
  probeVerdict,
  providerActions,
  type IdentityStorageReport,
  type ProviderProbe,
} from './health.js';

export interface KycSessionView {
  id: string;
  status: string;
  provider: string;
  createdAt: string;
  completedAt: string | null;
  failureReason: string | null;
}

export interface KycOverview {
  provider: KycSettings['provider'];
  configured: boolean;
  missing: string[];
  webhookPath: string;
  webhookUrl: string;
  ageThreshold: number;
  trustIdForAge: boolean;
  sessionUrlHost: string | null;
  configuredAt: string;
  sessions: Array<{
    id: string; username: string | null; status: string; provider: string;
    reference: string | null; failureReason: string | null; createdAt: string; completedAt: string | null;
    notes: string[];
  }>;
  counts: { created: number; pending: number; approved: number; declined: number; review: number };
}

export interface KycHealth {
  provider: KycSettings['provider'];
  configured: boolean;
  missing: string[];
  webhook: { url: string; secretSet: boolean; lastReceivedAt: string | null; toleranceSeconds: number };
  probe: ProviderProbe;
  verdict: 'ready' | 'credentials' | 'unreachable' | 'degraded' | 'not_configured';
  actions: string[];
  /** True when a player can verify without an operator touching the account. */
  automaticApproval: boolean;
  backlog: {
    created: number; pending: number; review: number; approved: number; declined: number; failed: number;
    stalePending: number; oldestPendingMinutes: number;
  };
  reconciliation: {
    enabled: boolean; lastRunAt: string | null; checked: number; applied: number; failed: number; lastError: string | null;
  };
  /**
   * Whether a National ID can actually be stored and fingerprinted. The
   * verification provider and the document store are configured separately, so
   * one can be ready while the other refuses every upload.
   */
  identityStorage: IdentityStorageReport;
  checkedAt: string;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const timeoutMs = 10_000;

/**
 * Hosted age/identity verification.
 *
 * The operator no longer has to be present for every account: a user starts a
 * session from Settings, completes the vendor's hosted check, and the signed
 * webhook writes the verified attributes. Age is computed here from the
 * provider-verified date of birth. When no provider is configured the service
 * refuses to start sessions and says exactly which variables are missing — it
 * never falls back to a self-declaration.
 */
export class KycService {
  constructor(
    private readonly db: Database,
    private readonly eligibility: EligibilityService,
    private readonly log: AppLogger,
    private readonly deps: { fetchImpl?: FetchLike; now?: () => Date } = {},
  ) {}

  /** Reconciliation bookkeeping, surfaced on the admin health card. */
  private reconcileState: KycHealth['reconciliation'] = {
    enabled: false, lastRunAt: null, checked: 0, applied: 0, failed: 0, lastError: null,
  };
  private lastWebhookAt: string | null = null;

  settings(): KycSettings {
    return kycSettings();
  }

  webhookUrl(): string {
    return `${env.publicOrigin.replace(/\/+$/, '')}${kycSettings().webhookPath}`;
  }

  /** Return URL the provider sends the browser back to. */
  returnUrl(): string {
    // No fragment: a `#` in a callback URL is stripped by browsers and rejected
    // outright by some vendor validators, which turns a working flow into an
    // opaque 400. The tab is selected with a query parameter instead, which the
    // Settings page honours.
    return `${env.publicOrigin.replace(/\/+$/, '')}/settings?kyc=return&tab=verification`;
  }

  private async requireConfigured(): Promise<KycSettings> {
    const settings = this.settings();
    if (settings.provider === 'disabled') {
      throw unavailable('Automated age and identity verification is not connected yet. Ask the operator to record your check or to connect a verification provider.');
    }
    if (!settings.configured) {
      throw unavailable(`Verification provider is not fully configured (missing ${settings.missing.join(', ')})`);
    }
    return settings;
  }

  async startSession(userId: string): Promise<{ url: string; provider: string; reference: string; status: string }> {
    const settings = await this.requireConfigured();
    const account = await this.db.query<Row>(
      'SELECT email, username, status FROM users WHERE id = $1', [userId],
    );
    const row = account.rows[0];
    if (!row) throw notFound('Account not found');
    if (String(row.status) !== 'active') throw badRequest('An active account is required to start verification');

    // Claim the local row first: a webhook that arrives before the provider
    // responds must still match an account.
    const sessionId = uuid();
    const returnUrl = this.returnUrl();
    await this.db.query(
      `INSERT INTO kyc_sessions (id, user_id, provider, status, return_url)
       VALUES ($1,$2,$3,'created',$4)`,
      [sessionId, userId, settings.provider, returnUrl],
    );

    const body: Record<string, unknown> = { vendor_data: userId, callback: returnUrl };
    if (settings.workflowId) body.workflow_id = settings.workflowId;
    if (settings.provider === 'generic') {
      // Extra correlation fields for vendors that accept them; Didit strictly
      // documents workflow_id, vendor_data and callback, so it receives only those.
      body.client_reference = sessionId;
      body.redirect_url = returnUrl;
    }

    let response: Response;
    try {
      const fetchImpl = (this.deps.fetchImpl ?? (globalThis.fetch as FetchLike));
      response = await fetchImpl(settings.sessionUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          [settings.authHeader]: settings.authScheme ? `${settings.authScheme} ${settings.apiKey}` : settings.apiKey,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      await this.markFailed(sessionId, 'provider_unreachable');
      this.log.warn({ err: error, provider: settings.provider }, 'kyc session request failed');
      throw unavailable('The verification provider could not be reached. Try again shortly.');
    }

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      // The vendor's own sentence is the diagnosis ("workflow_id: Invalid pk"),
      // so it is stored with the status instead of being logged and lost.
      await this.markFailed(sessionId, providerFailureReason(response.status, body));
      this.log.warn({ status: response.status, provider: settings.provider, body: body.slice(0, 400) }, 'kyc provider rejected session request');
      throw unavailable('The verification provider rejected the request. Ask the operator to check the provider configuration.');
    }

    const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
    const url = [payload.url, payload.session_url, payload.verification_url, payload.redirect_url, payload.link]
      .map((value) => (typeof value === 'string' ? value.trim() : ''))
      .find((value) => /^https?:\/\//i.test(value));
    if (!url) {
      await this.markFailed(sessionId, 'provider_returned_no_url');
      this.log.warn({ provider: settings.provider, keys: Object.keys(payload) }, 'kyc provider returned no session url');
      throw unavailable('The verification provider returned an unusable session. Try again shortly.');
    }
    const reference = [payload.session_id, payload.id, payload.reference, payload.request_id]
      .map((value) => (typeof value === 'string' ? value.trim() : ''))
      .find((value) => value.length > 0) ?? sessionId;
    await this.db.query(
      `UPDATE kyc_sessions SET provider_session_id = $2, status = 'pending', updated_at = now() WHERE id = $1`,
      [sessionId, reference],
    );
    this.log.info({ userId, provider: settings.provider, sessionId }, 'kyc session started');
    return { url, provider: settings.provider, reference, status: 'pending' };
  }

  private async markFailed(sessionId: string, reason: string): Promise<void> {
    await this.db.query(
      `UPDATE kyc_sessions SET status = 'failed', failure_reason = $2, updated_at = now() WHERE id = $1`,
      [sessionId, reason],
    ).catch(() => undefined);
  }

  /**
   * Signed webhook entry point. Returns 200 for anything we understood so the
   * provider stops retrying; only a bad signature is rejected.
   */
  async handleWebhook(
    raw: string,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<{ received: true; applied: boolean; status: string; reason?: string }> {
    const settings = this.settings();
    if (settings.provider === 'disabled' || !settings.webhookSecret) {
      throw unavailable('Automated verification webhooks are not configured');
    }
    const signature = verifyWebhookSignature(raw, headers, settings.webhookSecret, {
      toleranceSeconds: settings.webhookToleranceSeconds,
    });
    if (!signature.ok) {
      this.log.warn({ provider: settings.provider, header: signature.header, reason: signature.reason }, 'kyc webhook signature rejected');
      throw unauthorized(signature.reason === 'stale_timestamp'
        ? 'Verification webhook timestamp is outside the accepted window'
        : 'Invalid verification webhook signature');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw badRequest('Webhook body must be JSON');
    }
    const now = this.deps.now ? this.deps.now() : new Date();
    const decision = normalizeProviderDecision(parsed, {
      ageThreshold: settings.ageThreshold,
      trustIdForAge: settings.trustIdForAge,
      now,
    });
    this.lastWebhookAt = now.toISOString();
    return this.applyDecision(decision, 'webhook');
  }

  /**
   * The single place a provider decision becomes account state. Both the signed
   * webhook and the reconciliation poller end up here, so a decision applied
   * twice is applied once and a decision applied by polling looks identical in
   * the audit log.
   */
  async applyDecision(
    decision: ProviderDecision,
    source: 'webhook' | 'reconciliation',
  ): Promise<{ received: true; applied: boolean; status: string; reason?: string }> {
    const settings = this.settings();
    const session = await this.findSession(decision);
    if (!session) {
      this.log.warn({ provider: settings.provider, sessionId: decision.sessionId, source }, 'kyc decision for unknown session');
      return { received: true, applied: false, status: decision.status, reason: 'unknown_session' };
    }
    const sessionId = String(session.id);
    const sessionUserId = String(session.user_id);
    if (String(session.status) === 'approved') {
      return { received: true, applied: false, status: 'approved', reason: 'already_applied' };
    }

    if (decision.status === 'approved') {
      const evidence = decision.ageVerified || decision.identityVerified || decision.jurisdiction;
      if (!evidence) {
        await this.recordDecision(sessionId, 'review', decision, 'no_verification_evidence');
        return { received: true, applied: false, status: 'review', reason: 'no_verification_evidence' };
      }
      await this.eligibility.applyProviderVerification({
        userId: sessionUserId,
        provider: settings.provider,
        reference: String(session.provider_session_id ?? sessionId),
        ageVerified: decision.ageVerified,
        identityVerified: decision.identityVerified,
        jurisdiction: decision.jurisdiction,
        locationVerified: decision.locationVerified,
        decision: { status: decision.status, notes: decision.notes },
      });
      await this.recordDecision(sessionId, 'approved', decision, null);
      return { received: true, applied: true, status: 'approved' };
    }

    if (decision.status === 'declined') {
      await this.recordDecision(sessionId, 'declined', decision, 'provider_declined');
      await this.notifyDeclined(sessionUserId, decision);
      return { received: true, applied: false, status: 'declined', reason: 'provider_declined' };
    }

    await this.recordDecision(sessionId, 'review', decision, decision.notes[0] ?? null);
    return { received: true, applied: false, status: 'review' };
  }

  private async findSession(decision: ProviderDecision): Promise<Row | null> {
    const settings = this.settings();
    if (decision.sessionId) {
      const byReference = await this.db.query<Row>(
        `SELECT * FROM kyc_sessions
         WHERE provider = $1 AND (provider_session_id = $2 OR id::text = $2)
         ORDER BY created_at DESC LIMIT 1`,
        [settings.provider, decision.sessionId],
      );
      if (byReference.rows.length) return byReference.rows[0]!;
    }
    if (decision.userId) {
      const byUser = await this.db.query<Row>(
        `SELECT s.* FROM kyc_sessions s JOIN users u ON u.id = s.user_id
         WHERE s.provider = $1 AND (u.id::text = $2 OR u.username = $2)
           AND s.created_at > now() - interval '48 hours'
         ORDER BY s.created_at DESC LIMIT 1`,
        [settings.provider, decision.userId],
      );
      if (byUser.rows.length) return byUser.rows[0]!;
    }
    return null;
  }

  private async recordDecision(
    sessionId: string,
    status: 'approved' | 'declined' | 'review',
    decision: ProviderDecision,
    failureReason: string | null,
  ): Promise<void> {
    const stored = {
      status: decision.status,
      dateOfBirth: decision.dateOfBirth,
      ageVerified: decision.ageVerified,
      identityVerified: decision.identityVerified,
      jurisdiction: decision.jurisdiction,
      locationVerified: decision.locationVerified,
      notes: decision.notes,
    };
    await this.db.transaction(async (tx) => {
      await tx.query(
        `UPDATE kyc_sessions SET status = $2, decision = $3::jsonb, failure_reason = $4,
           completed_at = CASE WHEN $2 IN ('approved','declined') THEN now() ELSE completed_at END,
           updated_at = now()
         WHERE id = $1`,
        [sessionId, status, JSON.stringify(stored), failureReason],
      );
      await audit(tx, `kyc.session_${status}`, 'kyc_session', sessionId, stored, {
        type: 'provider', id: decision.sessionId ?? 'unknown',
      });
    });
  }

  private async notifyDeclined(userId: string, decision: ProviderDecision): Promise<void> {
    await this.db.transaction(async (tx) => {
      await notify(tx, userId, {
        type: 'verification',
        title: 'Verification not completed',
        body: 'The identity provider could not confirm your check. You can try again from Settings, or ask the operator to review it.',
        link: '/settings#verification',
      });
    });
    this.log.info({ userId, notes: decision.notes }, 'kyc session declined');
  }

  /**
   * Poll the provider for sessions that never produced a webhook.
   *
   * Webhooks are the fast path. This is the safety net that keeps a player from
   * waiting on an operator when the vendor's delivery fails, the endpoint was
   * down for a minute, or the deployment has no webhook secret at all. It only
   * reads decisions the provider already made — it never invents an approval.
   */
  async reconcilePending(options: { olderThanMinutes?: number; limit?: number; force?: boolean } = {}): Promise<{
    checked: number; applied: number; failed: number; skipped: string | null;
  }> {
    const settings = this.settings();
    this.reconcileState.enabled = true;
    // Polling needs the API key and a decision endpoint, not the webhook secret:
    // a deployment that can only poll is exactly the case this exists for.
    if (!canPollProvider(settings)) {
      return { checked: 0, applied: 0, failed: 0, skipped: 'not_configured' };
    }

    const olderThanMinutes = Math.max(0, Math.trunc(options.olderThanMinutes ?? 2));
    const limit = Math.max(1, Math.min(50, Math.trunc(options.limit ?? 10)));
    const pending = await this.db.query<Row>(
      `SELECT id, user_id, provider_session_id, status FROM kyc_sessions
       WHERE provider = $1 AND status IN ('created','pending')
         AND provider_session_id IS NOT NULL
         AND updated_at < now() - make_interval(mins => $2)
       ORDER BY updated_at ASC LIMIT $3`,
      [settings.provider, olderThanMinutes, limit],
    );

    let checked = 0;
    let applied = 0;
    let failed = 0;
    let lastError: string | null = null;
    const now = this.deps.now ? this.deps.now() : new Date();

    for (const row of pending.rows) {
      const reference = String(row.provider_session_id ?? '');
      const url = decisionUrl(settings, reference);
      if (!url) break; // this provider has no read-back endpoint
      checked += 1;
      try {
        const fetchImpl = (this.deps.fetchImpl ?? (globalThis.fetch as FetchLike));
        const response = await fetchImpl(url, {
          method: 'GET',
          headers: {
            accept: 'application/json',
            [settings.authHeader]: settings.authScheme ? `${settings.authScheme} ${settings.apiKey}` : settings.apiKey,
          },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
          failed += 1;
          lastError = `provider_http_${response.status}`;
          if (response.status === 403) {
            this.log.warn({ status: 403 }, 'kyc reconciliation: provider rejected the API key');
            break;
          }
          continue;
        }
        const payload = await response.json().catch(() => null);
        if (!payload) {
          failed += 1;
          lastError = 'provider_returned_non_json';
          continue;
        }
        // A session that is still running has no decision. Leave it pending so it
        // is polled again rather than parked in a queue nobody reads.
        if (isInFlightStatus(deepFind(payload, ['status', 'result', 'outcome', 'decision_status']))) {
          continue;
        }
        const decision = normalizeProviderDecision(payload, {
          ageThreshold: settings.ageThreshold,
          trustIdForAge: settings.trustIdForAge,
          now,
        });
        // The decision endpoint does not always echo vendor_data; the session
        // row we just read is authoritative for the account and the reference.
        decision.sessionId = decision.sessionId ?? reference;
        decision.userId = String(row.user_id);
        if (decision.status === 'pending') continue; // nothing decided yet
        const result = await this.applyDecision(decision, 'reconciliation');
        if (result.applied || result.status === 'approved' || result.status === 'declined') applied += 1;
      } catch (error) {
        failed += 1;
        lastError = (error as Error).message;
        this.log.warn({ err: (error as Error).message, sessionId: String(row.id) }, 'kyc reconciliation request failed');
      }
    }

    this.reconcileState = {
      enabled: true,
      lastRunAt: now.toISOString(),
      checked,
      applied,
      failed,
      lastError,
    };
    if (checked > 0) {
      this.log.info({ checked, applied, failed, provider: settings.provider }, 'kyc reconciliation pass');
    }
    return { checked, applied, failed, skipped: null };
  }

  /** Everything an operator needs to know about the verification engine. */
  async health(options: { force?: boolean } = {}): Promise<KycHealth> {
    const settings = this.settings();
    const probe = await probeProvider(settings, {
      fetchImpl: this.deps.fetchImpl,
      now: this.deps.now,
      force: options.force,
    });
    const counts = await this.db.query<Row>(
      `SELECT status, count(*)::int AS total FROM kyc_sessions GROUP BY status`,
    );
    const tally = { created: 0, pending: 0, review: 0, approved: 0, declined: 0, failed: 0 };
    for (const row of counts.rows) {
      const key = String(row.status) as keyof typeof tally;
      if (key in tally) tally[key] = Number(row.total);
    }
    const stale = await this.db.query<Row>(
      `SELECT count(*)::int AS stale,
              COALESCE(min(extract(epoch FROM (now() - created_at)) / 60), 0)::int AS oldest
       FROM kyc_sessions
       WHERE status IN ('created','pending')`,
    );
    const stalePending = Number(stale.rows[0]?.stale ?? 0);
    const oldestPendingMinutes = Number(stale.rows[0]?.oldest ?? 0);
    const verdict = probeVerdict(probe);
    return {
      provider: settings.provider,
      configured: settings.configured,
      missing: settings.missing,
      webhook: {
        url: this.webhookUrl(),
        secretSet: Boolean(settings.webhookSecret),
        lastReceivedAt: this.lastWebhookAt,
        toleranceSeconds: settings.webhookToleranceSeconds,
      },
      probe,
      verdict,
      actions: providerActions(settings, probe, { stalePending }),
      automaticApproval:
        canPollProvider(settings) && (verdict === 'ready' || verdict === 'degraded'),
      backlog: { ...tally, stalePending, oldestPendingMinutes },
      reconciliation: { ...this.reconcileState, enabled: canPollProvider(settings) },
      identityStorage: identityStorageReport(),
      checkedAt: new Date().toISOString(),
    };
  }

  async sessionsFor(userId: string): Promise<KycSessionView[]> {
    const result = await this.db.query<Row>(
      `SELECT id, status, provider, created_at, completed_at, failure_reason
       FROM kyc_sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 10`, [userId]);
    return result.rows.map((row) => ({
      id: String(row.id),
      status: String(row.status),
      provider: String(row.provider),
      createdAt: String(row.created_at),
      completedAt: row.completed_at ? String(row.completed_at) : null,
      failureReason: row.failure_reason ? String(row.failure_reason) : null,
    }));
  }

  /** Administrator diagnostics: why the provider is or is not usable. */
  async overview(): Promise<KycOverview> {
    const settings = this.settings();
    const sessions = await this.db.query<Row>(
      `SELECT s.id, s.status, s.provider, s.provider_session_id, s.failure_reason,
              s.created_at, s.completed_at, s.decision, u.username
       FROM kyc_sessions s JOIN users u ON u.id = s.user_id
       ORDER BY s.created_at DESC LIMIT 25`);
    const counts = await this.db.query<Row>(
      `SELECT status, count(*)::int AS total FROM kyc_sessions GROUP BY status`);
    const tally: KycOverview['counts'] = { created: 0, pending: 0, approved: 0, declined: 0, review: 0 };
    for (const row of counts.rows) {
      const key = String(row.status) as keyof KycOverview['counts'];
      if (key in tally) tally[key] = Number(row.total);
    }
    let sessionHost: string | null = null;
    try {
      sessionHost = settings.sessionUrl ? new URL(settings.sessionUrl).host : null;
    } catch {
      sessionHost = null;
    }
    return {
      provider: settings.provider,
      configured: settings.configured,
      missing: settings.missing,
      webhookPath: settings.webhookPath,
      webhookUrl: this.webhookUrl(),
      ageThreshold: settings.ageThreshold,
      trustIdForAge: settings.trustIdForAge,
      sessionUrlHost: sessionHost,
      configuredAt: new Date().toISOString(),
      counts: tally,
      sessions: sessions.rows.map((row) => {
        const decision = (row.decision ?? {}) as Record<string, unknown>;
        const notes = Array.isArray(decision.notes) ? decision.notes.map((note) => String(note)) : [];
        return {
          id: String(row.id),
          username: row.username ? String(row.username) : null,
          status: String(row.status),
          provider: String(row.provider),
          reference: row.provider_session_id ? String(row.provider_session_id) : null,
          failureReason: row.failure_reason ? String(row.failure_reason) : null,
          createdAt: String(row.created_at),
          completedAt: row.completed_at ? String(row.completed_at) : null,
          notes,
        };
      }),
    };
  }
}
