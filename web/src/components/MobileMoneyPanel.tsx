import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  formatCents, formatMoney, formatStakeCents,
  type OperatorProviders, type PayoutProvider, type PayoutQuoteView, type WalletView,
} from '@shared/contracts';
import { Link } from 'react-router-dom';
import { api, errorMessage } from '../lib/api';
import { useToast } from '../app/ToastProvider';

type Provider = PayoutProvider;
interface Profile { legal_name:string; mobile_money_number:string; mobile_money_provider:Provider }
interface RailConfig {
  enabled:boolean;
  /** Backwards-compatible mirror of the EcoCash identity. */
  operatorName:string;
  operatorNumber:string;
  providers?: OperatorProviders;
  supportPhone:string;
  supportEmail:string;
  depositNotice:string;
  withdrawalNotice:string;
  approvalWindowHours:number;
  payoutWindowHours:number;
  freeTierDailyCap?:number;
  limits?: Partial<Record<Provider, { minCents:number; maxCents:number } | null>>;
  mode:'free'|'test'|'real';
  realMoneyAllowed:boolean;
}
interface RequestRow { id:string; provider:Provider; amount_cents:number; net_send_cents?:number; fee_cents?:number; approval_code?:string; payout_reference?:string; status:string; created_at:string; test_mode?:boolean; review_reason?:string }

const MIN_AMOUNT_CENTS = 100;
const MAX_AMOUNT_CENTS = 10_000_000;
const QUICK_WITHDRAWAL_CENTS = [100, 200, 500, 1000, 2000];

/**
 * What each provider's own app says to do. The PIN warning is not decoration:
 * the operator never needs a PIN, and anyone asking for one is not us.
 */
const DEPOSIT_GUIDE: Record<Provider, { label:string; dial:string; instruction:string }> = {
  ecocash: {
    label: 'EcoCash',
    dial: '*153#',
    instruction: 'Dial *153# or open the EcoCash app → Send Money, then send the exact USD amount below.',
  },
  innbucks: {
    label: 'InnBucks',
    dial: '*569#',
    instruction: 'Open the InnBucks app or dial *569# → Send Money, then send the exact USD amount below.',
  },
};

/** Strict, shared amount parsing: finite, positive and inside the API limits. */
function parseAmountCents(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const amount = Number(trimmed);
  if (!Number.isFinite(amount)) return null;
  const cents = Math.round(amount * 100);
  if (cents < MIN_AMOUNT_CENTS || cents > MAX_AMOUNT_CENTS) return null;
  return cents;
}

function amountHint(value: string): string | null {
  if (!value.trim()) return null;
  return parseAmountCents(value) === null ? 'Enter an amount between $1.00 and $100,000.00 USD.' : null;
}

