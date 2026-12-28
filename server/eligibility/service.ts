import type { Database, Queryable, Row } from '../db/client.js';
import type { ComplianceState } from '../config/compliance.js';
import type { AppLogger } from '../services/logger.js';
import { adminAction, audit, notify } from '../services/audit.js';
import { badRequest, forbidden, notFound, unavailable } from '../services/errors.js';
import { uuid } from '../services/ids.js';
import { kycSettings } from '../kyc/config.js';
import { validateAgeAttestation } from './attestation.js';
import {
  GLOBAL_POLICY, UNDISCLOSED_COUNTRY, countryName,
} from '../../shared/countries.js';
import type {
  CurrencyCode, EligibilityView, JurisdictionPolicy, OperatingMode,
} from '../../shared/contracts.js';

export interface JurisdictionPolicyInput {
  code: string;
  label: string;
  freePlayAllowed: boolean;
  realMoneyAllowed: boolean;
  ageVerificationRequired: boolean;
  identityVerificationRequired: boolean;
  permittedCompetitionTypes: OperatingMode[];
  allowedProviders: string[];
  depositLimitCents?: number | null;
  withdrawalLimitCents?: number | null;
  reason: string;
}

export interface ExchangeRateInput {
  fromCurrency: string;
  toCurrency: string;
  rate: string;
  effectiveAt: string;
  source: string;
  evidenceRef?: string;
}

function asArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === 'string' && value.startsWith('{') && value.endsWith('}')) {
    return value.slice(1, -1).split(',').map((v) => v.replace(/^"|"$/g, '')).filter(Boolean);
  }
  return [];
}

function policyFromRow(row: Row): JurisdictionPolicy {
  return {
    code: String(row.code),
    label: String(row.label ?? countryName(String(row.code))),
    freePlayAllowed: Boolean(row.free_play_allowed),
    realMoneyAllowed: Boolean(row.real_money_allowed),
    ageVerificationRequired: Boolean(row.age_verification_required),
    identityVerificationRequired: Boolean(row.identity_verification_required),
    permittedCompetitionTypes: asArray(row.permitted_competition_types) as OperatingMode[],
    allowedProviders: asArray(row.allowed_providers),
    depositLimitCents: row.deposit_limit_cents === null || row.deposit_limit_cents === undefined ? null : Number(row.deposit_limit_cents),
    withdrawalLimitCents: row.withdrawal_limit_cents === null || row.withdrawal_limit_cents === undefined ? null : Number(row.withdrawal_limit_cents),
    reason: String(row.reason ?? ''),
    updatedAt: row.updated_at ? String(row.updated_at) : undefined,
    version: row.version === undefined || row.version === null ? undefined : Number(row.version),
  };
}

function rateScaled(rate: string): bigint {
  const [whole = '0', fraction = ''] = String(rate).split('.');
  const padded = (fraction + '0'.repeat(12)).slice(0, 12);
  return BigInt(whole) * 1_000_000_000_000n + BigInt(padded || '0');
}

export class EligibilityService {
  constructor(
    private readonly db: Database,
    private readonly compliance: ComplianceState,
    private readonly log: AppLogger,
  ) {}

  async globalFreePlayEnabled(): Promise<boolean> {
    const result = await this.db.query<Row>("SELECT value FROM platform_config WHERE key = 'global_free_play_enabled'");
    return Boolean(result.rows[0]?.value ?? true);
  }

  async policy(code: string): Promise<JurisdictionPolicy> {
    const wanted = String(code || GLOBAL_POLICY).toUpperCase();
    const result = await this.db.query<Row>('SELECT * FROM jurisdiction_policies WHERE code = $1', [wanted]);
    if (result.rows.length) return policyFromRow(result.rows[0]);
    const fallback = await this.db.query<Row>('SELECT * FROM jurisdiction_policies WHERE code = $1', [GLOBAL_POLICY]);
    if (!fallback.rows.length) throw new Error('Global jurisdiction policy is missing');
    return policyFromRow(fallback.rows[0]);
  }

