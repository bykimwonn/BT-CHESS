import type { Database, Queryable, Row } from '../db/client.js';
import { env } from '../config/env.js';
import type { ComplianceState } from '../config/compliance.js';
import type { EligibilityService } from '../eligibility/service.js';
import type { AuthService } from '../auth/service.js';
import type { FairPlayService } from '../fairplay/service.js';
import { LedgerService } from '../finance/ledger.js';
import { audit, notify } from '../services/audit.js';
import { notifyAdminEmail, playerName } from '../services/admin-alerts.js';
import { badRequest, conflict, forbidden, notFound, unavailable } from '../services/errors.js';
import { uuid } from '../services/ids.js';
import { formatMoney, type OperatorProviders, type PayoutFeeRuleView, type PayoutProvider, type PayoutQuoteView } from '../../shared/contracts.js';
import {
  computePayout, isFreeTierRates, paidFallbackRule, providerCeilingCents, ruleForAmount,
} from './payoutFees.js';

type MobileProvider = PayoutProvider;
interface RequestInput { provider: MobileProvider; legalName: string; mobileMoneyNumber: string; amountCents: number; approvalCode?: string; confirmed?: boolean }
interface OperatorProfile { operatorName: string; operatorNumber: string }
interface StoredOperatorDetails {
  operatorName?: string;
  operatorNumber?: string;
  providers?: Partial<Record<MobileProvider, Partial<OperatorProfile>>>;
  supportPhone?: string;
  supportEmail?: string;
  depositNotice?: string;
  withdrawalNotice?: string;
}
/**
 * What the player is told before they agree to a payout. Every figure is
 * computed here, never in the browser: `amountCents` leaves the wallet,
 * `netCents` is what the operator must send, and the difference is the
 * provider fee plus IMTT that the player effectively pays.
 */
export interface WithdrawalPreview {
  provider: MobileProvider;
  requestedCents: number;
  amountCents: number;
  feeCents: number;
  netCents: number;
  availableCents: number;
  remainingCents: number;
  cappedByBalance: boolean;
  payoutWindowHours: number;
  notice: string;
  providerFeeBps: number;
  imttBps: number;
  bufferCents: number;
  effectiveBps: number;
  isFreeTier: boolean;
  freeTierExhausted: boolean;
  minCents: number;
  maxCents: number;
}
const PROVIDER_LABEL: Record<MobileProvider, string> = { ecocash: 'EcoCash', innbucks: 'InnBucks' };
/**
 * How many open fair-play reviews sit on staked games this player won. A payout is
 * held while any exist: money leaving the platform is the one moment a review must
 * be looked at, and deposits or free games are never affected.
 */
const FAIR_PLAY_HOLD_COUNT = `(
  SELECT COUNT(*)::int FROM match_reviews mr JOIN games g ON g.id = mr.game_id
   WHERE mr.status IN ('open','reviewing') AND g.status = 'finished'
     AND g.terms IS NOT NULL AND COALESCE((g.terms->>'stakeCents')::int, 0) > 0
     AND ((g.white_id = u.id AND g.result = 'white') OR (g.black_id = u.id AND g.result = 'black'))
) + (
  -- An account-level hold counts as one, whatever its last staked game did. A
  -- player on a losing run is still under review, and the queue has to say so
  -- before an operator presses Pay.
  SELECT COALESCE((
    SELECT CASE WHEN p.status = 'restricted' OR p.tier IN ('restrict','review') THEN 1 ELSE 0 END::int
      FROM player_fair_play_state p WHERE p.user_id = u.id
  ), 0)
)`;
const phoneValid = /^\+2637\d{8}$/;
const providerValid = (value: unknown): value is MobileProvider => value === 'ecocash' || value === 'innbucks';

function rowToRule(row: Row): PayoutFeeRuleView {
  return {
    id: String(row.id),
    provider: String(row.provider) as MobileProvider,
    minCents: Number(row.min_cents),
    maxCents: Number(row.max_cents),
    providerFeeBps: Number(row.provider_fee_bps),
    imttBps: Number(row.imtt_bps),
    bufferCents: Number(row.buffer_cents),
    active: row.active !== false,
    updatedAt: new Date(String(row.updated_at)).toISOString(),
  };
}

export class ManualMobileMoneyService {
  constructor(private readonly db: Database, private readonly ledger: LedgerService, private readonly compliance: ComplianceState,
    private readonly eligibility: EligibilityService, private readonly auth: AuthService,
    /** Optional so a payout service can be built without the fair-play wiring in tests. */
    private readonly fairPlay?: FairPlayService) {}

  enabled(): boolean { return env.mobileMoneyManualEnabled; }

