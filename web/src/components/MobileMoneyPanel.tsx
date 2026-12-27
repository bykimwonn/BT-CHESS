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

export function MobileMoneyPanel(){
  const toast=useToast(); const client=useQueryClient();
  const config=useQuery({queryKey:['manual-mobile-money-config'],queryFn:()=>api<RailConfig>('/payments/manual-mobile-money/config')});
  const profile=useQuery({queryKey:['mobile-money-profile'],queryFn:()=>api<Profile>('/me/mobile-money')});
  const history=useQuery({queryKey:['manual-mobile-money-history'],queryFn:()=>api<{deposits:RequestRow[];withdrawals:RequestRow[]}>('/wallet/manual-requests')});
  const eligibility=useQuery({queryKey:['manual-money-eligibility'],queryFn:()=>api<{moneyMatches:{allowed:boolean;blockers:string[]}}>('/me/international')});
  const [form,setForm]=useState({legalName:'',phone:'',depositProvider:'ecocash' as Provider,withdrawProvider:'ecocash' as Provider,depositAmount:'',receiptCode:'',withdrawAmount:''});
  const [busy,setBusy]=useState(false);
  useEffect(()=>{if(profile.data)setForm(v=>({...v,legalName:profile.data!.legal_name||'',phone:profile.data!.mobile_money_number||'',depositProvider:profile.data!.mobile_money_provider||'ecocash',withdrawProvider:profile.data!.mobile_money_provider||'ecocash'}));},[profile.data]);
  const invalidate=()=>{void client.invalidateQueries({queryKey:['manual-mobile-money-history']});void client.invalidateQueries({queryKey:['wallet']});void client.invalidateQueries({queryKey:['mobile-money-profile']});};
  const copy=async(value:string)=>{try{await navigator.clipboard.writeText(value);toast.success('Copied');}catch{toast.error('Could not copy','Copy the number manually.');}};
  const submitDeposit=async()=>{setBusy(true);try{await api('/wallet/deposits/manual',{method:'POST',body:{legalName:form.legalName,mobileMoneyNumber:form.phone,provider:form.depositProvider,amountCents:Math.round(Number(form.depositAmount)*100),approvalCode:form.receiptCode}});toast.success('Deposit request submitted','Funds are credited only after an administrator verifies the transfer.');setForm(v=>({...v,depositAmount:'',receiptCode:''}));invalidate();}catch(e){toast.error('Deposit request failed',errorMessage(e));}finally{setBusy(false);}};
  const submitWithdrawal=async()=>{setBusy(true);try{await api('/wallet/withdrawals/manual',{method:'POST',body:{legalName:form.legalName,mobileMoneyNumber:form.phone,provider:form.withdrawProvider,amountCents:Math.round(Number(form.withdrawAmount)*100)}});toast.success('Withdrawal request submitted','The amount is reserved in your wallet while an administrator processes the payout.');setForm(v=>({...v,withdrawAmount:''}));invalidate();}catch(e){toast.error('Withdrawal request failed',errorMessage(e));}finally{setBusy(false);}};
  const ready=Boolean(config.data?.enabled);
  const moneyEligible=config.data?.mode==='test'||Boolean(config.data?.mode==='real'&&config.data?.realMoneyAllowed&&eligibility.data?.moneyMatches.allowed);
  // Never advertise an operator number that the backend has not supplied: with the
  // rail disabled or unconfigured, a hardcoded number would invite real transfers.
  const operatorNumber=config.data?.operatorNumber?.trim()||'';
  const showOperatorNumber=ready&&Boolean(operatorNumber);
  const contactReady=Boolean(form.legalName.trim()&&form.phone.trim());
  return <section className="card mobile-money-panel">
    <div className="card-header"><div><h2 className="card-title">Manual Mobile-Money</h2><p className="card-subtitle">EcoCash / InnBucks · requests are reviewed by an administrator.</p></div><span className={`pill ${ready?'pill-success':'pill-accent'}`}>{ready?'Available':'Unavailable'}</span></div>
    {ready&&config.data?.mode==='free'&&<div className="alert alert-warning small">The manual rail is configured, but deposit and payout requests remain compliance-blocked while the platform is in Free mode. No real-money request will be accepted. <Link to="/settings#verification">Review ID and age verification</Link>.</div>}
    {config.data?.mode==='real'&&eligibility.data&&!eligibility.data.moneyMatches.allowed&&<div className="alert alert-warning small">Your account needs verification before money requests. <Link to="/settings#verification">View verification status</Link>.</div>}
    {/* Legal name and mobile number are required by both directions, so they are
        shown above both columns instead of under Withdraw, where they silently
        blocked the deposit button. */}
    <fieldset className="mobile-money-contact">
      <legend className="field-label">Legal name and payout number (required for deposit and withdrawal)</legend>
      <div className="grid-2">
        <label className="field"><span className="field-label">Legal name</span><input className="input" value={form.legalName} onChange={e=>setForm(v=>({...v,legalName:e.target.value}))} maxLength={120}/></label>
        <label className="field"><span className="field-label">Mobile number (+2637XXXXXXXX)</span><input className="input" value={form.phone} onChange={e=>setForm(v=>({...v,phone:e.target.value}))} placeholder="+263771234567" maxLength={13}/></label>
      </div>
    </fieldset>
    <div className="grid-2">
      <div className="stack">
        <h3>Deposit</h3>
        <p className="small soft">Send money to the operator number and submit the receipt reference. Do not enter a PIN. Wallet funds are credited after manual verification. {config.data?.depositNotice??'Verified within 10–30 minutes during active hours'}.</p>
        {showOperatorNumber
          ? <div className="alert"><div className="spread"><strong>Operator number</strong><strong className="mono">{operatorNumber}</strong></div><button className="btn btn-sm" onClick={()=>void copy(operatorNumber)}>Copy number</button></div>
          : <div className="alert small">No operator number is published while the manual rail is unavailable. Nothing should be sent until an operator number appears here.</div>}
        <label className="field"><span className="field-label">Provider</span><select className="select" value={form.depositProvider} onChange={e=>setForm(v=>({...v,depositProvider:e.target.value as Provider}))}><option value="ecocash">EcoCash</option><option value="innbucks">InnBucks</option></select></label>
        <label className="field"><span className="field-label">Amount (USD)</span><input className="input" type="number" min="1" max="100000" step="0.01" placeholder="10.00" value={form.depositAmount} onChange={e=>setForm(v=>({...v,depositAmount:e.target.value}))}/></label>
        <label className="field"><span className="field-label">Transaction reference / approval code</span><input className="input" placeholder="PP261218.1530.A12345" value={form.receiptCode} onChange={e=>setForm(v=>({...v,receiptCode:e.target.value}))} maxLength={80} autoComplete="off"/></label>
        <button className="btn btn-primary" disabled={!ready||!moneyEligible||busy||!form.receiptCode||!form.depositAmount||!contactReady} onClick={()=>void submitDeposit()}>{busy?'Submitting…':'Submit deposit for approval'}</button><p className="tiny muted">{!ready?'Manual mobile money is disabled by the operator.':!moneyEligible?<>Money requests are blocked until compliance and verification checks pass. <Link to="/settings#verification">Review verification</Link>.</>:!contactReady?'Complete your legal name and mobile number above to continue.':!form.depositAmount?'Enter an amount of at least $1.00 USD.':!form.receiptCode?'Enter the receipt transaction reference.':''}</p>
      </div>
      <div className="stack">
        <h3>Withdraw</h3><p className="small soft">Payouts go to your saved number. {config.data?.withdrawalNotice??'Processed daily at 12:00 PM and 6:00 PM'}. Funds are reserved until paid or rejected. Test credits cannot be withdrawn.</p>
        <label className="field"><span className="field-label">Provider</span><select className="select" value={form.withdrawProvider} onChange={e=>setForm(v=>({...v,withdrawProvider:e.target.value as Provider}))}><option value="ecocash">EcoCash</option><option value="innbucks">InnBucks</option></select></label>
        <label className="field"><span className="field-label">Amount (USD)</span><input className="input" type="number" min="1" max="100000" step="0.01" placeholder="10.00" value={form.withdrawAmount} onChange={e=>setForm(v=>({...v,withdrawAmount:e.target.value}))}/></label>
        <button className="btn" disabled={!ready||!moneyEligible||busy||!form.withdrawAmount||!contactReady} onClick={()=>void submitWithdrawal()}>{busy?'Submitting…':'Request withdrawal'}</button><p className="tiny muted">{!ready?'Manual mobile money is disabled by the operator.':!moneyEligible?<>Money requests are blocked until compliance and verification checks pass. <Link to="/settings#verification">Review verification</Link>.</>:!contactReady?'Complete your legal name and mobile number above to continue.':!form.withdrawAmount?'Enter an amount of at least $1.00 USD.':''}</p>
        {config.data?.mode==='test'&&<p className="tiny muted">Demo mode allows deposit requests for verification, but test credits have no cash value and cannot be paid out.</p>}
      </div>
    </div>
    <div className="grid-2" style={{marginTop:'1rem'}}>
      <div><h3>Deposit requests</h3>{history.data?.deposits.length===0&&<p className="small muted">No deposit requests yet.</p>}{history.data?.deposits.map(row=><div className="alert spread" key={row.id}><span>{formatMoney(Number(row.amount_cents))} · {row.provider} · {row.approval_code}</span><span className={`pill ${row.status==='approved'?'pill-success':row.status==='rejected'?'pill-danger':'pill-accent'}`}>{row.status}</span></div>)}</div>
      <div><h3>Withdrawal requests</h3>{history.data?.withdrawals.length===0&&<p className="small muted">No withdrawal requests yet.</p>}{history.data?.withdrawals.map(row=><div className="alert spread" key={row.id}><span>{formatMoney(Number(row.amount_cents))} · {row.provider} · {row.payout_reference}</span><span className={`pill ${row.status==='paid'?'pill-success':row.status==='rejected'?'pill-danger':'pill-accent'}`}>{row.status}</span></div>)}</div>
    </div>
  </section>;
}