  private async userRow(userId: string | null | undefined): Promise<Row | null> {
    if (!userId) return null;
    const result = await this.db.query<Row>(`
      SELECT id, status, email_verified, age_verified, age_attested_at, birth_date_attested,
             identity_verified,
             country, country_shared, eligibility_jurisdiction, eligibility_verified_at,
             eligibility_provider_ref, location_verified_at, account_currency,
             timezone, timezone_shared
      FROM users WHERE id = $1`, [userId]);
    return result.rows[0] ?? null;
  }

  async userCurrency(userId: string): Promise<CurrencyCode> {
    const row = await this.userRow(userId);
    return String(row?.account_currency ?? 'USD').trim() || 'USD';
  }

  async stateFor(userId?: string | null): Promise<EligibilityView> {
    const row = await this.userRow(userId);
    const globalFree = await this.globalFreePlayEnabled();
    const country = String(row?.country ?? UNDISCLOSED_COUNTRY).trim() || UNDISCLOSED_COUNTRY;
    const verifiedJurisdiction = row?.eligibility_jurisdiction ? String(row.eligibility_jurisdiction).trim() : null;
    // A selected country is never sufficient for real-money eligibility. It is
    // used only for free-play policy; real money uses verifiedJurisdiction.
    // Country of residence is voluntary and only selects a free-play/test policy.
    // Real-money decisions always require verifiedJurisdiction below.
    const policyCode = verifiedJurisdiction ?? (country || GLOBAL_POLICY);
    const policy = await this.policy(policyCode);
    const platformMode: OperatingMode = this.compliance.testMode ? 'test'
      : this.compliance.realMoneyEnabled ? 'real' : 'free';

    const freeAllowed = globalFree && policy.freePlayAllowed && (!row || String(row.status) === 'active');
    const freeReason = !globalFree ? 'Free play has been disabled by an operator policy.'
      : !policy.freePlayAllowed ? policy.reason
        : row && String(row.status) !== 'active' ? 'Account is not active.'
          : 'Free chess is available internationally without a payment method.';

    const blockers: string[] = [];
    if (!this.compliance.realMoneyEnabled) blockers.push(...this.compliance.blockers);
    if (!row) blockers.push('Sign in before entering a money match.');
    if (row) {
      if (String(row.status) !== 'active') blockers.push('Account is not active.');
      if (!row.email_verified) blockers.push('Verify your email address.');
      if (!row.age_verified) blockers.push('Provider-verified 18+ age check is required.');
      if (!row.identity_verified) blockers.push('Identity verification is required.');
      if (!verifiedJurisdiction || !row.eligibility_verified_at) blockers.push('A verified eligibility jurisdiction is required; a selected country or IP address is not sufficient.');
      if (!row.location_verified_at) blockers.push('Location verification is required for money matches.');
    }
    if (!policy.realMoneyAllowed) blockers.push(policy.reason);
    if (!policy.permittedCompetitionTypes.includes('real')) blockers.push('This jurisdiction does not permit real-money competitions.');
    if (policy.ageVerificationRequired && !row?.age_verified) blockers.push('Age verification is required by this jurisdiction.');
    if (policy.identityVerificationRequired && !row?.identity_verified) blockers.push('Identity verification is required by this jurisdiction.');

    // A provider session that has not been decided yet: the UI shows "waiting
    // for the provider" instead of asking the user to start over.
    let pending = false;
    if (row) {
      // Fail soft: eligibility must not break if the KYC table has not been
      // migrated on a given environment yet.
      try {
        const session = await this.db.query<{ id: string }>(
          `SELECT id FROM kyc_sessions
           WHERE user_id = $1 AND status IN ('created','pending','review')
             AND created_at > now() - interval '24 hours'
           ORDER BY created_at DESC LIMIT 1`, [row.id]);
        pending = session.rows.length > 0;
      } catch {
        pending = false;
      }
    }
    return {
      authenticated: !!row,
      countryOfResidence: country,
      countryShared: Boolean(row?.country_shared),
      verifiedEligibilityJurisdiction: verifiedJurisdiction,
      eligibilityVerifiedAt: row?.eligibility_verified_at ? String(row.eligibility_verified_at) : null,
      accountCurrency: String(row?.account_currency ?? 'USD').trim() || 'USD',
      timezone: String(row?.timezone ?? 'UTC'),
      timezoneShared: Boolean(row?.timezone_shared),
      policyCode,
      policy,
      freePlay: { allowed: freeAllowed, reason: freeReason },
      moneyMatches: {
        allowed: blockers.length === 0,
        blockers: [...new Set(blockers)],
        permittedTypes: policy.permittedCompetitionTypes,
        allowedProviders: policy.allowedProviders,
      },
      verification: {
        emailVerified: Boolean(row?.email_verified),
        ageVerified: Boolean(row?.age_verified),
        // A declaration is not a verification. It is reported separately so the
        // UI can say "declared" instead of borrowing the word "verified".
        ageAttested: Boolean(row?.age_attested_at),
        ageAttestedAt: row?.age_attested_at ? String(row.age_attested_at) : null,
        identityVerified: Boolean(row?.identity_verified),
        jurisdictionVerified: Boolean(verifiedJurisdiction && row?.eligibility_verified_at),
        locationVerified: Boolean(row?.location_verified_at),
        providerConfigured: kycSettings().configured,
        pending,
      },
      platform: {
        mode: platformMode,
        realMoneyEnabled: this.compliance.realMoneyEnabled,
        competitionsEnabled: this.compliance.competitionsEnabled,
      },
    };
  }

