import type { Database, Queryable, Row } from '../db/client.js';
import { env } from '../config/env.js';
import type { ComplianceState } from '../config/compliance.js';
import type { EligibilityService } from '../eligibility/service.js';
import type { AuthService } from '../auth/service.js';
import { LedgerService } from '../finance/ledger.js';
import { audit, notify } from '../services/audit.js';
import { badRequest, conflict, forbidden, notFound, unavailable } from '../services/errors.js';
import { uuid } from '../services/ids.js';
import { formatMoney } from '../../shared/contracts.js';

type MobileProvider = 'ecocash' | 'innbucks';
interface RequestInput { provider: MobileProvider; legalName: string; mobileMoneyNumber: string; amountCents: number; approvalCode?: string; confirmed?: boolean }
/** What the player is told before they agree to a payout. Every figure is computed here, never in the browser. */
export interface WithdrawalPreview { provider: MobileProvider; requestedCents: number; amountCents: number; feeCents: number; netCents: number; availableCents: number; remainingCents: number; cappedByBalance: boolean; payoutWindowHours: number; notice: string }
const phoneValid = /^\+2637\d{8}$/;
const providerValid = (value: unknown): value is MobileProvider => value === 'ecocash' || value === 'innbucks';

export class ManualMobileMoneyService {
  constructor(private readonly db: Database, private readonly ledger: LedgerService, private readonly compliance: ComplianceState,
    private readonly eligibility: EligibilityService, private readonly auth: AuthService) {}

  enabled(): boolean { return env.mobileMoneyManualEnabled; }
  async operatorDetails(): Promise<Record<string, unknown>> {
    const result = await this.db.query<Row>("SELECT value FROM platform_config WHERE key='mobile_money_operator_details'");
    return (result.rows[0]?.value ?? {}) as Record<string, unknown>;
  }

  async publicConfig(): Promise<Record<string, unknown>> {
    const details = await this.operatorDetails();
    return { enabled: this.enabled(), operatorName: details.operatorName ?? process.env.MOBILE_MONEY_OPERATOR_NAME ?? 'Bongani Tshuma', operatorNumber: details.operatorNumber ?? env.mobileMoneyOperatorNumber, supportPhone: details.supportPhone ?? process.env.MOBILE_MONEY_SUPPORT_PHONE ?? '+263783291237', supportEmail: details.supportEmail ?? process.env.MOBILE_MONEY_SUPPORT_EMAIL ?? 'bykimtann@gmail.com', depositNotice: details.depositNotice ?? process.env.MOBILE_MONEY_DEPOSIT_NOTICE ?? 'Verified within 10–30 minutes during active hours', withdrawalNotice: details.withdrawalNotice ?? process.env.MOBILE_MONEY_WITHDRAWAL_NOTICE ?? 'Processed daily at 12:00 PM and 6:00 PM', approvalWindowHours: env.mobileMoneyApprovalWindowHours,
      payoutWindowHours: env.mobileMoneyPayoutWindowHours, mode: this.compliance.testMode ? 'test' : this.compliance.realMoneyEnabled ? 'real' : 'free', realMoneyAllowed: this.compliance.realMoneyEnabled };
  }