  async operatorDetails(): Promise<StoredOperatorDetails> {
    const result = await this.db.query<Row>("SELECT value FROM platform_config WHERE key='mobile_money_operator_details'");
    return (result.rows[0]?.value ?? {}) as StoredOperatorDetails;
  }

  /** Supplier defaults, used until an administrator overrides them. */
  private defaultsByProvider(): OperatorProviders {
    return {
      ecocash: { operatorName: env.mobileMoneyOperatorName, operatorNumber: env.mobileMoneyOperatorNumber },
      innbucks: { operatorName: env.mobileMoneyInnBucksOperatorName, operatorNumber: env.mobileMoneyInnBucksOperatorNumber },
    };
  }

  /**
   * The deposit identity for each provider. EcoCash and InnBucks are separate
   * wallets with separate numbers, so a player must never be told to send to the
   * wrong one. Precedence: stored per-provider value → legacy single value (which
   * has always been the EcoCash number) → environment default.
   */
  async providerDetails(): Promise<OperatorProviders> {
    const stored = await this.operatorDetails();
    const defaults = this.defaultsByProvider();
    const legacy = {
      operatorName: typeof stored.operatorName === 'string' ? stored.operatorName.trim() : '',
      operatorNumber: typeof stored.operatorNumber === 'string' ? stored.operatorNumber.trim() : '',
    };
    const pick = (provider: MobileProvider, fallback: OperatorProfile): OperatorProfile => {
      const entry = stored.providers?.[provider] ?? {};
      const name = typeof entry.operatorName === 'string' ? entry.operatorName.trim() : '';
      const number = typeof entry.operatorNumber === 'string' ? entry.operatorNumber.trim() : '';
      return { operatorName: name || fallback.operatorName, operatorNumber: number || fallback.operatorNumber };
    };
    return {
      ecocash: pick('ecocash', {
        operatorName: legacy.operatorName || defaults.ecocash.operatorName,
        operatorNumber: legacy.operatorNumber || defaults.ecocash.operatorNumber,
      }),
      innbucks: pick('innbucks', defaults.innbucks),
    };
  }

  async publicConfig(): Promise<Record<string, unknown>> {
    const details = await this.operatorDetails();
    const providers = await this.providerDetails();
    const rules = await this.loadRules(this.db);
    const limits = (Object.keys(PROVIDER_LABEL) as MobileProvider[]).reduce<Record<string, { minCents: number; maxCents: number } | null>>((acc, provider) => {
      acc[provider] = providerCeilingCents(rules.filter((rule) => rule.provider === provider));
      return acc;
    }, {});
    return {
      enabled: this.enabled(),
      // Backwards compatible: the top-level pair has always been the EcoCash one.
      operatorName: providers.ecocash.operatorName,
      operatorNumber: providers.ecocash.operatorNumber,
      providers,
      supportPhone: details.supportPhone ?? process.env.MOBILE_MONEY_SUPPORT_PHONE ?? '+263783291237',
      supportEmail: details.supportEmail ?? process.env.MOBILE_MONEY_SUPPORT_EMAIL ?? 'bykimtann@gmail.com',
      depositNotice: details.depositNotice ?? process.env.MOBILE_MONEY_DEPOSIT_NOTICE ?? 'Verified within 10–30 minutes during active hours',
      withdrawalNotice: details.withdrawalNotice ?? process.env.MOBILE_MONEY_WITHDRAWAL_NOTICE ?? 'Processed daily at 12:00 PM and 6:00 PM',
      approvalWindowHours: env.mobileMoneyApprovalWindowHours,
      payoutWindowHours: env.mobileMoneyPayoutWindowHours,
      freeTierDailyCap: env.mobileMoneyFreeTierDailyCap,
      limits,
      mode: this.compliance.testMode ? 'test' : this.compliance.realMoneyEnabled ? 'real' : 'free',
      realMoneyAllowed: this.compliance.realMoneyEnabled,
    };
  }

  async updateOperatorDetails(actorId: string, input: StoredOperatorDetails & { providers: OperatorProviders }): Promise<void> {
    const providers: OperatorProviders = {
      ecocash: { operatorName: input.providers.ecocash.operatorName, operatorNumber: input.providers.ecocash.operatorNumber },
      innbucks: { operatorName: input.providers.innbucks.operatorName, operatorNumber: input.providers.innbucks.operatorNumber },
    };
    const value: StoredOperatorDetails = {
      ...input,
      providers,
      // Kept in sync so older clients that read the single pair still see EcoCash.
      operatorName: providers.ecocash.operatorName,
      operatorNumber: providers.ecocash.operatorNumber,
    };
    await this.db.transaction(async (tx) => {
      await tx.query(`INSERT INTO platform_config (key,value,updated_by,updated_at,version) VALUES ('mobile_money_operator_details',$1::jsonb,$2,now(),1)
        ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value,updated_by=EXCLUDED.updated_by,updated_at=now(),version=platform_config.version+1`,
        [JSON.stringify(value), actorId]);
      await audit(tx, 'manual_money.settings_updated', 'platform_config', 'mobile_money_operator_details',
        { providers, supportEmail: value.supportEmail, supportPhone: value.supportPhone }, { type: 'admin', id: actorId });
    });
  }