  async assertFreePlayAllowed(userId?: string | null): Promise<void> {
    const state = await this.stateFor(userId);
    if (!state.freePlay.allowed) throw forbidden(state.freePlay.reason);
  }

  async assertCompetitionAllowed(userId: string, mode: OperatingMode, stakeCents: number): Promise<void> {
    const state = await this.stateFor(userId);
    if (!state.freePlay.allowed) throw forbidden(state.freePlay.reason);
    if (stakeCents <= 0) return;
    if (mode === 'test') {
      if (!this.compliance.testMode) throw forbidden('Internal test-credit competitions are not enabled.');
      if (!state.policy.permittedCompetitionTypes.includes('test')) {
        throw forbidden(`Internal test-credit competitions are not permitted in ${state.policy.label}: ${state.policy.reason}`);
      }
      return;
    }
    if (mode === 'real') {
      if (!state.moneyMatches.allowed) throw forbidden(`Money matches are not available: ${state.moneyMatches.blockers.join('; ')}`);
      if (!state.policy.permittedCompetitionTypes.includes('real')) throw forbidden('This jurisdiction does not permit real-money competitions.');
      return;
    }
    throw badRequest('A staked match cannot use free mode');
  }

  async assertRealMoneyEligible(userId: string): Promise<void> {
    const state = await this.stateFor(userId);
    if (!state.moneyMatches.allowed) throw forbidden(`Money matches are not available: ${state.moneyMatches.blockers.join('; ')}`);
  }

  async assertPaymentProviderAllowed(userId: string, providerId: string): Promise<void> {
    const state = await this.stateFor(userId);
    if (!state.policy.allowedProviders.includes(providerId)) {
      throw forbidden(`${providerId} is not an approved payment provider for ${state.policy.label}.`);
    }
    if (this.compliance.testMode) {
      if (!state.policy.permittedCompetitionTypes.includes('test')) throw forbidden('Sandbox payments are not permitted in this jurisdiction.');
      return;
    }
    if (!state.moneyMatches.allowed) throw forbidden(`Payments are not available: ${state.moneyMatches.blockers.join('; ')}`);
  }

  async assertAmountWithinPolicy(userId: string, amountCents: number, kind: 'deposit' | 'withdrawal'): Promise<void> {
    const state = await this.stateFor(userId);
    const limit = kind === 'deposit' ? state.policy.depositLimitCents : state.policy.withdrawalLimitCents;
    if (limit !== null && amountCents > limit) {
      throw forbidden(`${state.policy.label} ${kind} limit is ${limit} USD cents.`);
    }
  }