  async updateOperatorDetails(actorId: string, input: Record<string,string>): Promise<void> {
    await this.db.query(`INSERT INTO platform_config (key,value,updated_by,updated_at,version) VALUES ('mobile_money_operator_details',$1::jsonb,$2,now(),1)
      ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value,updated_by=EXCLUDED.updated_by,updated_at=now(),version=platform_config.version+1`, [JSON.stringify(input),actorId]);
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
    try {
      return await this.db.transaction(async (tx) => {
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
  }

  /**
   * The payout summary a player must see and agree to before the hold is placed.
   * There is no commission on withdrawals — the platform fee applies to staked
   * matches — so the figure that lands is the figure requested, and saying so
   * explicitly is the point: the player is told what they will receive, what
   * stays behind and how long the operator has, before anything is reserved.
   */
  async withdrawalPreview(userId: string, input: { provider: MobileProvider; amountCents: number; legalName?: string; mobileMoneyNumber?: string }): Promise<WithdrawalPreview> {
    if (!providerValid(input.provider)) throw badRequest('Choose EcoCash or InnBucks.');
    if (!Number.isSafeInteger(input.amountCents) || input.amountCents < 100) throw badRequest('Enter an amount of at least USD 1.00.');
    const wallet = await this.ledger.walletView(userId);
    const available = Number(wallet.availableCents ?? 0);
    const amount = Math.min(input.amountCents, available);
    const details = await this.operatorDetails();
    return {
      provider: input.provider,
      requestedCents: input.amountCents,
      amountCents: amount,
      feeCents: 0,
      netCents: amount,
      availableCents: available,
      remainingCents: Math.max(0, available - amount),
      cappedByBalance: input.amountCents > available,
      payoutWindowHours: env.mobileMoneyPayoutWindowHours,
      notice: String(details.withdrawalNotice ?? process.env.MOBILE_MONEY_WITHDRAWAL_NOTICE ?? 'Processed daily at 12:00 PM and 6:00 PM'),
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
    return this.db.transaction(async (tx) => {
      const userRows = await tx.query<Row>('SELECT status FROM users WHERE id=$1 FOR UPDATE',[userId]);
      if (!userRows.rows[0] || userRows.rows[0].status !== 'active') throw forbidden('Your account cannot request a withdrawal.');
      await tx.query(`UPDATE users SET legal_name=$2,mobile_money_number=$3,mobile_money_provider=$4,updated_at=now() WHERE id=$1`,
        [userId,data.legalName,data.mobileMoneyNumber,data.provider]);
      const accounts = await this.ledger.ensureUserAccounts(tx,userId,currency);
      const hold = await this.ledger.postTransaction({
        type:'withdrawal_hold',currency,reference:payoutReference,idempotencyKey:`manual-withdrawal-hold:${id}`,
        description:`Manual mobile-money withdrawal hold (${data.provider})`,
        entries:[{accountId:accounts.availableId,amountCents:-data.amountCents},{accountId:accounts.reservedId,amountCents:data.amountCents}],
        createdBy:userId,metadata:{manualMobileMoney:true,payoutReference,provider:data.provider},
      },tx);
      await tx.query(`INSERT INTO withdrawal_requests
        (id,user_id,provider,legal_name,mobile_money_number,amount_cents,payout_reference,approval_code,status,ledger_transaction_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$7,'pending',$8)`,
        [id,userId,data.provider,data.legalName,data.mobileMoneyNumber,data.amountCents,payoutReference,hold.id]);
      await audit(tx,'manual_withdrawal.requested','withdrawal_request',id,{provider:data.provider,amountCents:data.amountCents,payoutReference},{type:'user',id:userId});
      return {id,payout_reference:payoutReference,provider:data.provider,amount_cents:data.amountCents,status:'pending'};
    });
  }

  async history(userId: string): Promise<{deposits:Row[];withdrawals:Row[]}> {
    const [deposits,withdrawals]=await Promise.all([
      this.db.query<Row>('SELECT id,provider,amount_cents,approval_code,status,test_mode,created_at,reviewed_at,review_reason FROM deposit_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100',[userId]),
      this.db.query<Row>('SELECT id,provider,amount_cents,payout_reference,status,test_mode,created_at,reviewed_at,review_reason FROM withdrawal_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100',[userId]),
    ]);
    return {deposits:deposits.rows,withdrawals:withdrawals.rows};
  }

  async queue(search = ''): Promise<{deposits:Row[];withdrawals:Row[]}> {
    const term=`%${search.trim().replaceAll('%','\\%').replaceAll('_','\\_')}%`;
    const [deposits,withdrawals]=await Promise.all([
      this.db.query<Row>(`SELECT d.*,u.username FROM deposit_requests d JOIN users u ON u.id=d.user_id
        WHERE d.status='pending' AND ($1='' OR d.approval_code ILIKE $2 OR d.legal_name ILIKE $2 OR d.mobile_money_number ILIKE $2 OR u.username ILIKE $2)
        ORDER BY d.created_at ASC LIMIT 250`,[search.trim(),term]),
      this.db.query<Row>(`SELECT w.*,u.username FROM withdrawal_requests w JOIN users u ON u.id=w.user_id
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

  async markWithdrawalPaid(actorId:string,id:string,reason:string,payoutCode:string):Promise<void>{
    const code = String(payoutCode ?? '').trim();
    if (code.length < 4) throw badRequest('Record the mobile-money confirmation code from the payout receipt (at least 4 characters).');
    if(!this.compliance.realMoneyEnabled) throw forbidden(`Manual payouts remain blocked: ${this.compliance.blockers.join('; ')}`);
    await this.db.transaction(async(tx)=>{
      const result=await tx.query<Row>('SELECT * FROM withdrawal_requests WHERE id=$1 FOR UPDATE',[id]); const row=result.rows[0];
      if(!row) throw notFound('Withdrawal request not found'); if(String(row.user_id)===actorId) throw forbidden('You cannot pay your own withdrawal request.');
      if(row.status!=='pending') throw conflict('This withdrawal request has already been reviewed.');
      const amount=Number(row.amount_cents), accounts=await this.ledger.ensureUserAccounts(tx,String(row.user_id),'USD');
      const external=await this.ledger.systemAccountId(tx,'USD','external');
      const journal=await this.ledger.postTransaction({type:'withdrawal_complete',currency:'USD',reference:`MMWP-${id}`,idempotencyKey:`manual-withdrawal-paid:${id}`,
        description:`Manually confirmed ${row.provider} payout`,entries:[{accountId:accounts.reservedId,amountCents:-amount},{accountId:external,amountCents:amount}],createdBy:actorId,
        metadata:{manualMobileMoney:true,payoutReference:row.payout_reference,provider:row.provider}},tx);
      await tx.query(`UPDATE withdrawal_requests SET status='paid',reviewed_by=$2,review_reason=$3,reviewed_at=now(),ledger_transaction_id=$4,approval_code=$5 WHERE id=$1`,[id,actorId,reason,journal.id,code]);
      await notify(tx,String(row.user_id),{type:'withdrawal_paid',title:'Mobile-money payout sent',body:`${formatMoney(amount)} was sent to ${String(row.provider)}. Confirmation code ${code}.`,link:'/wallet'});
      await audit(tx,'manual_withdrawal.paid','withdrawal_request',id,{amountCents:amount,reason,payoutCode:code,payoutReference:row.payout_reference,ledgerTransactionId:journal.id},{type:'admin',id:actorId});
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