  // ------------------------------------------------------- payout fee rules
  private async loadRules(runner: Queryable, provider?: MobileProvider): Promise<PayoutFeeRuleView[]> {
    const result = await runner.query<Row>(
      `SELECT id,provider,min_cents,max_cents,provider_fee_bps,imtt_bps,buffer_cents,active,updated_at
         FROM payout_fee_rules ${provider ? 'WHERE provider = $1' : ''}
        ORDER BY provider, min_cents`,
      provider ? [provider] : [],
    );
    return result.rows.map(rowToRule);
  }

  async feeRules(): Promise<{ items: PayoutFeeRuleView[]; freeTierDailyCap: number }> {
    return { items: await this.loadRules(this.db), freeTierDailyCap: env.mobileMoneyFreeTierDailyCap };
  }

  async updatePayoutFeeRule(actorId: string, id: string, input: { providerFeeBps: number; imttBps: number; bufferCents: number }): Promise<PayoutFeeRuleView> {
    return this.db.transaction(async (tx) => {
      const existing = await tx.query<Row>('SELECT * FROM payout_fee_rules WHERE id=$1 FOR UPDATE', [id]);
      const rule = existing.rows[0];
      if (!rule) throw notFound('Payout fee band not found');
      if (input.bufferCents >= Number(rule.min_cents)) {
        throw badRequest(`The buffer must be smaller than this band's smallest payout (${formatMoney(Number(rule.min_cents))}); otherwise nothing would be sent.`);
      }
      const updated = await tx.query<Row>(
        `UPDATE payout_fee_rules SET provider_fee_bps=$2, imtt_bps=$3, buffer_cents=$4, updated_at=now(), updated_by=$5
          WHERE id=$1 RETURNING id,provider,min_cents,max_cents,provider_fee_bps,imtt_bps,buffer_cents,active,updated_at`,
        [id, input.providerFeeBps, input.imttBps, input.bufferCents, actorId],
      );
      await audit(tx, 'payout_fee_rule.updated', 'payout_fee_rule', id, {
        provider: String(rule.provider),
        before: { providerFeeBps: Number(rule.provider_fee_bps), imttBps: Number(rule.imtt_bps), bufferCents: Number(rule.buffer_cents) },
        after: input,
      }, { type: 'admin', id: actorId });
      return rowToRule(updated.rows[0]);
    });
  }

  private async freeTierUsage(runner: Queryable, userId: string, provider: MobileProvider): Promise<number> {
    const result = await runner.query<Row>(
      `SELECT COUNT(*)::int AS used FROM withdrawal_requests
        WHERE user_id=$1 AND provider=$2 AND is_free_tier AND created_at > now() - interval '24 hours'`,
      [userId, provider],
    );
    return Number(result.rows[0]?.used ?? 0);
  }