  /**
   * Single writer for provider evidence: age, identity, jurisdiction and
   * location. Callers must have authenticated the source (signed webhook or an
   * audited administrator action) before reaching this point.
   */
  private async writeVerification(
    tx: Queryable,
    userId: string,
    input: {
      ageVerified: boolean;
      identityVerified: boolean;
      jurisdiction: string | null;
      locationVerified: boolean;
      reference: string | null;
    },
  ): Promise<Row> {
    const result = await tx.query<Row>(
      `UPDATE users SET
         age_verified = CASE WHEN $2::boolean THEN TRUE ELSE age_verified END,
         age_verified_at = CASE WHEN $2::boolean THEN now() ELSE age_verified_at END,
         identity_verified = CASE WHEN $3::boolean THEN TRUE ELSE identity_verified END,
         eligibility_jurisdiction = COALESCE($4::char(2), eligibility_jurisdiction),
         eligibility_verified_at = CASE WHEN $4::char(2) IS NOT NULL THEN now() ELSE eligibility_verified_at END,
         eligibility_provider_ref = CASE WHEN $4::char(2) IS NOT NULL THEN $5 ELSE eligibility_provider_ref END,
         location_verified_at = CASE WHEN $4::char(2) IS NOT NULL AND $6::boolean THEN now() ELSE location_verified_at END,
         updated_at = now()
       WHERE id = $1
       RETURNING age_verified, identity_verified, eligibility_jurisdiction`,
      [userId, input.ageVerified, input.identityVerified, input.jurisdiction, input.reference, input.locationVerified],
    );
    if (!result.rows.length) throw notFound('User not found');
    return result.rows[0]!;
  }

  /**
   * Apply a provider webhook decision.
   *
   * The signature has already been verified by the caller. Age is derived by
   * this server from the provider-verified date of birth, which is the point of
   * the integration: the system decides 18+ instead of an operator.
   */
  async applyProviderVerification(input: {
    userId: string;
    provider: string;
    reference: string;
    ageVerified: boolean;
    identityVerified: boolean;
    jurisdiction?: string | null;
    locationVerified?: boolean;
    decision?: Record<string, unknown>;
  }): Promise<{ ageVerified: boolean; identityVerified: boolean; jurisdiction: string | null }> {
    const jurisdiction = input.jurisdiction ? String(input.jurisdiction).trim().toUpperCase() : null;
    if (jurisdiction && !/^[A-Z]{2}$/.test(jurisdiction)) throw badRequest('Invalid verified jurisdiction');
    if (!input.ageVerified && !input.identityVerified && !jurisdiction) {
      throw badRequest('Provider decision contained no verification evidence');
    }
    const locationVerified = Boolean(jurisdiction) && input.locationVerified !== false;
    let applied: Row | undefined;
    await this.db.transaction(async (tx: Queryable) => {
      applied = await this.writeVerification(tx, input.userId, {
        ageVerified: input.ageVerified,
        identityVerified: input.identityVerified,
        jurisdiction,
        locationVerified,
        reference: input.reference,
      });
      await audit(tx, 'eligibility.provider_verified', 'user', input.userId, {
        provider: input.provider,
        reference: input.reference,
        ageVerified: input.ageVerified,
        identityVerified: input.identityVerified,
        jurisdiction,
        locationVerified,
        decision: input.decision ?? {},
      }, { type: 'provider', id: input.provider });
      await notify(tx, input.userId, {
        type: 'verification',
        title: 'Verification complete',
        body: input.ageVerified
          ? 'Your age and identity checks were confirmed automatically.'
          : 'Your identity check was confirmed automatically.',
        link: '/settings#verification',
      });
    });
    this.log.info({
      userId: input.userId, provider: input.provider, ageVerified: input.ageVerified,
      identityVerified: input.identityVerified, jurisdiction,
    }, 'provider verification applied');
    return {
      ageVerified: Boolean(applied?.age_verified),
      identityVerified: Boolean(applied?.identity_verified),
      jurisdiction: applied?.eligibility_jurisdiction ? String(applied.eligibility_jurisdiction).trim() : null,
    };
  }

