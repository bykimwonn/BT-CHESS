import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { formatMoney } from '@shared/contracts';
import { Link } from 'react-router-dom';
import { api, errorMessage } from '../lib/api';
import { useToast } from '../app/ToastProvider';

type Provider='ecocash'|'innbucks';
interface Profile { legal_name:string; mobile_money_number:string; mobile_money_provider:Provider }
interface RailConfig { enabled:boolean; operatorName:string; operatorNumber:string; supportPhone:string; supportEmail:string; depositNotice:string; withdrawalNotice:string; approvalWindowHours:number; payoutWindowHours:number; mode:'free'|'test'|'real'; realMoneyAllowed:boolean }
interface RequestRow { id:string; provider:Provider; amount_cents:number; approval_code?:string; payout_reference?:string; status:string; created_at:string; test_mode?:boolean; review_reason?:string }
/** Every figure here is computed by the server; the browser only displays it. */
interface PayoutPreview { provider:Provider; requestedCents:number; amountCents:number; feeCents:number; netCents:number; availableCents:number; remainingCents:number; cappedByBalance:boolean; payoutWindowHours:number; notice:string }

const MIN_AMOUNT_CENTS = 100;
const MAX_AMOUNT_CENTS = 10_000_000;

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
  const [form,setForm]=useState({legalName:'',phone:'',depositProvider:'ecocash' as Provider,withdrawProvider:'ecocash' as Provider,depositAmount:'',receiptCode:'',withdrawAmount:''});
  const [busy,setBusy]=useState(false);
  const [agree,setAgree]=useState(false);
  useEffect(()=>{if(profile.data)setForm(v=>({...v,legalName:profile.data!.legal_name||'',phone:profile.data!.mobile_money_number||'',depositProvider:profile.data!.mobile_money_provider||'ecocash',withdrawProvider:profile.data!.mobile_money_provider||'ecocash'}));},[profile.data]);
  const withdrawAmountCents=parseAmountCents(form.withdrawAmount);
  const preview=useQuery({
    queryKey:['withdrawal-preview',form.withdrawProvider,withdrawAmountCents],
    queryFn:()=>api<PayoutPreview>(`/wallet/withdrawals/manual/preview?provider=${form.withdrawProvider}&amountCents=${withdrawAmountCents}`),
    enabled:config.data?.enabled===true&&withdrawAmountCents!==null,
  });
  useEffect(()=>{setAgree(false);},[form.withdrawAmount,form.withdrawProvider,withdrawAmountCents]);
  const invalidate=()=>{void client.invalidateQueries({queryKey:['manual-mobile-money-history']});void client.invalidateQueries({queryKey:['wallet']});void client.invalidateQueries({queryKey:['mobile-money-profile']});};
  const copy=async(value:string)=>{try{await navigator.clipboard.writeText(value);toast.success('Copied');}catch{toast.error('Could not copy','Copy the number manually.');}};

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

  const ready=Boolean(config.data?.enabled);
  const freeMode=config.data?.mode==='free';
  const moneyEligible=config.data?.mode==='test'||Boolean(config.data?.mode==='real'&&config.data?.realMoneyAllowed&&eligibility.data?.moneyMatches.allowed);
  // Never advertise an operator number the backend has not supplied.
  const operatorNumber=config.data?.operatorNumber?.trim()||'';
  const showOperatorNumber=ready&&Boolean(operatorNumber);
  const contactReady=Boolean(form.legalName.trim()&&form.phone.trim());
  const depositBlocker=!ready?'Manual mobile money is disabled by the operator.'
    :freeMode?'Wallet requests are blocked while the platform is in Free mode.'
    :!moneyEligible?<>Money requests are blocked until compliance checks pass. <Link to="/settings#account">Review account status</Link>.</>
    :!contactReady?'Add your legal name and mobile number above.'
    :!form.depositAmount?'Enter an amount of at least $1.00 USD.'
    :!form.receiptCode?'Enter the receipt transaction reference.'
    :null;
  const withdrawBlocker=!ready?'Manual mobile money is disabled by the operator.'
    :freeMode?'Wallet requests are blocked while the platform is in Free mode.'
    :!moneyEligible?<>Money requests are blocked until compliance checks pass. <Link to="/settings#account">Review account status</Link>.</>
    :!contactReady?'Add your legal name and mobile number above.'
    :!form.withdrawAmount?'Enter an amount of at least $1.00 USD.'
    :!preview.data?'Checking your balance and the payout summary…'
    :!agree?'Read the payout summary below and tick the box to agree.'
    :null;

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
          <p className="small soft">Send money to the operator number and submit the receipt reference. Do not enter a PIN. Wallet funds are credited after manual verification. {config.data?.depositNotice??'Verified within 10–30 minutes during active hours.'}</p>
          {showOperatorNumber
            ? <div className="alert"><div className="spread"><strong>Operator number</strong><strong className="mono">{operatorNumber}</strong></div><button className="btn btn-sm" type="button" onClick={()=>void copy(operatorNumber)}>Copy number</button></div>
            : <div className="alert alert-warning small">No operator number is published yet. Do not send funds until an active operator number is displayed here.</div>}
          <label className="field"><span className="field-label">Provider</span><select className="select" value={form.depositProvider} onChange={e=>setForm(v=>({...v,depositProvider:e.target.value as Provider}))}><option value="ecocash">EcoCash</option><option value="innbucks">InnBucks</option></select></label>
          <label className="field"><span className="field-label">Amount (USD)</span>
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
          <h3>Withdraw</h3><p className="small soft">Payouts go to your saved number. {config.data?.withdrawalNotice??'Processed daily at 12:00 PM and 6:00 PM'}. Funds are reserved until paid or rejected. Test credits cannot be withdrawn.</p>
          <label className="field"><span className="field-label">Provider</span><select className="select" value={form.withdrawProvider} onChange={e=>setForm(v=>({...v,withdrawProvider:e.target.value as Provider}))}><option value="ecocash">EcoCash</option><option value="innbucks">InnBucks</option></select></label>
          <label className="field"><span className="field-label">Amount (USD)</span>
            <input className="input" type="number" min="1" max="100000" step="0.01" placeholder="10.00" value={form.withdrawAmount}
              aria-invalid={amountHint(form.withdrawAmount)?true:undefined}
              onChange={e=>setForm(v=>({...v,withdrawAmount:e.target.value}))}/>
            {amountHint(form.withdrawAmount)&&<span className="field-error" role="alert">{amountHint(form.withdrawAmount)}</span>}
          </label>
          {preview.data&&<div className="alert" role="status" aria-label="Payout summary">
            <div className="spread"><span>You request</span><strong>{formatMoney(preview.data.requestedCents)}</strong></div>
            <div className="spread"><span>Platform fee</span><strong>{formatMoney(preview.data.feeCents)}</strong></div>
            <div className="spread"><span>You receive on {form.withdrawProvider === 'ecocash' ? 'EcoCash' : 'InnBucks'}</span><strong>{formatMoney(preview.data.netCents)}</strong></div>
            <div className="spread"><span>Stays in your wallet</span><strong>{formatMoney(preview.data.remainingCents)}</strong></div>
            <p className="tiny muted" style={{ margin: '.4rem 0 0' }}>
              Paid to {form.phone || 'your saved number'} within {preview.data.payoutWindowHours} hours once the operator confirms the transfer. {preview.data.notice}
            </p>
            {preview.data.cappedByBalance&&<p className="small alert alert-warning" role="alert" style={{ marginTop: '.4rem' }}>
              Your withdrawable balance is {formatMoney(preview.data.availableCents)}. The summary shows the most you can take out.
            </p>}
          </div>}
          {preview.data&&<label className="row" style={{ gap: '.5rem', alignItems: 'center' }}>
            <input type="checkbox" checked={agree} onChange={e=>setAgree(e.target.checked)} />
            <span className="small">I have read this summary and agree to the amount and the time it takes.</span>
          </label>}
          {withdrawBlocker&&<p className="small alert alert-warning" role="status">{withdrawBlocker}</p>}
          <button className="btn" disabled={Boolean(withdrawBlocker)||busy} onClick={()=>void submitWithdrawal()}>{busy?'Submitting…':'Request withdrawal'}</button>
          {config.data?.mode==='test'&&<p className="tiny muted">Demo mode allows deposit requests, but test credits have no cash value and cannot be paid out.</p>}
        </div>}
      </div>
    </>}

    <div className={mode === 'both' ? 'grid-2' : 'stack'} style={{marginTop:'1rem'}}>
      {mode !== 'withdraw' && <div><h3>Deposit requests</h3>{history.data?.deposits.length===0&&<p className="small muted">No deposit requests yet.</p>}{history.data?.deposits.map(row=><div className="alert spread" key={row.id}><span>{formatMoney(Number(row.amount_cents))} · {row.provider} · {row.approval_code}</span><span className={`pill ${row.status==='approved'?'pill-success':row.status==='rejected'?'pill-danger':'pill-accent'}`}>{row.status}</span></div>)}</div>}
      {mode !== 'deposit' && <div><h3>Withdrawal requests</h3>{history.data?.withdrawals.length===0&&<p className="small muted">No withdrawal requests yet.</p>}{history.data?.withdrawals.map(row=><div className="alert spread" key={row.id}><span>{formatMoney(Number(row.amount_cents))} · {row.provider} · {row.payout_reference}{row.status==='paid'&&row.approval_code?` · confirmation ${row.approval_code}`:''}</span><span className={`pill ${row.status==='paid'?'pill-success':row.status==='rejected'?'pill-danger':'pill-accent'}`}>{row.status}</span></div>)}</div>}
    </div>
  </section>;
}