  /**
   * The one place a payout is priced. Free-tier payouts are limited per player
   * per provider in a rolling 24 hours so a $20 payout cannot be split into four
   * $5 sends; once the allowance is used the provider's standard band applies and
   * the quote says so.
   */
  async payoutQuote(provider: MobileProvider, amountCents: number, options: { userId?: string; runner?: Queryable } = {}): Promise<PayoutQuoteView> {
    if (!providerValid(provider)) throw badRequest('Choose EcoCash or InnBucks.');
    if (!Number.isSafeInteger(amountCents) || amountCents < 1) throw badRequest('Enter an amount of at least USD 1.00.');
    const label = PROVIDER_LABEL[provider];
    const runner = options.runner ?? this.db;
    const rules = await this.loadRules(runner, provider);
    const ceiling = providerCeilingCents(rules);
    if (!ceiling) throw unavailable(`No ${label} payout bands are configured; payouts are paused.`);
    if (amountCents < ceiling.minCents) throw badRequest(`The smallest payout is ${formatMoney(ceiling.minCents)}.`);
    if (amountCents > ceiling.maxCents) {
      throw badRequest(`${label} payouts are limited to ${formatMoney(ceiling.maxCents)} per transfer. Lower the amount to continue.`);
    }
    const matched = ruleForAmount(rules, amountCents);
    if (!matched) throw badRequest(`No ${label} payout band covers ${formatMoney(amountCents)}. Ask the operator to check the fee rules.`);

    let applied = matched;
    let isFreeTier = isFreeTierRates(matched);
    let freeTierExhausted = false;
    let freeTierRemaining: number | null = null;
    const cap = env.mobileMoneyFreeTierDailyCap;
    if (cap > 0 && isFreeTier) {
      if (options.userId) {
        const used = await this.freeTierUsage(runner, options.userId, provider);
        freeTierRemaining = Math.max(0, cap - used);
        if (used >= cap) {
          const fallback = paidFallbackRule(rules);
          if (fallback) {
            applied = fallback;
            isFreeTier = false;
            freeTierExhausted = true;
            freeTierRemaining = 0;
          }
        }
      } else {
        freeTierRemaining = cap;
      }
    }

    const math = computePayout({
      requestedCents: amountCents,
      providerFeeBps: applied.providerFeeBps,
      imttBps: applied.imttBps,
      bufferCents: applied.bufferCents,
    });
    if (math.netSendCents < 1) {
      throw badRequest(`That fee band would send nothing at ${formatMoney(amountCents)}. Choose a larger amount or ask the operator to review the buffer.`);
    }
    return {
      provider,
      ruleId: applied.id,
      requestedCents: math.requestedCents,
      netSendCents: math.netSendCents,
      feeCents: math.feeCents,
      providerFeeBps: math.providerFeeBps,
      imttBps: math.imttBps,
      bufferCents: math.bufferCents,
      effectiveBps: math.effectiveBps,
      isFreeTier,
      freeTierExhausted,
      freeTierRemaining,
      minCents: ceiling.minCents,
      maxCents: ceiling.maxCents,
    };
  }

  private assertRequestAllowed(): boolean {
    if (!env.mobileMoneyManualEnabled) throw unavailable('Manual mobile-money requests are disabled by the operator.');
    if (this.compliance.testMode) return true;
    if (!this.compliance.realMoneyEnabled) throw forbidden(`Manual money requests are unavailable: ${this.compliance.blockers.join('; ')}`);
    return false;
  }

  private validate(input: RequestInput): RequestInput {
    const legalName = input.legalName.trim();
    const mobileMoneyNumber = input.mobileMoneyNumber.trim();
    if (!providerValid(input.provider)) throw badRequest('Choose EcoCash or InnBucks.');
    if (legalName.length < 2 || legalName.length > 120) throw badRequest('Enter your full legal name (2–120 characters).');
    if (!phoneValid.test(mobileMoneyNumber)) throw badRequest('Use a Zimbabwe mobile number in +2637XXXXXXXX format.');
    if (!Number.isSafeInteger(input.amountCents) || input.amountCents < 100 || input.amountCents > 10_000_000) throw badRequest('Amount must be between USD 1 and USD 100,000.');
    return { ...input, legalName, mobileMoneyNumber, approvalCode: input.approvalCode?.trim() };
  }

  async updateProfile(userId: string, input: Pick<RequestInput,'legalName'|'mobileMoneyNumber'|'provider'>): Promise<void> {
    const data = this.validate({ ...input, amountCents: 100 });
    await this.db.query(`UPDATE users SET legal_name=$2,mobile_money_number=$3,mobile_money_provider=$4,updated_at=now() WHERE id=$1`,
      [userId, data.legalName, data.mobileMoneyNumber, data.provider]);
  }

  async profile(userId: string): Promise<Row> {
    const result = await this.db.query<Row>('SELECT legal_name,mobile_money_number,mobile_money_provider FROM users WHERE id=$1',[userId]);
    if (!result.rows[0]) throw notFound('User not found');
    return result.rows[0];
  }