  /**
   * Self-declared date of birth — the free path.
   *
   * Costs nothing, needs no vendor and needs no operator, which is the point:
   * a player is never left waiting because the identity provider is unfunded.
   * What it buys is honest and limited — a plausible, threshold-checked date of
   * birth recorded as an attestation. It writes no verified flag, so every
   * real-money rule keeps its original meaning and free play stops looking
   * broken.
   */
  async recordAgeAttestation(
    userId: string,
    input: { birthDate: string; confirmed: boolean },
  ): Promise<{ ageAttested: true; age: number; birthDate: string }> {
    if (!input.confirmed) {
      throw badRequest('Confirm that the date of birth you entered is your own');
    }
    const settings = kycSettings();
    const row = await this.userRow(userId);
    if (!row) throw notFound('Account not found');
    if (String(row.status) !== 'active') throw badRequest('An active account is required');
    if (!row.email_verified) {
      throw badRequest('Verify your email address first — that is what makes the declaration attributable to you.');
    }
    if (row.age_verified) {
      throw badRequest('Your age is already verified from a provider record; no declaration is needed.');
    }

    const verdict = validateAgeAttestation({
      birthDate: input.birthDate,
      ageThreshold: settings.ageThreshold,
    });
    if (!verdict.ok) throw badRequest(verdict.message);

    await this.db.transaction(async (tx: Queryable) => {
      await tx.query(
        `UPDATE users SET age_attested_at = now(), birth_date_attested = $2::date, updated_at = now()
         WHERE id = $1`,
        [userId, verdict.birthDate],
      );
      await audit(tx, 'eligibility.age_attested', 'user', userId, {
        birthDate: verdict.birthDate,
        age: verdict.age,
        threshold: settings.ageThreshold,
        source: 'self_declaration',
        verification: false,
      }, { type: 'user', id: userId });
    });
    this.log.info(
      { userId, age: verdict.age, threshold: settings.ageThreshold },
      'age declaration recorded (attestation, not a verified identity check)',
    );
    return { ageAttested: true, age: verdict.age, birthDate: verdict.birthDate };
  }

