import type { Database, Row } from '../db/client.js';
import type { EligibilityService } from '../eligibility/service.js';
import type { AppLogger } from '../services/logger.js';
import { audit, notify } from '../services/audit.js';
import { badRequest, notFound, unauthorized, unavailable } from '../services/errors.js';
import { uuid } from '../services/ids.js';
import { env } from '../config/env.js';
import { kycSettings, type KycSettings } from './config.js';
import { normalizeProviderDecision, verifyWebhookSignature, type ProviderDecision } from './decision.js';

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

  settings(): KycSettings {
    return kycSettings();
  }

  webhookUrl(): string {
    return `${env.publicOrigin.replace(/\/+$/, '')}${kycSettings().webhookPath}`;
  }

  /** Return URL the provider sends the browser back to. */
  returnUrl(): string {
    return `${env.publicOrigin.replace(/\/+$/, '')}/settings?kyc=return#verification`;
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
      const detail = await response.text().catch(() => '');
      await this.markFailed(sessionId, `provider_http_${response.status}`);
      this.log.warn({ status: response.status, provider: settings.provider, body: detail.slice(0, 400) }, 'kyc provider rejected session request');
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

    const session = await this.findSession(decision);
    if (!session) {
      this.log.warn({ provider: settings.provider, sessionId: decision.sessionId }, 'kyc webhook for unknown session');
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