  async requestDeposit(userId: string, input: RequestInput): Promise<Row> {
    const testMode = this.assertRequestAllowed();
    if (!testMode) await this.eligibility.assertRealMoneyEligible(userId);
    const data = this.validate(input);
    const code = data.approvalCode?.trim();
    if (!code) throw badRequest('Enter the mobile-money transaction reference shown on your receipt.');
    let created: Row;
    try {
      created = await this.db.transaction(async (tx) => {
        await tx.query(`UPDATE users SET legal_name=$2,mobile_money_number=$3,mobile_money_provider=$4,updated_at=now() WHERE id=$1`,
          [userId, data.legalName, data.mobileMoneyNumber, data.provider]);
        const row = await tx.query<Row>(`INSERT INTO deposit_requests
          (id,user_id,provider,legal_name,mobile_money_number,amount_cents,approval_code,test_mode)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
          [uuid(),userId,data.provider,data.legalName,data.mobileMoneyNumber,data.amountCents,code,testMode]);
        await audit(tx,'manual_deposit.requested','deposit_request',String(row.rows[0].id),{provider:data.provider,amountCents:data.amountCents,testMode},{type:'user',id:userId});
        return row.rows[0];
      });
    } catch (error) {
      if ((error as { code?: string }).code === '23505') throw conflict('That mobile-money transaction reference has already been submitted.');
      throw error;
    }
    // Best effort and after the fact: the request is already saved, so the
    // operator's inbox can never change the answer the player receives.
    void notifyAdminEmail({
      subject: 'Manual deposit waiting for approval',
      fields: [
        { label: 'Player', value: await playerName(this.db, userId) },
        { label: 'Action', value: 'Manual mobile-money deposit requested' },
        { label: 'Amount', value: formatMoney(data.amountCents) },
        { label: 'Provider', value: data.provider },
        { label: 'Test mode', value: testMode ? 'yes — no cash value' : 'no' },
      ],
      path: '/admin',
    });
    return created;
  }

  /**
   * The payout summary a player must see and agree to before the hold is placed.
   * Withdrawals are now priced in bands: EcoCash is free up to $5 and 1.3% + 2%
   * IMTT above it, InnBucks is 1% up to $5 and 3% + 2% IMTT above it, and the
   * provider is paid out of what the operator sends, so the player sees exactly
   * what lands before anything is reserved.
   */
  async withdrawalPreview(userId: string, input: { provider: MobileProvider; amountCents: number; legalName?: string; mobileMoneyNumber?: string }): Promise<WithdrawalPreview> {
    if (!providerValid(input.provider)) throw badRequest('Choose EcoCash or InnBucks.');
    if (!Number.isSafeInteger(input.amountCents) || input.amountCents < 100) throw badRequest('Enter an amount of at least USD 1.00.');
    const wallet = await this.ledger.walletView(userId);
    const available = Number(wallet.availableCents ?? 0);
    const amount = Math.min(input.amountCents, available);
    if (amount < 100) throw badRequest(`Your withdrawable balance is ${formatMoney(available)}; payouts start at USD 1.00.`);
    const details = await this.operatorDetails();
    const quote = await this.payoutQuote(input.provider, amount, { userId });
    return {
      provider: input.provider,
      requestedCents: input.amountCents,
      amountCents: amount,
      feeCents: quote.feeCents,
      netCents: quote.netSendCents,
      availableCents: available,
      remainingCents: Math.max(0, available - amount),
      cappedByBalance: input.amountCents > available,
      payoutWindowHours: env.mobileMoneyPayoutWindowHours,
      notice: String(details.withdrawalNotice ?? process.env.MOBILE_MONEY_WITHDRAWAL_NOTICE ?? 'Processed daily at 12:00 PM and 6:00 PM'),
      providerFeeBps: quote.providerFeeBps,
      imttBps: quote.imttBps,
      bufferCents: quote.bufferCents,
      effectiveBps: quote.effectiveBps,
      isFreeTier: quote.isFreeTier,
      freeTierExhausted: quote.freeTierExhausted,
      minCents: quote.minCents,
      maxCents: quote.maxCents,
    };
  }

  async requestWithdrawal(userId: string, input: RequestInput): Promise<Row> {
    const testMode = this.assertRequestAllowed();
    if (testMode) throw forbidden('Demo/test credits have no cash value and cannot be withdrawn.');
    await this.eligibility.assertRealMoneyEligible(userId);
    if (input.confirmed !== true) throw badRequest('Review the payout summary and confirm it before requesting a withdrawal.');
    const data = this.validate(input);
    const preview = await this.withdrawalPreview(userId, data);
    if (preview.amountCents < data.amountCents) throw badRequest(`Your withdrawable balance is ${formatMoney(preview.availableCents)}. Reduce the amount and confirm the new summary.`);
    const payoutReference = `MMO-${uuid().replaceAll('-','').slice(0,16).toUpperCase()}`;
    const id = uuid();
    const currency = 'USD';
    const requested = await this.db.transaction(async (tx) => {
      const userRows = await tx.query<Row>('SELECT status FROM users WHERE id=$1 FOR UPDATE',[userId]);
      if (!userRows.rows[0] || userRows.rows[0].status !== 'active') throw forbidden('Your account cannot request a withdrawal.');
      await tx.query(`UPDATE users SET legal_name=$2,mobile_money_number=$3,mobile_money_provider=$4,updated_at=now() WHERE id=$1`,
        [userId,data.legalName,data.mobileMoneyNumber,data.provider]);
      // Re-price inside the transaction, after the player row is locked, so the
      // free-tier count cannot race and the snapshot matches what is inserted.
      const quote = await this.payoutQuote(data.provider, data.amountCents, { userId, runner: tx });
      const accounts = await this.ledger.ensureUserAccounts(tx,userId,currency);
      const hold = await this.ledger.postTransaction({
        type:'withdrawal_hold',currency,reference:payoutReference,idempotencyKey:`manual-withdrawal-hold:${id}`,
        description:`Manual mobile-money withdrawal hold (${data.provider})`,
        entries:[{accountId:accounts.availableId,amountCents:-data.amountCents},{accountId:accounts.reservedId,amountCents:data.amountCents}],
        createdBy:userId,metadata:{manualMobileMoney:true,payoutReference,provider:data.provider,netSendCents:quote.netSendCents,feeCents:quote.feeCents},
      },tx);
      await tx.query(`INSERT INTO withdrawal_requests
        (id,user_id,provider,legal_name,mobile_money_number,amount_cents,payout_reference,approval_code,status,ledger_transaction_id,
         net_send_cents,fee_cents,provider_fee_bps,imtt_bps,buffer_cents,is_free_tier,fee_rule_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$7,'pending',$8,$9,$10,$11,$12,$13,$14,$15)`,
        [id,userId,data.provider,data.legalName,data.mobileMoneyNumber,data.amountCents,payoutReference,hold.id,
          quote.netSendCents,quote.feeCents,quote.providerFeeBps,quote.imttBps,quote.bufferCents,quote.isFreeTier,quote.ruleId]);
      await audit(tx,'manual_withdrawal.requested','withdrawal_request',id,{
        provider:data.provider,amountCents:data.amountCents,payoutReference,
        netSendCents:quote.netSendCents,feeCents:quote.feeCents,isFreeTier:quote.isFreeTier,
        freeTierExhausted:quote.freeTierExhausted,providerFeeBps:quote.providerFeeBps,imttBps:quote.imttBps,
      },{type:'user',id:userId});
      return {id,payout_reference:payoutReference,provider:data.provider,amount_cents:data.amountCents,
        net_send_cents:quote.netSendCents,fee_cents:quote.feeCents,is_free_tier:quote.isFreeTier,status:'pending'};
    });
    void notifyAdminEmail({
      subject: 'Manual withdrawal waiting for payout',
      fields: [
        { label: 'Player', value: await playerName(this.db, userId) },
        { label: 'Action', value: 'Manual mobile-money withdrawal requested' },
        { label: 'Amount', value: formatMoney(Number(requested.amount_cents)) },
        { label: 'Send', value: formatMoney(Number(requested.net_send_cents)) },
        { label: 'Provider', value: String(requested.provider) },
        { label: 'Reference', value: String(requested.payout_reference) },
      ],
      path: '/admin',
    });
    return requested;
  }

  async history(userId: string): Promise<{deposits:Row[];withdrawals:Row[]}> {
    const [deposits,withdrawals]=await Promise.all([
      this.db.query<Row>('SELECT id,provider,amount_cents,approval_code,status,test_mode,created_at,reviewed_at,review_reason FROM deposit_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100',[userId]),
      this.db.query<Row>('SELECT id,provider,amount_cents,net_send_cents,fee_cents,is_free_tier,payout_reference,status,test_mode,created_at,reviewed_at,review_reason FROM withdrawal_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100',[userId]),
    ]);
    return {deposits:deposits.rows,withdrawals:withdrawals.rows};
  }

  async queue(search = ''): Promise<{deposits:Row[];withdrawals:Row[]}> {
    const term=`%${search.trim().replaceAll('%','\\%').replaceAll('_','\\_')}%`;
    const [deposits,withdrawals]=await Promise.all([
      this.db.query<Row>(`SELECT d.*,u.username FROM deposit_requests d JOIN users u ON u.id=d.user_id
        WHERE d.status='pending' AND ($1='' OR d.approval_code ILIKE $2 OR d.legal_name ILIKE $2 OR d.mobile_money_number ILIKE $2 OR u.username ILIKE $2)
        ORDER BY d.created_at ASC LIMIT 250`,[search.trim(),term]),
      this.db.query<Row>(`SELECT w.*,u.username,${FAIR_PLAY_HOLD_COUNT} AS fair_play_holds
        FROM withdrawal_requests w JOIN users u ON u.id=w.user_id
        WHERE w.status='pending' AND ($1='' OR w.payout_reference ILIKE $2 OR w.legal_name ILIKE $2 OR w.mobile_money_number ILIKE $2 OR u.username ILIKE $2)
        ORDER BY w.created_at ASC LIMIT 250`,[search.trim(),term]),
    ]);
    return {deposits:deposits.rows,withdrawals:withdrawals.rows};
  }

  async approveDeposit(actorId:string,id:string,reason:string):Promise<void>{
    await this.db.transaction(async(tx)=>{
      const result=await tx.query<Row>('SELECT * FROM deposit_requests WHERE id=$1 FOR UPDATE',[id]);
      const row=result.rows[0]; if(!row) throw notFound('Deposit request not found');
      if(String(row.user_id)===actorId) throw forbidden('You cannot approve your own deposit request.');
      if(row.status!=='pending') throw conflict('This deposit request has already been reviewed.');
      const accounts=await this.ledger.ensureUserAccounts(tx,String(row.user_id),'USD');
      const external=await this.ledger.systemAccountId(tx,'USD','external');
      const amount=Number(row.amount_cents);
      const journal=await this.ledger.postTransaction({
        type:row.test_mode?'test_credit_grant':'deposit_credit',currency:'USD',reference:`MMD-${id}`,
        idempotencyKey:`manual-deposit-approve:${id}`,
        description:row.test_mode?'Manual mobile-money demo credit — no cash value':'Manually verified mobile-money deposit',
        entries:[{accountId:external,amountCents:-amount},{accountId:accounts.availableId,amountCents:amount}],
        createdBy:actorId,metadata:{manualMobileMoney:true,provider:row.provider,approvalCode:row.approval_code,testMode:row.test_mode},
      },tx);
      await tx.query(`UPDATE deposit_requests SET status='approved',reviewed_by=$2,review_reason=$3,reviewed_at=now(),ledger_transaction_id=$4 WHERE id=$1`,[id,actorId,reason,journal.id]);
      await notify(tx,String(row.user_id),{type:'deposit_approved',title:'Mobile-money deposit approved',body:`${formatMoney(amount)} was credited to your wallet.`,link:'/wallet'});
      await audit(tx,'manual_deposit.approved','deposit_request',id,{amountCents:amount,reason,ledgerTransactionId:journal.id},{type:'admin',id:actorId});
    });
  }

  async rejectDeposit(actorId:string,id:string,reason:string):Promise<void>{
    await this.db.transaction(async(tx)=>{
      const result=await tx.query<Row>('SELECT * FROM deposit_requests WHERE id=$1 FOR UPDATE',[id]); const row=result.rows[0];
      if(!row) throw notFound('Deposit request not found'); if(String(row.user_id)===actorId) throw forbidden('You cannot reject your own deposit request.');
      if(row.status!=='pending') throw conflict('This deposit request has already been reviewed.');
      await tx.query(`UPDATE deposit_requests SET status='rejected',reviewed_by=$2,review_reason=$3,reviewed_at=now() WHERE id=$1`,[id,actorId,reason]);
      await notify(tx,String(row.user_id),{type:'deposit_rejected',title:'Mobile-money deposit not approved',body:`Your request needs review: ${reason}`,link:'/wallet'});
      await audit(tx,'manual_deposit.rejected','deposit_request',id,{reason},{type:'admin',id:actorId});
    });
  }

  /**
   * The account-level fair-play state, in the words an operator needs. `review`
   * and `restrict` both hold a payout; a cleared or merely watched account does
   * not, so a player is never punished by a monitor-only flag.
   */
  private async accountFairPlayHold(userId: string): Promise<'under review' | 'restricted' | null> {
    const state = await this.db.query<Row>(
      'SELECT status, tier FROM player_fair_play_state WHERE user_id = $1', [userId],
    );
    const row = state.rows[0];
    if (!row) return null;
    if (String(row.status) === 'restricted' || String(row.tier) === 'restrict') return 'restricted';
    if (String(row.tier) === 'review') return 'under review';
    return null;
  }

  async markWithdrawalPaid(actorId:string,id:string,reason:string,payoutCode:string,options:{confirmFairPlay?:boolean}={}):Promise<void>{
    const code = String(payoutCode ?? '').trim();
    if (code.length < 4) throw badRequest('Record the mobile-money confirmation code from the payout receipt (at least 4 characters).');
    if(!this.compliance.realMoneyEnabled) throw forbidden(`Manual payouts remain blocked: ${this.compliance.blockers.join('; ')}`);
    // A payout is the last chance to notice an open fair-play review. The
    // administrator sees the hold and has to confirm it explicitly; the review
    // itself is never resolved automatically by paying.
    const owner = await this.db.query<Row>('SELECT user_id FROM withdrawal_requests WHERE id=$1',[id]);
    const playerId = owner.rows.length ? String(owner.rows[0].user_id) : '';
    const holds = playerId && this.fairPlay ? await this.fairPlay.openStakedWinReviews(playerId) : [];
    // Two independent reasons to stop: an open review on a staked win, and an
    // account-level fair-play state. The second one matters even when the player
    // is on a losing streak — a restricted account is restricted regardless of
    // which way its last staked game went, so the payout waits for a person.
    const accountHold = playerId ? await this.accountFairPlayHold(playerId) : null;
    if ((holds.length || accountHold) && !options.confirmFairPlay) {
      throw conflict(holds.length
        ? `This player has an open fair-play review on a staked win (${holds.length}). Review it, then confirm the hold to release this payout.`
        : `This player's account is ${accountHold} for fair play. Review it, then confirm the hold to release this payout.`);
    }
    await this.db.transaction(async(tx)=>{
      const result=await tx.query<Row>('SELECT * FROM withdrawal_requests WHERE id=$1 FOR UPDATE',[id]); const row=result.rows[0];
      if(!row) throw notFound('Withdrawal request not found'); if(String(row.user_id)===actorId) throw forbidden('You cannot pay your own withdrawal request.');
      if(row.status!=='pending') throw conflict('This withdrawal request has already been reviewed.');
      const amount=Number(row.amount_cents), accounts=await this.ledger.ensureUserAccounts(tx,String(row.user_id),'USD');
      const external=await this.ledger.systemAccountId(tx,'USD','external');
      // The wallet deduction is the full requested amount; the operator sends
      // `net_send_cents` from their own wallet and the rest covers the provider
      // fee and IMTT. The ledger sees the same outflow it always did.
      const journal=await this.ledger.postTransaction({type:'withdrawal_complete',currency:'USD',reference:`MMWP-${id}`,idempotencyKey:`manual-withdrawal-paid:${id}`,
        description:`Manually confirmed ${row.provider} payout`,entries:[{accountId:accounts.reservedId,amountCents:-amount},{accountId:external,amountCents:amount}],createdBy:actorId,
        metadata:{manualMobileMoney:true,payoutReference:row.payout_reference,provider:row.provider,netSendCents:Number(row.net_send_cents),feeCents:Number(row.fee_cents)}},tx);
      await tx.query(`UPDATE withdrawal_requests SET status='paid',reviewed_by=$2,review_reason=$3,reviewed_at=now(),ledger_transaction_id=$4,approval_code=$5 WHERE id=$1`,[id,actorId,reason,journal.id,code]);
      await notify(tx,String(row.user_id),{type:'withdrawal_paid',title:'Mobile-money payout sent',body:`${formatMoney(Number(row.net_send_cents))} was sent to ${String(row.provider)}. Confirmation code ${code}.`,link:'/wallet'});
      await audit(tx,'manual_withdrawal.paid','withdrawal_request',id,{amountCents:amount,netSendCents:Number(row.net_send_cents),feeCents:Number(row.fee_cents),reason,payoutCode:code,payoutReference:row.payout_reference,ledgerTransactionId:journal.id,fairPlayHolds:holds.length,fairPlayAccountHold:accountHold,fairPlayOverride:(holds.length>0||Boolean(accountHold))&&options.confirmFairPlay===true},{type:'admin',id:actorId});
    });
  }

  async rejectWithdrawal(actorId:string,id:string,reason:string):Promise<void>{
    await this.db.transaction(async(tx)=>{
      const result=await tx.query<Row>('SELECT * FROM withdrawal_requests WHERE id=$1 FOR UPDATE',[id]); const row=result.rows[0];
      if(!row) throw notFound('Withdrawal request not found'); if(String(row.user_id)===actorId) throw forbidden('You cannot reject your own withdrawal request.');
      if(row.status!=='pending') throw conflict('This withdrawal request has already been reviewed.');
      const accounts=await this.ledger.ensureUserAccounts(tx,String(row.user_id),'USD');
      await this.ledger.postTransaction({type:'withdrawal_release',currency:'USD',reference:`MMWR-${id}`,idempotencyKey:`manual-withdrawal-reject:${id}`,
        description:'Release rejected manual mobile-money withdrawal hold',entries:[{accountId:accounts.reservedId,amountCents:-Number(row.amount_cents)},{accountId:accounts.availableId,amountCents:Number(row.amount_cents)}],createdBy:actorId,
        metadata:{manualMobileMoney:true,payoutReference:row.payout_reference,reason}},tx);
      await tx.query(`UPDATE withdrawal_requests SET status='rejected',reviewed_by=$2,review_reason=$3,reviewed_at=now() WHERE id=$1`,[id,actorId,reason]);
      await notify(tx,String(row.user_id),{type:'withdrawal_rejected',title:'Mobile-money withdrawal not approved',body:`Your reserved funds were returned: ${reason}`,link:'/wallet'});
      await audit(tx,'manual_withdrawal.rejected','withdrawal_request',id,{reason},{type:'admin',id:actorId});
    });
  }
}