  /**
   * Operator-recorded verification.
   *
   * The platform deliberately refuses to infer age or identity from a
   * self-declared date or a clicked email link. When no identity vendor is
   * connected, the accountable operator records the attestation here after an
   * out-of-band check (in person, or a provider ticket reference). Every call
   * needs a confirmation, a documented reason, an evidence reference, an
   * administrator session with MFA in production, and is written to the
   * immutable admin-action and audit logs.
   */
  async recordOperatorVerification(
    actorId: string,
    userId: string,
    input: {
      ageVerified: boolean;
      identityVerified: boolean;
      jurisdiction?: string | null;
      locationVerified?: boolean;
      providerReference: string;
      reason: string;
      confirmed: boolean;
    },
  ): Promise<{ ageVerified: boolean; identityVerified: boolean; jurisdiction: string | null }> {
    if (!input.confirmed) throw badRequest('Recording a verification requires explicit confirmation');
    const reason = input.reason.trim();
    if (reason.length < 8) throw badRequest('A documented reason of at least 8 characters is required');
    const reference = input.providerReference.trim();
    if (reference.length < 3) throw badRequest('Record how the check was performed (an evidence reference of at least 3 characters)');
    const jurisdiction = input.jurisdiction ? String(input.jurisdiction).trim().toUpperCase() : null;
    if (jurisdiction && !/^[A-Z]{2}$/.test(jurisdiction)) throw badRequest('Use a two-letter jurisdiction code');
    if (!input.ageVerified && !input.identityVerified && !jurisdiction) {
      throw badRequest('Select at least one check to record');
    }
    const locationVerified = jurisdiction ? input.locationVerified !== false : false;
    const selfAttestation = actorId === userId;
    const outcome = [
      input.ageVerified ? '18+ age' : null,
      input.identityVerified ? 'identity' : null,
      jurisdiction ? `jurisdiction ${jurisdiction}` : null,
    ].filter(Boolean).join(', ');

    await this.db.transaction(async (tx: Queryable) => {
      await this.writeVerification(tx, userId, {
        ageVerified: input.ageVerified,
        identityVerified: input.identityVerified,
        jurisdiction,
        locationVerified,
        reference,
      });
      await adminAction(tx, {
        actorId, action: 'user.verification', targetType: 'user', targetId: userId,
        reason, outcome,
        metadata: {
          ageVerified: input.ageVerified, identityVerified: input.identityVerified,
          jurisdiction, locationVerified, providerReference: reference, selfAttestation,
          attestation: 'operator',
        },
      });
      await audit(tx, 'eligibility.operator_verified', 'user', userId, {
        ageVerified: input.ageVerified, identityVerified: input.identityVerified,
        jurisdiction, locationVerified, providerReference: reference, selfAttestation,
      }, { type: 'admin', id: actorId });
      await notify(tx, userId, {
        type: 'verification',
        title: 'Verification updated',
        body: `The operator recorded ${outcome || 'a verification update'} on your account.`,
        link: '/settings#verification',
      });
    });
    this.log.info({ actorId, userId, outcome, selfAttestation }, 'operator verification recorded');
    const refreshed = await this.userRow(userId);
    return {
      ageVerified: Boolean(refreshed?.age_verified),
      identityVerified: Boolean(refreshed?.identity_verified),
      jurisdiction: refreshed?.eligibility_jurisdiction ? String(refreshed.eligibility_jurisdiction) : null,
    };
  }

  async listPolicies(): Promise<JurisdictionPolicy[]> {
    const result = await this.db.query<Row>('SELECT * FROM jurisdiction_policies ORDER BY code');
    return result.rows.map(policyFromRow);
  }

  async setPolicy(actorId: string, input: JurisdictionPolicyInput, reason: string): Promise<JurisdictionPolicy> {
    const code = input.code.toUpperCase();
    const result = await this.db.transaction(async (tx: Queryable) => {
      const rows = await tx.query<Row>(`
        INSERT INTO jurisdiction_policies
          (code, label, free_play_allowed, real_money_allowed, age_verification_required,
           identity_verification_required, permitted_competition_types, allowed_providers,
           deposit_limit_cents, withdrawal_limit_cents, reason, updated_by, updated_at, version)
        VALUES ($1,$2,$3,$4,$5,$6,$7::text[],$8::text[],$9,$10,$11,$12,now(),1)
        ON CONFLICT (code) DO UPDATE SET
          label = EXCLUDED.label,
          free_play_allowed = EXCLUDED.free_play_allowed,
          real_money_allowed = EXCLUDED.real_money_allowed,
          age_verification_required = EXCLUDED.age_verification_required,
          identity_verification_required = EXCLUDED.identity_verification_required,
          permitted_competition_types = EXCLUDED.permitted_competition_types,
          allowed_providers = EXCLUDED.allowed_providers,
          deposit_limit_cents = EXCLUDED.deposit_limit_cents,
          withdrawal_limit_cents = EXCLUDED.withdrawal_limit_cents,
          reason = EXCLUDED.reason,
          updated_by = EXCLUDED.updated_by,
          updated_at = now(),
          version = jurisdiction_policies.version + 1
        RETURNING *`,
        [code, input.label, input.freePlayAllowed, input.realMoneyAllowed,
          input.ageVerificationRequired, input.identityVerificationRequired,
          input.permittedCompetitionTypes, input.allowedProviders,
          input.depositLimitCents ?? null, input.withdrawalLimitCents ?? null,
          input.reason, actorId],
      );
      await adminAction(tx, {
        actorId, action: 'jurisdiction.policy', targetType: 'jurisdiction_policy', targetId: code,
        reason, outcome: input.realMoneyAllowed ? 'real money permitted' : 'real money restricted',
        metadata: input as unknown as Record<string, unknown>,
      });
      await audit(tx, 'jurisdiction.policy_changed', 'jurisdiction_policy', code,
        input as unknown as Record<string, unknown>, { type: 'admin', id: actorId });
      return policyFromRow(rows.rows[0]);
    });
    this.log.info({ code, actorId }, 'jurisdiction policy updated');
    return result;
  }