export function MobileMoneyPanel({ mode = 'both' }: { mode?: 'both' | 'deposit' | 'withdraw' }){
  const toast=useToast(); const client=useQueryClient();
  const config=useQuery({queryKey:['manual-mobile-money-config'],queryFn:()=>api<RailConfig>('/payments/manual-mobile-money/config')});
  const profile=useQuery({queryKey:['mobile-money-profile'],queryFn:()=>api<Profile>('/me/mobile-money')});
  const history=useQuery({queryKey:['manual-mobile-money-history'],queryFn:()=>api<{deposits:RequestRow[];withdrawals:RequestRow[]}>('/wallet/manual-requests')});
  const eligibility=useQuery({queryKey:['manual-money-eligibility'],queryFn:()=>api<{moneyMatches:{allowed:boolean;blockers:string[]}}>('/me/international')});
  const wallet=useQuery({queryKey:['wallet'],queryFn:()=>api<WalletView>('/wallet'),retry:false});
  const [form,setForm]=useState({legalName:'',phone:'',depositProvider:'ecocash' as Provider,withdrawProvider:'ecocash' as Provider,depositAmount:'',receiptCode:'',withdrawAmount:''});
  const [busy,setBusy]=useState(false);
  const [agree,setAgree]=useState(false);
  useEffect(()=>{if(profile.data)setForm(v=>({...v,legalName:profile.data!.legal_name||'',phone:profile.data!.mobile_money_number||'',depositProvider:profile.data!.mobile_money_provider||'ecocash',withdrawProvider:profile.data!.mobile_money_provider||'ecocash'}));},[profile.data]);

  const ready=Boolean(config.data?.enabled);
  const withdrawAmountCents=parseAmountCents(form.withdrawAmount);
  // One server quote drives every number under Withdraw: the fee, the payout and
  // the button label. The browser never computes a payout figure itself.
  const quote=useQuery({
    queryKey:['payout-quote',form.withdrawProvider,withdrawAmountCents],
    queryFn:()=>api<PayoutQuoteView>(`/payments/manual-mobile-money/payout-quote?provider=${form.withdrawProvider}&amountCents=${withdrawAmountCents}`),
    enabled:ready&&withdrawAmountCents!==null,
    retry:false,
  });
  useEffect(()=>{setAgree(false);},[form.withdrawAmount,form.withdrawProvider,withdrawAmountCents]);
  const invalidate=()=>{void client.invalidateQueries({queryKey:['manual-mobile-money-history']});void client.invalidateQueries({queryKey:['wallet']});void client.invalidateQueries({queryKey:['mobile-money-profile']});void client.invalidateQueries({queryKey:['payout-quote']});};
  const copy=async(value:string,label='Copied')=>{try{await navigator.clipboard.writeText(value);toast.success(label);}catch{toast.error('Could not copy','Copy the number manually.');}};

  const submitDeposit=async()=>{
    const amountCents=parseAmountCents(form.depositAmount);
    if(amountCents===null){toast.error('Invalid amount','Enter an amount between $1.00 and $100,000.00 USD.');return;}
    setBusy(true);
    try{
      await api('/wallet/deposits/manual',{method:'POST',body:{legalName:form.legalName,mobileMoneyNumber:form.phone,provider:form.depositProvider,amountCents,approvalCode:form.receiptCode}});
      toast.success('Deposit request submitted','Funds are credited only after an administrator verifies the transfer.');
      setForm(v=>({...v,depositAmount:'',receiptCode:''}));invalidate();
    }catch(e){toast.error('Deposit request failed',errorMessage(e));}
    finally{setBusy(false);}
  };
  const submitWithdrawal=async()=>{
    const amountCents=parseAmountCents(form.withdrawAmount);
    if(amountCents===null){toast.error('Invalid amount','Enter an amount between $1.00 and $100,000.00 USD.');return;}
    setBusy(true);
    try{
      await api('/wallet/withdrawals/manual',{method:'POST',body:{legalName:form.legalName,mobileMoneyNumber:form.phone,provider:form.withdrawProvider,amountCents,confirmed:true}});
      toast.success('Withdrawal request submitted','The amount is reserved in your wallet while an administrator processes the payout.');
      setForm(v=>({...v,withdrawAmount:''}));invalidate();
    }catch(e){toast.error('Withdrawal request failed',errorMessage(e));}
    finally{setBusy(false);}
  };

  const freeMode=config.data?.mode==='free';
  const moneyEligible=config.data?.mode==='test'||Boolean(config.data?.mode==='real'&&config.data?.realMoneyAllowed&&eligibility.data?.moneyMatches.allowed);
  // Never advertise an operator number the backend has not supplied.
  const providers: OperatorProviders = config.data?.providers ?? {
    ecocash: { operatorName: config.data?.operatorName ?? '', operatorNumber: config.data?.operatorNumber ?? '' },
    innbucks: { operatorName: '', operatorNumber: '' },
  };
  const depositDetails = providers[form.depositProvider];
  const depositGuide = DEPOSIT_GUIDE[form.depositProvider];
  const showDepositNumber = ready && Boolean(depositDetails?.operatorNumber?.trim());
  const contactReady=Boolean(form.legalName.trim()&&form.phone.trim());
  const depositBlocker=!ready?'Manual mobile money is disabled by the operator.'
    :freeMode?'Wallet requests are blocked while the platform is in Free mode.'
    :!moneyEligible?<>Money requests are blocked until compliance checks pass. <Link to="/settings#account">Review account status</Link>.</>
    :!contactReady?'Add your legal name and mobile number above.'
    :!form.depositAmount?'Enter an amount of at least $1.00 USD.'
    :!form.receiptCode?'Enter the receipt transaction reference.'
    :null;
  const availableCents = wallet.data?.availableCents ?? 0;
  const providerLimit = config.data?.limits?.[form.withdrawProvider] ?? null;
  const maxWithdrawalCents = providerLimit
    ? Math.min(availableCents, providerLimit.maxCents)
    : Math.min(availableCents, MAX_AMOUNT_CENTS);
  const overBalance = withdrawAmountCents !== null && withdrawAmountCents > availableCents;
  const tipApplies = form.withdrawProvider === 'ecocash' && withdrawAmountCents !== null
    && withdrawAmountCents > 500 && withdrawAmountCents <= 600;
  const withdrawBlocker=!ready?'Manual mobile money is disabled by the operator.'
    :freeMode?'Wallet requests are blocked while the platform is in Free mode.'
    :!moneyEligible?<>Money requests are blocked until compliance checks pass. <Link to="/settings#account">Review account status</Link>.</>
    :!contactReady?'Add your legal name and mobile number above.'
    :!form.withdrawAmount?'Enter an amount of at least $1.00 USD.'
    :overBalance?`Your wallet holds ${formatCents(availableCents)}. Lower the amount to your balance.`
    :quote.error?errorMessage(quote.error)
    :!quote.data?'Checking the payout summary with the server…'
    :!agree?'Read the payout breakdown below and tick the box to agree.'
    :null;

  const chooseAmount=(cents:number)=>{setForm(v=>({...v,withdrawAmount:(cents/100).toFixed(2)}));};

  return <section className="card mobile-money-panel">
    <div className="card-header"><div><h2 className="card-title">Manual Mobile-Money</h2><p className="card-subtitle">EcoCash / InnBucks · requests are reviewed by an administrator.</p></div><span className={`pill ${ready?'pill-success':'pill-accent'}`}>{ready?'Available':'Unavailable'}</span></div>

    {!ready && (
      <div className="alert mobile-money-status" role="status">
        <strong>Manual mobile-money deposits and payouts are unavailable.</strong>
        <p className="small" style={{ margin: '.35rem 0' }}>
          No operator number is published while this rail is disabled, and no request can be accepted.
          Do not send money to any number you may have seen elsewhere.
        </p>
        <p className="tiny muted" style={{ marginBottom: 0 }}>
          {freeMode
            ? 'The platform is operating in Free mode, so paid wallet rails stay closed.'
            : 'The operator has not finished configuring this payment rail yet.'}{' '}
          <Link to="/legal#compliance">Compliance details</Link>
        </p>
      </div>
    )}

    {ready && <>
      {freeMode&&<div className="alert alert-warning small">The manual rail is configured, but deposit and payout requests remain compliance-blocked while the platform is in Free mode. No real-money request will be accepted. <Link to="/settings#account">Review account status</Link>.</div>}
      {config.data?.mode==='real'&&eligibility.data&&!eligibility.data.moneyMatches.allowed&&<div className="alert alert-warning small">Your account is not approved for money requests yet. <Link to="/settings#account">View account status</Link>.</div>}

      {/* Legal name and mobile number are required by both directions, so they are
          shown above both columns instead of under Withdraw, where they silently
          blocked the deposit button. */}
      <fieldset className="mobile-money-contact">
        <legend className="field-label">Your mobile-money details (used for deposits and withdrawals)</legend>
        <div className="grid-2">
          <label className="field"><span className="field-label">Legal name</span><input className="input" value={form.legalName} onChange={e=>setForm(v=>({...v,legalName:e.target.value}))} maxLength={120}/></label>
          <label className="field"><span className="field-label">Mobile number (+2637XXXXXXXX)</span><input className="input" value={form.phone} onChange={e=>setForm(v=>({...v,phone:e.target.value}))} placeholder="+263771234567" maxLength={13}/></label>
        </div>
      </fieldset>

      <div className={mode === 'both' ? 'grid-2' : 'stack'}>
        {mode !== 'withdraw' && <div className="stack">
          <h3>Deposit</h3>
          <p className="small soft">Send money to the operator account for the provider you choose, then submit the receipt reference. Do not enter a PIN. Wallet funds are credited after manual verification. {config.data?.depositNotice??'Verified within 10–30 minutes during active hours.'}</p>
          <div className="segmented" role="group" aria-label="Deposit provider">
            {(['ecocash','innbucks'] as Provider[]).map((provider)=>(
              <button key={provider} type="button" aria-pressed={form.depositProvider===provider}
                onClick={()=>setForm(v=>({...v,depositProvider:provider}))}>
                {DEPOSIT_GUIDE[provider].label}
              </button>
            ))}
          </div>
          {showDepositNumber
            ? <div className="alert deposit-account" data-testid="deposit-account" aria-label={`${depositGuide.label} deposit account`}>
                <div className="spread"><span className="small">Account name</span><strong>{depositDetails.operatorName}</strong></div>
                <div className="spread"><span className="small">{depositGuide.label} number</span><strong className="mono">{depositDetails.operatorNumber}</strong></div>
                <button className="btn btn-sm" type="button" onClick={()=>void copy(depositDetails.operatorNumber,'Number copied')}>Copy number</button>
                <p className="tiny muted" style={{ margin: 0 }}>
                  {depositGuide.instruction} Do not enter your PIN here. Then submit the exact USD amount you sent and the {depositGuide.label} confirmation code below.
                </p>
              </div>
            : <div className="alert alert-warning small">No {depositGuide.label} operator number is published yet. Do not send funds until an active account is displayed here.</div>}
          <label className="field"><span className="field-label">Amount sent (USD)</span>
            <input className="input" type="number" min="1" max="100000" step="0.01" placeholder="10.00" value={form.depositAmount}
              aria-invalid={amountHint(form.depositAmount)?true:undefined}
              onChange={e=>setForm(v=>({...v,depositAmount:e.target.value}))}/>
            {amountHint(form.depositAmount)&&<span className="field-error" role="alert">{amountHint(form.depositAmount)}</span>}
          </label>
          <label className="field"><span className="field-label">Transaction reference / approval code</span><input className="input" placeholder="PP261218.1530.A12345" value={form.receiptCode} onChange={e=>setForm(v=>({...v,receiptCode:e.target.value}))} maxLength={80} autoComplete="off"/></label>
          {depositBlocker&&<p className="small alert alert-warning" role="status">{depositBlocker}</p>}
          <button className="btn btn-primary" disabled={Boolean(depositBlocker)||busy} onClick={()=>void submitDeposit()}>{busy?'Submitting…':'Submit deposit for approval'}</button>
        </div>}
        {mode !== 'deposit' && <div className="stack">
          <h3>Withdraw</h3><p className="small soft">Payouts go to your saved number. {config.data?.withdrawalNotice??'Processed daily at 12:00 PM and 6:00 PM'}. The transfer fee and IMTT are shown before you confirm. Funds are reserved until paid or rejected. Test credits cannot be withdrawn.</p>
          <div className="segmented" role="group" aria-label="Withdrawal provider">
            {(['ecocash','innbucks'] as Provider[]).map((provider)=>(
              <button key={provider} type="button" aria-pressed={form.withdrawProvider===provider}
                onClick={()=>setForm(v=>({...v,withdrawProvider:provider}))}>
                {DEPOSIT_GUIDE[provider].label}
              </button>
            ))}
          </div>
          <div className="segmented wallet-amount-chips" role="group" aria-label="Quick withdrawal amounts">
            {QUICK_WITHDRAWAL_CENTS.map((cents)=>(
              <button key={cents} type="button" aria-pressed={withdrawAmountCents===cents} onClick={()=>chooseAmount(cents)}>
                {formatStakeCents(cents)}
              </button>
            ))}
            <button type="button" disabled={maxWithdrawalCents<MIN_AMOUNT_CENTS} title={maxWithdrawalCents<MIN_AMOUNT_CENTS?'Your wallet holds less than the $1.00 minimum.':`Withdraw ${formatCents(maxWithdrawalCents)}`}
              onClick={()=>chooseAmount(maxWithdrawalCents)}>Max</button>
          </div>
          <label className="field"><span className="field-label">Amount (USD)</span>
            <input className="input" type="number" min="1" max="100000" step="0.01" placeholder="10.00" value={form.withdrawAmount}
              aria-invalid={amountHint(form.withdrawAmount)?true:undefined}
              onChange={e=>setForm(v=>({...v,withdrawAmount:e.target.value}))}/>
            {amountHint(form.withdrawAmount)&&<span className="field-error" role="alert">{amountHint(form.withdrawAmount)}</span>}
            {providerLimit&&<span className="field-hint">{DEPOSIT_GUIDE[form.withdrawProvider].label} pays out up to {formatCents(providerLimit.maxCents)} per transfer.</span>}
          </label>
          {quote.data&&<div className="alert payout-breakdown" role="status" aria-label="Payout breakdown" data-testid="payout-breakdown">
            <div className="spread"><span>Deducted from wallet</span><strong>{formatCents(quote.data.requestedCents)}</strong></div>
            <div className="spread">
              <span>Transfer fee + IMTT {quote.data.freeTierExhausted?'(free allowance used)':''}</span>
              {quote.data.isFreeTier
                ? <strong className="positive" data-testid="free-tier-badge">$0.00 · Free tier</strong>
                : <strong>−{formatCents(quote.data.feeCents)}</strong>}
            </div>
            <div className="spread payout-net"><span>You receive</span><strong>{formatCents(quote.data.netSendCents)}</strong></div>
            {quote.data.freeTierExhausted&&<p className="tiny muted" style={{ margin: '.35rem 0 0' }}>
              You have used this provider’s free sends for today ({config.data?.freeTierDailyCap ?? 3} per day), so the standard rate applies. Nothing is withheld from your wallet — this is the provider’s charge.
            </p>}
            <p className="tiny muted" style={{ margin: '.35rem 0 0' }}>
              Paid to {form.phone || 'your saved number'} on {DEPOSIT_GUIDE[form.withdrawProvider].label} within {config.data?.payoutWindowHours ?? 48} hours once the operator confirms the transfer. {config.data?.withdrawalNotice??''}
            </p>
          </div>}
          {tipApplies&&<p className="small alert alert-warning" role="note">Tip: Withdraw $5.00 on EcoCash to pay $0 transfer fee.</p>}
          {quote.data&&<label className="row" style={{ gap: '.5rem', alignItems: 'center' }}>
            <input type="checkbox" checked={agree} onChange={e=>setAgree(e.target.checked)} />
            <span className="small">I have read this breakdown: I pay {formatCents(quote.data.requestedCents)} from my wallet and receive {formatCents(quote.data.netSendCents)}.</span>
          </label>}
          {withdrawBlocker&&<p className="small alert alert-warning" role="status">{withdrawBlocker}</p>}
          <button className="btn btn-primary" disabled={Boolean(withdrawBlocker)||busy} onClick={()=>void submitWithdrawal()}>
            {busy?'Submitting…':quote.data?`Withdraw ${formatCents(quote.data.requestedCents)} (get ${formatCents(quote.data.netSendCents)})`:'Request withdrawal'}
          </button>
          {config.data?.mode==='test'&&<p className="tiny muted">Demo mode allows deposit requests, but test credits have no cash value and cannot be paid out.</p>}
        </div>}
      </div>
    </>}

    <div className={mode === 'both' ? 'grid-2' : 'stack'} style={{marginTop:'1rem'}}>
      {mode !== 'withdraw' && <div><h3>Deposit requests</h3>{history.data?.deposits.length===0&&<p className="small muted">No deposit requests yet.</p>}{history.data?.deposits.map(row=><div className="alert spread" key={row.id}><span>{formatMoney(Number(row.amount_cents))} · {row.provider} · {row.approval_code}</span><span className={`pill ${row.status==='approved'?'pill-success':row.status==='rejected'?'pill-danger':'pill-accent'}`}>{row.status}</span></div>)}</div>}
      {mode !== 'deposit' && <div><h3>Withdrawal requests</h3>{history.data?.withdrawals.length===0&&<p className="small muted">No withdrawal requests yet.</p>}{history.data?.withdrawals.map(row=><div className="alert spread" key={row.id}><span>{formatMoney(Number(row.amount_cents))} · {row.provider} · {row.payout_reference}{row.net_send_cents!==undefined&&Number(row.net_send_cents)!==Number(row.amount_cents)?` · you receive ${formatCents(Number(row.net_send_cents))}`:''}{row.status==='paid'&&row.approval_code?` · confirmation ${row.approval_code}`:''}</span><span className={`pill ${row.status==='paid'?'pill-success':row.status==='rejected'?'pill-danger':'pill-accent'}`}>{row.status}</span></div>)}</div>}
    </div>
  </section>;
}