  async listExchangeRates(limit = 50): Promise<Row[]> {
    const result = await this.db.query<Row>(`
      SELECT id, from_currency, to_currency, rate::text AS rate, effective_at, source,
             evidence_ref, created_by, created_at
      FROM currency_exchange_rates ORDER BY effective_at DESC LIMIT $1`, [limit]);
    return result.rows;
  }

  async recordExchangeRate(actorId: string, input: ExchangeRateInput, reason: string): Promise<Row> {
    const id = uuid();
    await this.db.transaction(async (tx: Queryable) => {
      await tx.query(
        `INSERT INTO currency_exchange_rates
          (id, from_currency, to_currency, rate, effective_at, source, evidence_ref, created_by)
         VALUES ($1,$2,$3,$4::numeric,$5,$6,$7,$8)`,
        [id, input.fromCurrency, input.toCurrency, input.rate, input.effectiveAt,
          input.source, input.evidenceRef ?? '', actorId],
      );
      await adminAction(tx, {
        actorId, action: 'currency.exchange_rate', targetType: 'currency_exchange_rate', targetId: id,
        reason, outcome: `${input.fromCurrency}/${input.toCurrency} ${input.rate}`,
        metadata: input as unknown as Record<string, unknown>,
      });
    });
    const result = await this.db.query<Row>('SELECT * FROM currency_exchange_rates WHERE id = $1', [id]);
    return result.rows[0];
  }

  /** Returns an explicit, stored conversion quote. It never changes a balance. */
  async quoteConversion(actorId: string, input: { fromCurrency: string; toCurrency: string; amountCents: number }): Promise<Record<string, unknown>> {
    const rateResult = await this.db.query<Row>(`
      SELECT id, from_currency, to_currency, rate::text AS rate, effective_at, source
      FROM currency_exchange_rates
      WHERE from_currency = $1 AND to_currency = $2 AND effective_at <= now()
      ORDER BY effective_at DESC LIMIT 1`, [input.fromCurrency, input.toCurrency]);
    if (!rateResult.rows.length) throw unavailable('No explicit exchange rate is recorded for this currency pair.');
    const rateRow = rateResult.rows[0];
    const rate = String(rateRow.rate);
    const converted = (BigInt(input.amountCents) * rateScaled(rate)) / 1_000_000_000_000n;
    if (converted <= 0n) throw badRequest('Amount is too small to convert at this rate.');
    const id = uuid();
    await this.db.query(
      `INSERT INTO currency_conversion_quotes
        (id, from_currency, to_currency, amount_cents, rate_exchange_id, rate,
         converted_cents, source, applied, created_by)
       VALUES ($1,$2,$3,$4,$5,$6::numeric,$7,$8,FALSE,$9)`,
      [id, input.fromCurrency, input.toCurrency, input.amountCents, rateRow.id,
        rate, Number(converted), String(rateRow.source), actorId],
    );
    return {
      id, fromCurrency: input.fromCurrency, toCurrency: input.toCurrency,
      amountCents: input.amountCents, rate, convertedCents: Number(converted),
      effectiveAt: String(rateRow.effective_at), source: String(rateRow.source),
      applied: false, warning: 'Quote only. No wallet balance was converted; posting a conversion requires a separate audited multi-currency journal.',
    };
  }

  async listConversionQuotes(limit = 50): Promise<Row[]> {
    const result = await this.db.query<Row>(`
      SELECT * FROM currency_conversion_quotes ORDER BY created_at DESC LIMIT $1`, [limit]);
    return result.rows;
  }
}
