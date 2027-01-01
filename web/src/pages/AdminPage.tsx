import { useCallback, useEffect, useState } from 'react';
import { startAuthentication, type PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FairPlayReviewCard, type FairPlayAccountRow, type FairPlayReviewRow } from '../components/AdminFairPlayCard';
import { formatMoney, type PayoutFeeRuleView, type PlatformStatus } from '@shared/contracts';
import { api, errorMessage, type ApiOptions } from '../lib/api';
import { useToast } from '../app/ToastProvider';
import { useAuth } from '../app/AuthProvider';
import { AdminDevicesCard } from '../components/AdminDevices';
import { PayoutInstruction, type PendingPayout } from '../components/AdminPayoutCard';
import { CommissionCard, ReconciliationCard, SystemHealthCard } from '../components/AdminSystemCards';
import { PageHeader, EmptyState, ErrorState } from '../components/PageHeader';
import { Icon } from '../components/Icon';

type Tab = 'overview' | 'deposits' | 'withdrawals' | 'users' | 'settings' | 'games' | 'disputes' | 'fairplay' | 'ledger' | 'providers' | 'agents' | 'support' | 'security' | 'responsible' | 'compliance';
const PRIMARY_TABS: Array<{ id: Tab; label: string }> = [{ id: 'overview', label: 'Overview' }, { id: 'deposits', label: 'Deposits' }, { id: 'withdrawals', label: 'Withdrawals' }, { id: 'users', label: 'Users' }, { id: 'settings', label: 'Settings' }];
const TOOL_TABS: Array<{ id: Tab; label: string }> = [{ id: 'games', label: 'Games' }, { id: 'disputes', label: 'Disputes' }, { id: 'fairplay', label: 'Fair play' }, { id: 'ledger', label: 'Ledger' }, { id: 'providers', label: 'Providers' }, { id: 'agents', label: 'Cash agents' }, { id: 'support', label: 'Support' }, { id: 'security', label: 'Audit & security' }, { id: 'responsible', label: 'Player restrictions' }, { id: 'compliance', label: 'Compliance' }];

/** Agent codes are letters and digits only, always upper case. */
function agentCodeDraft(value: string): string { return value.replace(/[^A-Za-z0-9]/g, '').toUpperCase(); }

interface OperatorProfileDraft { operatorName: string; operatorNumber: string }
interface OperatorSettingsState {
  operatorName: string;
  operatorNumber: string;
  supportPhone: string;
  supportEmail: string;
  depositNotice: string;
  withdrawalNotice: string;
  providers: { ecocash: OperatorProfileDraft; innbucks: OperatorProfileDraft };
}
interface OperatorSettingsResponse {
  operatorName?: string; operatorNumber?: string; supportPhone?: string; supportEmail?: string;
  depositNotice?: string; withdrawalNotice?: string;
  providers?: { ecocash?: Partial<OperatorProfileDraft>; innbucks?: Partial<OperatorProfileDraft> };
  freeTierDailyCap?: number;
}

export function AdminPage() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const { user: currentUser } = useAuth();
  const [tab, setTab] = useState<Tab>('overview');
  const [reason, setReason] = useState('');
  // EcoCash/InnBucks confirmation code from the operator's own payout receipt.
  const [payoutCode, setPayoutCode] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState('');
  const [gameId, setGameId] = useState('');
  const [inspection, setInspection] = useState<Record<string, unknown> | null>(null);
  const [decision, setDecision] = useState('reject');
  const [reviewDecision, setReviewDecision] = useState('no action required');
  /** Payout overrides, keyed by withdrawal id: only set after a human cleared the review. */
  const [fairPlayOverrides, setFairPlayOverrides] = useState<Record<string, boolean>>({});
  const [restriction, setRestriction] = useState({ userId: '', type: 'daily_deposit_limit', value: '100', expiresAt: '' });
  const [commission, setCommission] = useState('500');
  const [testEmailTo, setTestEmailTo] = useState('');
  const [agentForm, setAgentForm] = useState({ usernameOrEmail: '', code: '', name: '', location: '', voucherLimit: '1000', dailyDepositLimit: '5000', dailyPayoutLimit: '5000' });
  const [remitForm, setRemitForm] = useState<{ agentId: string; amount: string; reference: string } | null>(null);
  const [tellerCode, setTellerCode] = useState('');
  const [adminPasswordDraft, setAdminPasswordDraft] = useState({ currentPassword: '', newPassword: '', confirmPassword: '' });
  const [operatorDetails,setOperatorDetails]=useState<OperatorSettingsState>({
    operatorName:'',operatorNumber:'',supportPhone:'',supportEmail:'',depositNotice:'',withdrawalNotice:'',
    providers:{ecocash:{operatorName:'',operatorNumber:''},innbucks:{operatorName:'',operatorNumber:''}},
  });
  const [feeDraft,setFeeDraft]=useState<Record<string,{providerFeeBps:string;imttBps:string;bufferCents:string}>>({});

  const adminReady = true;
  // One server flag decides whether any age/identity-provider surface exists.
  const platform = useQuery({ queryKey: ['platform-status'], queryFn: () => api<PlatformStatus>('/status'), staleTime: 60_000, enabled: adminReady });
  const kycEnabled = platform.data?.kycEnabled === true;
  const adminApi = useCallback(async <T,>(path: string, options: ApiOptions = {}): Promise<T> => {
    const method = (options.method ?? 'GET').toUpperCase();
    const headers = new Headers(options.headers);
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && !path.startsWith('/admin/passkeys/')) {
      const bodyText = JSON.stringify(options.body ?? {});
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(bodyText));
      const bodyHash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
      const intent = `${method}:${path.split('?')[0]}:${bodyHash}`;
      const optionsJSON = await api<PublicKeyCredentialRequestOptionsJSON>('/admin/passkeys/approval/options', { method: 'POST', body: { intent } });
      const response = await startAuthentication({ optionsJSON });
      const approval = await api<{ token: string }>('/admin/passkeys/approval/verify', { method: 'POST', body: { intent, response } });
      headers.set('X-Admin-Approval', approval.token);
    }
    return api<T>(path, { ...options, headers });
  }, []);
  const invalidateAll = () => { void queryClient.invalidateQueries({ queryKey: ['admin'] }); };

  const action = useCallback(async (path: string, body: Record<string, unknown> = {}) => {

    if (!confirmed || reason.trim().length < 8) { toast.error('Confirmation required', 'Tick the confirmation box and provide a documented reason of at least 8 characters.'); return; }
    setBusy(true);
    try {
      const result = await adminApi<Record<string, unknown>>(path, {
        method: 'POST',
        body: { ...body, confirm: true, reason: String((body as any).reason || reason) },
      });
      toast.success('Action completed', String(result.outcome ?? 'The server recorded the audited action.'));
      invalidateAll();
      return result;
    } catch (error) { toast.error('Action rejected', errorMessage(error)); }
    finally { setBusy(false); }
  }, [adminApi, confirmed, reason, adminReady, toast]);

  const overview = useQuery({ queryKey: ['admin', 'overview'], queryFn: () => adminApi<Record<string, any>>('/admin/overview'), enabled: adminReady });
  const system = useQuery({ queryKey: ['admin', 'system', adminReady], queryFn: () => adminApi<Record<string, any>>('/admin/system-health'), enabled: adminReady && tab === 'overview' });
  const users = useQuery({ queryKey: ['admin', 'users', search], queryFn: () => adminApi<{ items: Array<Record<string, any>> }>(`/admin/users?search=${encodeURIComponent(search)}`), enabled: adminReady && tab === 'users' });
  const games = useQuery({ queryKey: ['admin', 'games', adminReady], queryFn: () => adminApi<{ items: Array<Record<string, any>> }>('/admin/games'), enabled: adminReady && (tab === 'games' || tab === 'fairplay') });
  const disputes = useQuery({ queryKey: ['admin', 'disputes', adminReady], queryFn: () => adminApi<{ items: Array<Record<string, any>> }>('/admin/disputes'), enabled: adminReady && tab === 'disputes' });
  const fairPlayAccounts = useQuery({ queryKey: ['admin', 'fair-play-accounts', adminReady], queryFn: () => adminApi<{ players: FairPlayAccountRow[] }>('/admin/fair-play/players'), enabled: adminReady && tab === 'fairplay' });
  const reviews = useQuery({ queryKey: ['admin', 'reviews', adminReady], queryFn: () => adminApi<{ items: Array<Record<string, any>> }>('/admin/reviews'), enabled: adminReady && tab === 'fairplay' });
  const ledger = useQuery({ queryKey: ['admin', 'ledger', adminReady], queryFn: () => adminApi<{ items: Array<Record<string, any>> }>('/admin/ledger?limit=200'), enabled: adminReady && tab === 'ledger' });
  const reconciliation = useQuery({ queryKey: ['admin', 'reconciliation', adminReady], queryFn: () => adminApi<Record<string, any>>('/admin/reconciliation'), enabled: adminReady && tab === 'ledger' });
  const commissionReport = useQuery({ queryKey: ['admin', 'commission', adminReady], queryFn: () => adminApi<Record<string, any>>('/admin/commission'), enabled: adminReady && tab === 'ledger' });
  const settlements = useQuery({ queryKey: ['admin', 'settlements', adminReady], queryFn: () => adminApi<{ items: Array<Record<string, any>> }>('/admin/settlements'), enabled: adminReady && tab === 'ledger' });
  const deposits = useQuery({ queryKey: ['admin', 'deposits', adminReady], queryFn: () => adminApi<{ items: Array<Record<string, any>> }>('/admin/deposits'), enabled: adminReady && tab === 'providers' });
  const withdrawals = useQuery({ queryKey: ['admin', 'withdrawals', adminReady], queryFn: () => adminApi<{ items: Array<Record<string, any>> }>('/admin/withdrawals'), enabled: adminReady && tab === 'providers' });
  const mobileMoneyQueue = useQuery({queryKey:['admin','mobile-money',search,adminReady],queryFn:()=>adminApi<{deposits:Array<Record<string,any>>;withdrawals:Array<Record<string,any>>}>(`/admin/mobile-money/queue?search=${encodeURIComponent(search)}`),enabled:adminReady&&['deposits','withdrawals','settings'].includes(tab)});
  const mobileMoneySettings=useQuery({queryKey:['admin','mobile-money-settings',adminReady],queryFn:()=>adminApi<OperatorSettingsResponse>('/admin/mobile-money/settings'),enabled:adminReady&&['deposits','withdrawals','settings'].includes(tab)});
  useEffect(()=>{
    const data=mobileMoneySettings.data;
    if(!data)return;
    setOperatorDetails({
      operatorName:data.operatorName??'',operatorNumber:data.operatorNumber??'',
      supportPhone:data.supportPhone??'',supportEmail:data.supportEmail??'',
      depositNotice:data.depositNotice??'',withdrawalNotice:data.withdrawalNotice??'',
      providers:{
        ecocash:{operatorName:data.providers?.ecocash?.operatorName??data.operatorName??'',operatorNumber:data.providers?.ecocash?.operatorNumber??data.operatorNumber??''},
        innbucks:{operatorName:data.providers?.innbucks?.operatorName??'',operatorNumber:data.providers?.innbucks?.operatorNumber??''},
      },
    });
  },[mobileMoneySettings.data]);
  const payoutFeeRules=useQuery({queryKey:['admin','payout-fee-rules',adminReady],queryFn:()=>adminApi<{items:PayoutFeeRuleView[];freeTierDailyCap:number}>('/admin/payout-fee-rules'),enabled:adminReady&&tab==='settings'});
  useEffect(()=>{
    if(!payoutFeeRules.data)return;
    setFeeDraft(Object.fromEntries(payoutFeeRules.data.items.map((rule)=>[rule.id,{
      providerFeeBps:String(rule.providerFeeBps),imttBps:String(rule.imttBps),bufferCents:String(rule.bufferCents),
    }])));
  },[payoutFeeRules.data]);
  const providerEvents = useQuery({ queryKey: ['admin', 'provider-events', adminReady], queryFn: () => adminApi<{ items: Array<Record<string, any>> }>('/admin/provider-events'), enabled: adminReady && tab === 'providers' });
  const emailStatus = useQuery({ queryKey: ['admin', 'email', adminReady], queryFn: () => adminApi<Record<string, any>>('/admin/email'), enabled: adminReady && tab === 'providers' });
  const cashAgents = useQuery({ queryKey: ['admin', 'cash-agents', adminReady], queryFn: () => adminApi<{ items: Array<Record<string, any>> }>('/admin/cash-agents'), enabled: adminReady && tab === 'agents' });
  const cashVouchers = useQuery({ queryKey: ['admin', 'cash-vouchers', adminReady], queryFn: () => adminApi<{ items: Array<Record<string, any>> }>('/admin/cash-vouchers?limit=200'), enabled: adminReady && tab === 'agents' });
  const voucherFilter = agentCodeDraft(tellerCode).slice(-4);
  // The approval buttons stay disabled until the audit trail is complete, and
  // the page says which part is still missing instead of leaving a dead button.
  const approvalLocked = !confirmed || reason.trim().length < 8;
  const approvalHint = !confirmed
    ? 'Tick “I reviewed and confirm the action” above to unlock approvals.'
    : reason.trim().length < 8
      ? 'Add a reason of at least 8 characters above to unlock approvals.'
      : '';
  const ownRequest = (row: Record<string, any>) => Boolean(currentUser && String(row.user_id) === currentUser.id);

  const visibleVouchers = (cashVouchers.data?.items ?? []).filter((row) => !voucherFilter || String(row.codeLast4) === voucherFilter);
  const supportTickets = useQuery({ queryKey: ['admin', 'support', adminReady], queryFn: () => adminApi<{ items: Array<Record<string, any>> }>('/admin/support'), enabled: adminReady && tab === 'support' });
  const securityEvents = useQuery({ queryKey: ['admin', 'security-events', adminReady], queryFn: () => adminApi<{ items: Array<Record<string, any>> }>('/admin/security-events'), enabled: adminReady && tab === 'security' });
  const auditLogs = useQuery({ queryKey: ['admin', 'audit-logs', adminReady], queryFn: () => adminApi<{ items: Array<Record<string, any>> }>('/admin/audit-logs'), enabled: adminReady && tab === 'security' });
  const adminActions = useQuery({ queryKey: ['admin', 'actions', adminReady], queryFn: () => adminApi<{ items: Array<Record<string, any>> }>('/admin/actions'), enabled: adminReady && tab === 'security' });
  const restrictions = useQuery({ queryKey: ['admin', 'restrictions', adminReady], queryFn: () => adminApi<{ items: Array<Record<string, any>> }>('/admin/responsible-play'), enabled: adminReady && tab === 'responsible' });
  const compliance = useQuery({ queryKey: ['admin', 'compliance', adminReady], queryFn: () => adminApi<Record<string, any>>('/admin/compliance'), enabled: adminReady && tab === 'compliance' });
  const config = useQuery({ queryKey: ['admin', 'config', adminReady], queryFn: () => adminApi<{ items: Array<Record<string, any>> }>('/admin/config'), enabled: adminReady && tab === 'compliance' });
  const kyc = useQuery({ queryKey: ['admin', 'kyc', adminReady], queryFn: () => adminApi<Record<string, any>>('/admin/kyc'), enabled: adminReady && tab === 'compliance' && kycEnabled });
  // Detection, not configuration: is the vendor reachable and holding a valid key?
  const kycHealth = useQuery({ queryKey: ['admin', 'kyc-health', adminReady], queryFn: () => adminApi<Record<string, any>>('/admin/kyc/health'), enabled: adminReady && tab === 'compliance' && kycEnabled, refetchInterval: 120_000 });
  const jurisdictions = useQuery({ queryKey: ['admin', 'jurisdictions', adminReady], queryFn: () => adminApi<{ items: Array<Record<string, any>> }>('/admin/jurisdictions'), enabled: adminReady && tab === 'compliance' });
  const exchangeRates = useQuery({ queryKey: ['admin', 'rates', adminReady], queryFn: () => adminApi<{ items: Array<Record<string, any>> }>('/admin/currencies/rates'), enabled: adminReady && tab === 'compliance' });
  const [verifyDraft, setVerifyDraft] = useState<{ id: string; username: string; age: boolean; identity: boolean; jurisdiction: string; location: boolean; reference: string; reason: string; confirm: boolean } | null>(null);
  const [verifyBusy, setVerifyBusy] = useState(false);
  const submitVerification = async () => {
    if (!verifyDraft) return;
    if (!verifyDraft.confirm) { toast.error('Confirmation required', 'Confirm that you personally performed or reviewed the check.'); return; }
    if (verifyDraft.reason.trim().length < 8) { toast.error('Reason required', 'Document how the check was performed (at least 8 characters).'); return; }
    if (verifyDraft.reference.trim().length < 3) { toast.error('Evidence reference required', 'Record the evidence, e.g. an in-person check date or a provider ticket number.'); return; }
    if (!verifyDraft.age && !verifyDraft.identity && !verifyDraft.jurisdiction.trim()) { toast.error('Nothing selected', 'Select at least one check to record.'); return; }
    setVerifyBusy(true);
    try {
      const result = await adminApi<Record<string, any>>(`/admin/users/${verifyDraft.id}/verification`, {
        method: 'POST',
        body: {
          ageVerified: verifyDraft.age,
          identityVerified: verifyDraft.identity,
          jurisdiction: verifyDraft.jurisdiction.trim() ? verifyDraft.jurisdiction.trim().toUpperCase() : null,
          locationVerified: verifyDraft.location,
          providerReference: verifyDraft.reference.trim(),
          reason: verifyDraft.reason.trim(),
          confirm: true,
        },
      });
      toast.success('Verification recorded', `Age ${result.verification?.ageVerified ? '18+' : 'unchanged'} · identity ${result.verification?.identityVerified ? 'verified' : 'unchanged'}.`);
      setVerifyDraft(null);
      invalidateAll();
    } catch (error) { toast.error('Verification rejected', errorMessage(error)); }
    finally { setVerifyBusy(false); }
  };

  const probeKyc = async () => {
    setBusy(true);
    try {
      const health = await adminApi<Record<string, any>>('/admin/kyc/health?probe=1');
      toast[health.verdict === 'ready' ? 'success' : 'error'](
        `Provider ${String(health.verdict)}`,
        Array.isArray(health.actions) ? String(health.actions[0]) : String(health.probe?.detail ?? ''),
      );
      void kycHealth.refetch();
    } catch (error) { toast.error('Probe failed', errorMessage(error)); }
    finally { setBusy(false); }
  };
  const reconcileKyc = async () => {
    setBusy(true);
    try {
      const result = await adminApi<Record<string, any>>('/admin/kyc/reconcile', { method: 'POST', body: {} });
      toast.success('Provider polled', `Checked ${String(result.checked ?? 0)} open session(s); ${String(result.applied ?? 0)} applied.`);
      invalidateAll();
    } catch (error) { toast.error('Reconciliation failed', errorMessage(error)); }
    finally { setBusy(false); }
  };

  const [policy, setPolicy] = useState({ code: 'ZW', label: 'Zimbabwe', freePlayAllowed: true, realMoneyAllowed: false, types: 'free', providers: '', reason: '' });
  const [rate, setRate] = useState({ fromCurrency: 'USD', toCurrency: 'EUR', rate: '0.92', effectiveAt: new Date().toISOString(), source: 'ECB reference', evidenceRef: '' });

  const sendTestEmail = async () => {

    if (!confirmed || reason.trim().length < 8) { toast.error('Confirmation required', 'Tick the confirmation box and provide a documented reason of at least 8 characters.'); return; }
    if (!testEmailTo.trim()) { toast.error('Recipient required', 'Enter the mailbox that should receive the test message.'); return; }
    setBusy(true);
    try {
      const result = await adminApi<{ delivered: boolean; reason?: string; messageId?: string }>('/admin/email/test', {
        method: 'POST', body: { to: testEmailTo.trim(), confirm: true, reason },
      });
      if (result.delivered) toast.success('Test email accepted', `The SMTP server accepted the message ${result.messageId ?? ''} for ${testEmailTo.trim()}. Check the inbox and the spam folder.`);
      else toast.error('Test email not delivered', result.reason ?? 'The SMTP server rejected the message.');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'email'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'system'] });
    } catch (error) { toast.error('Test email failed', errorMessage(error)); }
    finally { setBusy(false); }
  };

  const inspect = async (id: string) => {

    try { setInspection(await adminApi<Record<string, unknown>>(`/admin/games/${id}`)); }
    catch (error) { toast.error('Could not inspect game', errorMessage(error)); }
  };

  return (
    <div className="container">
      <PageHeader eyebrow="ADMIN CONTROL ROOM" title="Administration" description="Manage deposits, withdrawals, accounts and platform settings. Every sensitive change is audited and confirmed with your registered device passkey." />

      <div style={{ marginBottom: '1rem' }}>
        <AdminDevicesCard compact adminApi={adminApi} onManage={() => { setTab('settings'); setTimeout(() => document.getElementById('admin-devices')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60); }} />
      </div>
      <section className="card admin-action-confirm" style={{ marginBottom: '1rem' }}>
        <div className="grid-2"><label className="field"><span className="field-label">Reason for sensitive changes</span><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Document why this admin action is needed" /></label><label className="checkbox" style={{ alignSelf: 'end' }}><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> I reviewed and confirm the action</label></div>
      </section>
      <div className="admin-sections" role="tablist" aria-label="Administrator sections">{PRIMARY_TABS.map(({ id, label }) => <button key={id} className={`admin-section-tab ${tab === id ? 'active' : ''}`} role="tab" aria-selected={tab === id} onClick={() => setTab(id)}>{label}</button>)}<label className="admin-tools-select"><span className="sr-only">More administrator tools</span><select className="select" value={TOOL_TABS.some((item) => item.id === tab) ? tab : ''} onChange={(e) => { if (e.target.value) setTab(e.target.value as Tab); }}><option value="">More tools…</option>{TOOL_TABS.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label></div>

      {adminReady && tab === 'overview' && <div className="stack">
        {overview.isLoading && <div className="card"><span className="loading" /> Loading authoritative counts…</div>}
        {overview.error && <ErrorState message={errorMessage(overview.error)} retry={() => void overview.refetch()} />}
        {overview.data && <div className="stat-grid">
          {['users', 'activeGames', 'finishedGames', 'openDisputes', 'pendingSettlements', 'postedSettlements', 'pendingDeposits', 'pendingWithdrawals', 'openChallenges'].map((key) => <div className="card" key={key}><div className="stat-label">{key.replace(/([A-Z])/g, ' $1')}</div><div className="stat-value">{Number(overview.data[key] ?? 0)}</div></div>)}
        </div>}
        <div className="grid-2">
          <ReconciliationCard data={overview.data?.reconciliation} loading={overview.isLoading} />
          <SystemHealthCard data={system.data} loading={system.isLoading} />
        </div>
      </div>}

      {adminReady && tab === 'users' && <section className="card">
        <div className="filter-bar"><input className="input" placeholder="Search username or email" aria-label="Search users" value={search} onChange={(e) => setSearch(e.target.value)} /><span className="small muted">{users.data?.items.length ?? 0} accounts</span></div>
        {users.error && <ErrorState message={errorMessage(users.error)} retry={() => void users.refetch()} />}
        <div className="table-wrap"><table className="table"><thead><tr><th>User</th><th>Role</th><th>Status</th><th>Rating</th><th>Record</th><th>Verification</th><th>Actions</th></tr></thead>
          <tbody>{users.data?.items.map((row) => <tr key={String(row.id)}><td><strong>{String(row.username)}</strong><div className="tiny muted">{String(row.email)}</div></td>
            <td>{String(row.role)}</td><td><span className={`pill ${row.status === 'active' ? 'pill-success' : 'pill-danger'}`}>{String(row.status)}</span></td><td>{Number(row.rating)}</td>
            <td>{Number(row.wins)}/{Number(row.losses)}/{Number(row.draws)}</td>
            <td className="small">
              <div className="row" style={{ gap: '.3rem', flexWrap: 'wrap' }}>
                <span className={`pill ${row.email_verified ? 'pill-success' : ''}`}>email</span>
                <span className={`pill ${row.age_verified ? 'pill-success' : ''}`}>18+</span>
                <span className={`pill ${row.identity_verified ? 'pill-success' : ''}`}>ID</span>
                <span className={`pill ${row.eligibility_jurisdiction ? 'pill-success' : ''}`}>{row.eligibility_jurisdiction ? String(row.eligibility_jurisdiction) : 'no jurisdiction'}</span>
              </div>
            </td>
            <td><div className="row" style={{ gap: '.35rem', flexWrap: 'wrap' }}>
              <button className="btn btn-sm" disabled={busy || row.status === 'deleted'} onClick={() => void action(`/admin/users/${String(row.id)}/status`, { status: row.status === 'active' ? 'suspended' : 'active' })}>{row.status === 'active' ? 'Suspend' : row.status === 'deleted' ? 'Removed' : 'Reactivate'}</button>
              {row.role !== 'admin' && row.status !== 'deleted' && <button className="btn btn-sm btn-danger" disabled={busy} onClick={() => { if (window.confirm(`Remove ${String(row.username)}? This anonymises their profile and locks sign-in. Existing financial and audit records remain; any balance or pending payment must be resolved first.`)) void action(`/admin/users/${String(row.id)}/delete`); }}>Remove account</button>}
              <button className="btn btn-sm" onClick={() => setVerifyDraft({ id: String(row.id), username: String(row.username), age: !row.age_verified, identity: !row.identity_verified, jurisdiction: String(row.eligibility_jurisdiction ?? row.country ?? ''), location: true, reference: '', reason: '', confirm: false })}>Record checks</button>
            </div></td></tr>)}</tbody></table></div>
        {verifyDraft && <section className="card" style={{ marginTop: '1rem', background: 'var(--surface-2)' }}>
          <div className="card-header"><div><h2 className="card-title">Record verification · {verifyDraft.username}</h2><p className="card-subtitle">Only record checks you personally performed or a provider reported. Each record is audited with your administrator identity.</p></div><button className="btn btn-sm" onClick={() => setVerifyDraft(null)}>Close</button></div>
          <div className="stack">
            <label className="checkbox"><input type="checkbox" checked={verifyDraft.age} onChange={(e) => setVerifyDraft({ ...verifyDraft, age: e.target.checked })} /><span><strong>Age 18+ check performed</strong><br/><span className="tiny muted">Photo-ID or in-person age check. A self-declared date is never sufficient.</span></span></label>
            <label className="checkbox"><input type="checkbox" checked={verifyDraft.identity} onChange={(e) => setVerifyDraft({ ...verifyDraft, identity: e.target.checked })} /><span><strong>Identity check performed</strong><br/><span className="tiny muted">Name matches the account holder and a government ID.</span></span></label>
            <div className="form-grid">
              <label className="field"><span className="field-label">Verified jurisdiction (ISO-2, blank to skip)</span><input className="input" maxLength={2} placeholder="ZW" value={verifyDraft.jurisdiction} onChange={(e) => setVerifyDraft({ ...verifyDraft, jurisdiction: e.target.value.toUpperCase() })} /></label>
              <label className="field"><span className="field-label">Evidence reference</span><input className="input" placeholder="In-person check 2026-12-27 / ticket 12345" value={verifyDraft.reference} onChange={(e) => setVerifyDraft({ ...verifyDraft, reference: e.target.value })} /></label>
            </div>
            <label className="checkbox"><input type="checkbox" checked={verifyDraft.location} onChange={(e) => setVerifyDraft({ ...verifyDraft, location: e.target.checked })} disabled={!verifyDraft.jurisdiction.trim()} /><span>Location checked against that jurisdiction</span></label>
            <label className="field"><span className="field-label">Reason (audited, at least 8 characters)</span><textarea className="input" rows={2} value={verifyDraft.reason} onChange={(e) => setVerifyDraft({ ...verifyDraft, reason: e.target.value })} /></label>
            <label className="checkbox"><input type="checkbox" checked={verifyDraft.confirm} onChange={(e) => setVerifyDraft({ ...verifyDraft, confirm: e.target.checked })} /><span>I performed or reviewed these checks and this record is accurate.</span></label>
            <div className="row"><button className="btn btn-primary" disabled={verifyBusy} onClick={() => void submitVerification()}>Record verification</button><span className="tiny muted">Recording does not enable real money by itself; platform mode and legal approval still apply.</span></div>
          </div>
        </section>}
      </section>}

      {adminReady && (tab === 'games' || tab === 'fairplay') && <div className="stack">
        <section className="card"><div className="card-header"><h2 className="card-title">Games</h2>
          <div className="row"><input className="input" placeholder="Game UUID to inspect" value={gameId} onChange={(e) => setGameId(e.target.value)} /><button className="btn btn-sm" onClick={() => void inspect(gameId)} disabled={!gameId}>Inspect</button></div></div>
          {games.error && <ErrorState message={errorMessage(games.error)} retry={() => void games.refetch()} />}
          <div className="table-wrap"><table className="table"><thead><tr><th>ID</th><th>Players</th><th>Status</th><th>Result</th><th>Settlement</th><th>Fee</th><th>Inspect</th></tr></thead>
            <tbody>{games.data?.items.map((row) => <tr key={String(row.id)}><td className="mono tiny">{String(row.id).slice(0, 8)}</td><td>{String(row.white)} vs {String(row.black)}</td><td>{String(row.status)}</td><td>{String(row.result ?? '—')}</td><td>{String(row.settlement_status ?? 'none')}</td><td>{row.fee_cents ? formatMoney(Number(row.fee_cents)) : '—'}</td><td><button className="btn btn-sm" onClick={() => void inspect(String(row.id))}>Inspect</button></td></tr>)}</tbody></table></div>
        </section>
        {inspection && <section className="card"><div className="card-header"><h2 className="card-title">Game inspection</h2><button className="btn btn-sm" onClick={() => setInspection(null)}>Close</button></div><pre className="mono small" style={{ overflowX: 'auto', maxHeight: 420 }}>{JSON.stringify(inspection, null, 2)}</pre></section>}
        {tab === 'fairplay' && <section className="card" data-testid="fair-play-accounts">
          <div className="card-header"><div><h2 className="card-title">Account screening</h2><p className="card-subtitle">Every finished staked game is scored automatically. Most accounts never reach this list; the ones that do already have a payout hold or a pause attached, and a person can clear it.</p></div>
            <span className="pill">{fairPlayAccounts.data?.players.length ?? 0} flagged</span></div>
          {fairPlayAccounts.error && <ErrorState message={errorMessage(fairPlayAccounts.error)} retry={() => void fairPlayAccounts.refetch()} />}
          {fairPlayAccounts.data?.players.length === 0 && <EmptyState title="Nothing automated to look at">No account has crossed a threshold. Every game is still screened as it finishes.</EmptyState>}
          <div className="stack">{fairPlayAccounts.data?.players.map((row) => <div className="alert" key={row.userId} data-testid="fair-play-account">
            <div className="spread"><strong>{row.username}</strong>
              <span className={`pill ${row.tier === 'restrict' ? 'pill-danger' : row.tier === 'review' ? 'pill-warning' : ''}`}>{row.status === 'restricted' ? 'staked play paused' : row.tier}</span></div>
            <p className="small" style={{ margin: '.3rem 0' }}>{row.reason ?? 'No reason recorded'}</p>
            <p className="tiny muted" style={{ margin: 0 }}>
              {row.screenings} staked game{row.screenings === 1 ? '' : 's'} · {row.plies} moves · score {row.score}
              {Object.entries(row.signals ?? {}).filter(([, score]) => Number(score) >= 55).map(([key, score]) => ` · ${key} ${score}`).join('')}
            </p>
            <div className="row-wrap" style={{ marginTop: '.5rem' }}>
              <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => void action(`/admin/fair-play/players/${row.userId}/decision`, { decision: 'clear' })}>Clear account</button>
              <button className="btn btn-sm" disabled={busy} onClick={() => void action(`/admin/fair-play/players/${row.userId}/decision`, { decision: 'watch' })}>Keep watching</button>
              <button className="btn btn-sm btn-danger" disabled={busy} onClick={() => void action(`/admin/fair-play/players/${row.userId}/decision`, { decision: 'restrict' })}>Pause staked play</button>
            </div>
          </div>)}</div>
        </section>}
        {tab === 'fairplay' && <section className="card"><div className="card-header"><h2 className="card-title">Match reviews</h2><button className="btn btn-sm btn-primary" disabled={busy || !gameId} onClick={() => void action(`/admin/fair-play/${gameId}/review`)}>Run engine-similarity review</button></div>
          <p className="small muted">Signals are advisory. Nothing is banned, forfeited or confiscated here — a person decides, and the decision is recorded.</p>
          {reviews.data?.items.length === 0 && <EmptyState title="No match reviews">Staked games open a review automatically when a signal is elevated. You can also run one on any finished game.</EmptyState>}
          <div className="stack">{reviews.data?.items.map((row) => <FairPlayReviewCard key={String(row.id)} row={row as unknown as FairPlayReviewRow} busy={busy}
            decision={reviewDecision} onDecisionChange={setReviewDecision}
            onClear={() => void action(`/admin/reviews/${String(row.id)}/close`, { decision: `cleared — ${reviewDecision}`, notes: reviewDecision })}
            onHold={() => void action(`/admin/reviews/${String(row.id)}/hold`, { notes: reviewDecision.trim() || undefined })} />)}</div></section>}
      </div>}

      {adminReady && tab === 'disputes' && <section className="card"><div className="card-header"><h2 className="card-title">Disputes</h2><span className="pill">Human review required</span></div>
        {disputes.error && <ErrorState message={errorMessage(disputes.error)} retry={() => void disputes.refetch()} />}
        {disputes.data?.items.length === 0 && <EmptyState title="No disputes">No player has opened a dispute.</EmptyState>}
        <div className="stack">{disputes.data?.items.map((row) => <div className="alert" key={String(row.id)}>
          <div className="spread"><strong>{String(row.reason)}</strong><span className="pill">{String(row.status)}</span></div>
          <div className="small">{String(row.detail || 'No additional detail')} · game {String(row.game_id).slice(0, 8)} · settlement {String(row.settlement_status ?? 'none')}</div>
          {['open', 'under_review'].includes(String(row.status)) && <div className="row-wrap" style={{ marginTop: '.6rem' }}>
            <select className="select" value={decision} onChange={(e) => setDecision(e.target.value)} aria-label="Dispute decision"><option value="reject">Reject — settle authoritative result</option><option value="void">Void — refund / audited correction</option><option value="review">Keep under review</option></select>
            <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => void action(`/admin/disputes/${String(row.id)}/resolve`, { decision, notes: reason })}>Resolve dispute</button>
          </div>}
        </div>)}</div>
      </section>}

      {adminReady && tab === 'ledger' && <div className="stack">
        <div className="grid-2">
          <CommissionCard data={commissionReport.data} loading={commissionReport.isLoading} />
          <ReconciliationCard data={reconciliation.data} loading={reconciliation.isLoading} />
        </div>
        <section className="card"><div className="card-header"><div><h2 className="card-title">Pending settlements</h2><p className="card-subtitle">Games whose payout has not been posted yet. Reconciling retries each one exactly once.</p></div><span className="pill pill-muted">{settlements.data?.items.length ?? 0} records</span></div>
          <button className="btn btn-sm" disabled={busy} onClick={() => void action('/admin/settlements/reconcile')}>Reconcile pending settlements</button></section>
        <section className="card"><div className="card-header"><h2 className="card-title">Immutable ledger journal</h2><span className="pill">{ledger.data?.items.length ?? 0} lines</span></div>
          <div className="table-wrap" style={{ maxHeight: 500, overflowY: 'auto' }}><table className="table"><thead><tr><th>Date</th><th>Type</th><th>Reference</th><th>Account</th><th>Purpose</th><th className="text-right">Delta</th></tr></thead>
            <tbody>{ledger.data?.items.map((row, index) => <tr key={`${String(row.id)}-${index}`}><td>{new Date(String(row.created_at)).toLocaleString()}</td><td>{String(row.type)}</td><td className="mono tiny">{String(row.reference)}</td><td>{String(row.owner_type)}</td><td>{String(row.purpose)}</td><td className={`text-right mono ${Number(row.amount_cents) >= 0 ? 'positive' : 'negative'}`}>{Number(row.amount_cents) >= 0 ? '+' : ''}{formatMoney(Number(row.amount_cents))}</td></tr>)}</tbody></table></div>
        </section>
      </div>}

      {adminReady && ['deposits', 'withdrawals', 'settings'].includes(tab) && <div className="stack">
        {tab === 'settings' && <section className="card">
          <h2 className="card-title">Operator payment details</h2>
          <p className="card-subtitle">EcoCash and InnBucks are separate wallets. Each number is published to players on the matching deposit screen, saved immediately and shown without redeploying.</p>
          <form onSubmit={(event)=>{
            event.preventDefault();
            setBusy(true);
            const body = {
              ...operatorDetails,
              operatorName: operatorDetails.providers.ecocash.operatorName,
              operatorNumber: operatorDetails.providers.ecocash.operatorNumber,
            };
            void adminApi('/admin/mobile-money/settings',{method:'PUT',body})
              .then(()=>{toast.success('Operator details saved');void queryClient.invalidateQueries({queryKey:['admin','mobile-money-settings']});void queryClient.invalidateQueries({queryKey:['manual-mobile-money-config']});})
              .catch(err=>toast.error('Could not save details',errorMessage(err)))
              .finally(()=>setBusy(false));
          }}>
            <div className="grid-2">
              {(['ecocash','innbucks'] as const).map((provider)=>(
                <fieldset className="operator-account" key={provider}>
                  <legend className="field-label">{provider === 'ecocash' ? 'EcoCash account' : 'InnBucks account'}</legend>
                  <label className="field"><span className="field-label">Account name *</span>
                    <input className="input" required value={operatorDetails.providers[provider].operatorName}
                      aria-label={`${provider === 'ecocash' ? 'EcoCash' : 'InnBucks'} operator name`}
                      onChange={e=>setOperatorDetails(v=>({...v,providers:{...v.providers,[provider]:{...v.providers[provider],operatorName:e.target.value}}}))}/>
                  </label>
                  <label className="field"><span className="field-label">Mobile number (+2637XXXXXXXX) *</span>
                    <input className="input mono" required pattern="\+2637[0-9]{8}" value={operatorDetails.providers[provider].operatorNumber}
                      aria-label={`${provider === 'ecocash' ? 'EcoCash' : 'InnBucks'} operator number`}
                      onChange={e=>setOperatorDetails(v=>({...v,providers:{...v.providers,[provider]:{...v.providers[provider],operatorNumber:e.target.value}}}))}/>
                  </label>
                </fieldset>
              ))}
            </div>
            <div className="grid-2" style={{ marginTop: '.75rem' }}>
              {([
                ['supportPhone','Contact phone'],
                ['supportEmail','Support email'],
                ['depositNotice','Deposit window notice'],
                ['withdrawalNotice','Withdrawal window notice'],
              ] as const).map(([key,label])=>(
                <label className="field" key={key}><span className="field-label">{label} *</span>
                  <input className="input" required value={operatorDetails[key]} onChange={e=>setOperatorDetails(v=>({...v,[key]:e.target.value}))}/>
                </label>
              ))}
            </div>
            <button className="btn btn-primary" disabled={busy} style={{ marginTop: '.75rem' }}>Save operator details</button>
          </form>
        </section>}
        {tab === 'settings' && <section className="card" data-testid="payout-fee-editor">
          <div className="card-header">
            <div>
              <h2 className="card-title">Payout fee bands</h2>
              <p className="card-subtitle">
                What the provider charges to send, plus IMTT, per payout band. Basis points: 130 = 1.30%.
                {payoutFeeRules.data ? ` Free-tier allowance: ${payoutFeeRules.data.freeTierDailyCap} send${payoutFeeRules.data.freeTierDailyCap === 1 ? '' : 's'} per player per day.` : ''}
              </p>
            </div>
            <span className="pill">Editable · no redeploy</span>
          </div>
          <p className="tiny muted" style={{ marginTop: 0 }}>
            A published change (for example the USD IMTT cut from 2.00% to 1.75% on 1 January 2027) is a one-field edit here.
            Requests already in the queue keep the figures they were quoted.
          </p>
          {payoutFeeRules.error && <ErrorState message={errorMessage(payoutFeeRules.error)} retry={()=>void payoutFeeRules.refetch()} />}
          <div className="table-wrap"><table className="table fee-rule-table"><thead><tr><th>Provider</th><th>Band</th><th>Provider fee (bps)</th><th>IMTT (bps)</th><th>Buffer (¢)</th><th>Effective</th><th /></tr></thead>
            <tbody>{payoutFeeRules.data?.items.map((rule)=>{
              const draft = feeDraft[rule.id] ?? { providerFeeBps:String(rule.providerFeeBps), imttBps:String(rule.imttBps), bufferCents:String(rule.bufferCents) };
              const effective = (Number(draft.providerFeeBps)||0) + (Number(draft.imttBps)||0);
              return <tr key={rule.id}>
                <td>{rule.provider === 'ecocash' ? 'EcoCash' : 'InnBucks'}</td>
                <td className="mono">{formatMoney(rule.minCents)} – {formatMoney(rule.maxCents)}</td>
                {(['providerFeeBps','imttBps','bufferCents'] as const).map((field)=>(
                  <td key={field}>
                    <input className="input fee-rule-input" type="number" min={0} max={field === 'bufferCents' ? 100000 : 10000} step={1}
                      aria-label={`${rule.provider} ${field} for ${formatMoney(rule.minCents)} band`}
                      value={draft[field]}
                      onChange={e=>setFeeDraft(v=>({...v,[rule.id]:{...draft,[field]:e.target.value}}))}/>
                  </td>
                ))}
                <td className="mono">{(effective/100).toFixed(2)}%</td>
                <td>
                  <button className="btn btn-sm" disabled={busy} onClick={()=>{
                    setBusy(true);
                    void adminApi(`/admin/payout-fee-rules/${rule.id}`,{method:'PUT',body:{
                      providerFeeBps:Number(draft.providerFeeBps),
                      imttBps:Number(draft.imttBps),
                      bufferCents:Number(draft.bufferCents),
                    }}).then(()=>{
                      toast.success('Fee band saved','New quotes use the updated rate; queued payouts keep their snapshot.');
                      void queryClient.invalidateQueries({queryKey:['admin','payout-fee-rules']});
                      void queryClient.invalidateQueries({queryKey:['manual-mobile-money-config']});
                    }).catch(err=>toast.error('Could not save the fee band',errorMessage(err))).finally(()=>setBusy(false));
                  }}>Save</button>
                </td>
              </tr>;
            })}</tbody></table></div>
        </section>}
        {tab === 'settings' && <section className="card"><h2 className="card-title">Admin email alerts</h2><p className="small soft">Send a test message to the configured admin alert inbox. No player or payment details are included.</p><button className="btn btn-sm" disabled={busy} onClick={() => void adminApi('/admin/alerts/test',{method:'POST',body:{}}).then((raw)=>{const result=raw as {delivered:boolean;reason?:string|null};return result.delivered?toast.success('Test alert sent'):toast.error('Test alert not delivered',result.reason??'Check email settings.');}).catch((error)=>toast.error('Could not send test alert',errorMessage(error)))}>Send test admin alert</button></section>}
        {tab === 'settings' && <AdminDevicesCard adminApi={adminApi} />}
        {tab === 'settings' && <section className="card"><h2 className="card-title">Administrator security</h2><p className="small muted">Sign in with your password and verified email. Sensitive changes also require a registered device — manage those above.</p><form className="grid-2" onSubmit={(event) => { event.preventDefault(); if (adminPasswordDraft.newPassword !== adminPasswordDraft.confirmPassword) { toast.error('Passwords do not match'); return; } void adminApi('/auth/change-password', { method: 'POST', body: { currentPassword: adminPasswordDraft.currentPassword, newPassword: adminPasswordDraft.newPassword } }).then(() => { toast.success('Password changed', 'Please sign in again with the new password.'); setAdminPasswordDraft({ currentPassword: '', newPassword: '', confirmPassword: '' }); }).catch((error) => toast.error('Password change failed', errorMessage(error))); }}><label className="field"><span className="field-label">Current password</span><input className="input" type="password" autoComplete="current-password" required value={adminPasswordDraft.currentPassword} onChange={(e) => setAdminPasswordDraft({ ...adminPasswordDraft, currentPassword: e.target.value })} /></label><label className="field"><span className="field-label">New password</span><input className="input" type="password" autoComplete="new-password" minLength={12} required value={adminPasswordDraft.newPassword} onChange={(e) => setAdminPasswordDraft({ ...adminPasswordDraft, newPassword: e.target.value })} /></label><label className="field"><span className="field-label">Confirm new password</span><input className="input" type="password" autoComplete="new-password" required value={adminPasswordDraft.confirmPassword} onChange={(e) => setAdminPasswordDraft({ ...adminPasswordDraft, confirmPassword: e.target.value })} /></label><button className="btn btn-primary" disabled={!adminPasswordDraft.currentPassword || adminPasswordDraft.newPassword.length < 12}>Change password with passkey approval</button></form></section>}
        {tab !== 'settings' && <section className="card"><div className="card-header"><div><h2 className="card-title">{tab === 'deposits' ? 'Deposit approvals' : 'Withdrawal approvals'}</h2><p className="card-subtitle">Verify external receipts/payouts before approving. Every decision is locked, journaled and audited.</p></div><span className="pill">{tab === 'deposits' ? (mobileMoneyQueue.data?.deposits.length ?? 0) : (mobileMoneyQueue.data?.withdrawals.length ?? 0)} pending</span></div>
          <input className="input" placeholder="Search code, name, phone or username" aria-label="Search mobile money requests" value={search} onChange={e=>setSearch(e.target.value)} />
          {approvalLocked && <p className="admin-lock-hint tiny" data-testid="approval-lock-hint"><Icon name="lock" size={13} /> {approvalHint}</p>}
          {mobileMoneyQueue.error&&<ErrorState message={errorMessage(mobileMoneyQueue.error)} retry={()=>void mobileMoneyQueue.refetch()} />}
          {tab === 'deposits' && <><h3>Deposit requests</h3><div className="table-wrap"><table className="table"><thead><tr><th>Player</th><th>Legal name</th><th>Phone</th><th>Provider</th><th>Amount</th><th>Approval code</th><th>Submitted</th><th>Actions</th></tr></thead><tbody>
            {mobileMoneyQueue.data?.deposits.map(row=><tr key={String(row.id)}><td>@{String(row.username)}</td><td>{String(row.legal_name)}</td><td className="mono">{String(row.mobile_money_number)}</td><td>{String(row.provider)}</td><td>{formatMoney(Number(row.amount_cents))}</td><td><button className="btn btn-sm" onClick={()=>void navigator.clipboard.writeText(String(row.approval_code))}>{String(row.approval_code)} · Copy</button></td><td>{new Date(String(row.created_at)).toLocaleString()}</td><td className="row-wrap">{ownRequest(row) ? <span className="tiny muted" data-testid="own-request">Your own request — a second administrator must review it.</span> : <><button className="btn btn-sm btn-primary" disabled={busy||approvalLocked} title={approvalLocked?approvalHint:''} onClick={()=>void action(`/admin/deposits/${String(row.id)}/approve`)}>Approve</button><button className="btn btn-sm" disabled={busy||approvalLocked} title={approvalLocked?approvalHint:''} onClick={()=>void action(`/admin/deposits/${String(row.id)}/reject`)}>Reject</button></>}</td></tr>)}
            {!mobileMoneyQueue.data?.deposits.length&&<tr><td colSpan={8} className="muted">No pending deposits.</td></tr>}
          </tbody></table></div></>}
          {tab === 'withdrawals' && <><h3>Withdrawal requests</h3>
          <label className="field" style={{ maxWidth: 420 }}>
            <span className="field-label">Payout confirmation code (from your EcoCash / InnBucks receipt)</span>
            <input className="input" value={payoutCode} onChange={e=>setPayoutCode(e.target.value)} placeholder="e.g. PP261228.1420.C48219" maxLength={80} />
            <span className="field-hint">Send the money from your own EcoCash/InnBucks app first, then record the code the provider gave you. The player sees it against their payout and can match it to their SMS.</span>
          </label>
          <div className="payout-cards">
            {mobileMoneyQueue.data?.withdrawals.map((row)=>{
              const payout: PendingPayout = {
                id: String(row.id), username: row.username === undefined ? undefined : String(row.username),
                legal_name: String(row.legal_name), mobile_money_number: String(row.mobile_money_number),
                provider: String(row.provider), amount_cents: Number(row.amount_cents),
                net_send_cents: row.net_send_cents === undefined || row.net_send_cents === null ? null : Number(row.net_send_cents),
                fee_cents: row.fee_cents === undefined || row.fee_cents === null ? null : Number(row.fee_cents),
                payout_reference: String(row.payout_reference), created_at: String(row.created_at),
              };
              return <article className="card payout-card" key={payout.id} data-testid="pending-payout">
                <div className="card-header">
                  <div>
                    <h3 className="card-title">@{payout.username ?? 'player'} · {payout.provider === 'ecocash' ? 'EcoCash' : 'InnBucks'}</h3>
                    <p className="card-subtitle">Requested {new Date(payout.created_at).toLocaleString()}</p>
                  </div>
                  <span className="pill">{formatMoney(payout.amount_cents)} from wallet</span>
                </div>
                <PayoutInstruction payout={payout} onCopy={(value,label)=>{
                  void navigator.clipboard.writeText(value).then(()=>toast.success(label ?? 'Copied')).catch(()=>toast.error('Could not copy','Copy it manually.'));
                }} />
                {Number(row.fair_play_holds ?? 0) > 0 && <div className="fair-play-hold" data-testid="fair-play-hold">
                  <Icon name="lock" size={15} />
                  <div>
                    <strong>Open fair-play review on staked win — hold payout until reviewed</strong>
                    <p className="tiny muted" style={{ margin: 0 }}>
                      {Number(row.fair_play_holds)} open review{Number(row.fair_play_holds) === 1 ? '' : 's'} on a staked game this player won. Clear or uphold it under Fair play first.
                    </p>
                    <label className="check-row tiny">
                      <input type="checkbox" checked={!!fairPlayOverrides[payout.id]} onChange={(event) => setFairPlayOverrides({ ...fairPlayOverrides, [payout.id]: event.target.checked })} />
                      I reviewed this case and release the payout anyway
                    </label>
                  </div>
                </div>}
                <div className="row-wrap" style={{ marginTop: '.6rem' }}>
                  {ownRequest(row)
                    ? <span className="tiny muted" data-testid="own-request">Your own payout — a second administrator must review it.</span>
                    : <>
                        <button className="btn btn-sm btn-primary" disabled={busy||approvalLocked||payoutCode.trim().length<4||(Number(row.fair_play_holds ?? 0)>0&&!fairPlayOverrides[payout.id])}
                          title={approvalLocked?approvalHint:payoutCode.trim().length<4?'Record the payout confirmation code above first.':Number(row.fair_play_holds ?? 0)>0&&!fairPlayOverrides[payout.id]?'Release the fair-play hold deliberately before paying.':''}
                          onClick={()=>void action(`/admin/withdrawals/${payout.id}/mark-paid`,{payoutCode:payoutCode.trim(),...(Number(row.fair_play_holds ?? 0)>0?{confirmFairPlay:true}:{})})}>Mark paid</button>
                        <button className="btn btn-sm" disabled={busy||approvalLocked} title={approvalLocked?approvalHint:''}
                          onClick={()=>void action(`/admin/withdrawals/${payout.id}/reject`)}>Reject</button>
                      </>}
                </div>
              </article>;
            })}
            {!mobileMoneyQueue.data?.withdrawals.length&&<p className="muted small">No pending payouts.</p>}
          </div></>}
          {tab === 'withdrawals' && <><h3>Withdrawal requests</h3>
          <label className="field" style={{ maxWidth: 420 }}>
            <span className="field-label">Payout confirmation code (from your EcoCash / InnBucks receipt)</span>
            <input className="input" value={payoutCode} onChange={e=>setPayoutCode(e.target.value)} placeholder="e.g. PP261228.1420.C48219" maxLength={80} />
            <span className="field-hint">Send the money from your own EcoCash/InnBucks app first, then record the code the provider gave you. The player sees it against their payout and can match it to their SMS.</span>
          </label>
          <div className="table-wrap"><table className="table"><thead><tr><th>Player</th><th>Legal name</th><th>Phone</th><th>Provider</th><th>Amount</th><th>Payout reference</th><th>Requested</th><th>Actions</th></tr></thead><tbody>
            {mobileMoneyQueue.data?.withdrawals.map(row=><tr key={String(row.id)}><td>@{String(row.username)}</td><td>{String(row.legal_name)}</td><td className="mono">{String(row.mobile_money_number)}</td><td>{String(row.provider)}</td><td>{formatMoney(Number(row.amount_cents))}</td><td><button className="btn btn-sm" onClick={()=>void navigator.clipboard.writeText(String(row.payout_reference))}>{String(row.payout_reference)} · Copy</button></td><td>{new Date(String(row.created_at)).toLocaleString()}</td><td className="row-wrap">{ownRequest(row) ? <span className="tiny muted" data-testid="own-request">Your own payout — a second administrator must review it.</span> : <>{Number(row.fair_play_holds ?? 0)>0 && <span className="pill pill-danger" title="An open fair-play review is holding this payout">Fair-play hold ({Number(row.fair_play_holds)})</span>}<button className="btn btn-sm btn-primary" disabled={busy||approvalLocked||payoutCode.trim().length<4||(Number(row.fair_play_holds ?? 0)>0&&!fairPlayOverrides[String(row.id)])} title={approvalLocked?approvalHint:payoutCode.trim().length<4?'Record the payout confirmation code above first.':Number(row.fair_play_holds ?? 0)>0&&!fairPlayOverrides[String(row.id)]?'Open fair-play review — release the hold above first.':''} onClick={()=>void action(`/admin/withdrawals/${String(row.id)}/mark-paid`,{payoutCode:payoutCode.trim(),...(Number(row.fair_play_holds ?? 0)>0?{confirmFairPlay:true}:{})})}>Mark paid</button><button className="btn btn-sm" disabled={busy||approvalLocked} title={approvalLocked?approvalHint:''} onClick={()=>void action(`/admin/withdrawals/${String(row.id)}/reject`)}>Reject</button></>}</td></tr>)}
            {!mobileMoneyQueue.data?.withdrawals.length&&<tr><td colSpan={8} className="muted">No pending payouts.</td></tr>}
          </tbody></table></div></>}
        </section>}
      </div>}

      {adminReady && tab === 'providers' && <div className="split"><div className="stack">
        <section className="card">
          <div className="card-header">
            <div><h2 className="card-title">Email delivery</h2>
              <p className="card-subtitle">Verification and password-reset mail is sent by the server. Nothing is reported as delivered unless the SMTP server accepted it.</p></div>
            <span className={`pill ${emailStatus.data?.configured ? 'pill-success' : 'pill-danger'}`}>{emailStatus.data?.configured ? 'Configured' : 'Not configured'}</span>
          </div>
          {emailStatus.isLoading && <div className="card"><span className="loading" /> Reading mail configuration…</div>}
          {emailStatus.error && <ErrorState message={errorMessage(emailStatus.error)} retry={() => void emailStatus.refetch()} />}
          {emailStatus.data && <div className="stack">
            <div className="small mono">{String(emailStatus.data.provider)} · {String(emailStatus.data.host || 'SMTP_URL')}:{String(emailStatus.data.port)} · {emailStatus.data.secure ? 'TLS' : 'STARTTLS'}</div>
            <div className="small">From <strong>{String(emailStatus.data.from)}</strong>{emailStatus.data.user ? ` · authenticated as ${String(emailStatus.data.user)}` : ''}</div>
            {Array.isArray(emailStatus.data.problems) && emailStatus.data.problems.length > 0 && <div className="alert alert-danger"><strong>Configuration problems.</strong><ul className="small">{emailStatus.data.problems.map((problem: string) => <li key={problem}>{problem}</li>)}</ul></div>}
            {emailStatus.data.lastError && <div className="alert alert-warning small"><strong>Last failure.</strong> {String(emailStatus.data.lastError)}</div>}
            {emailStatus.data.lastSuccessAt && <div className="tiny muted">Last accepted by the SMTP server: {new Date(String(emailStatus.data.lastSuccessAt)).toLocaleString()}</div>}
            <div className="row-wrap">
              <label className="field grow" style={{ minWidth: 220 }}><span className="field-label">Send a real test message to</span>
                <input className="input" type="email" value={testEmailTo} onChange={(e) => setTestEmailTo(e.target.value)} placeholder="you@gmail.com" /></label>
              <button className="btn btn-sm" style={{ marginTop: '1.2rem' }} disabled={busy || !confirmed || reason.trim().length < 8} onClick={() => void sendTestEmail()}>Send test email</button>
            </div>
            <p className="tiny muted">Uses explicit confirmation and a documented reason; sensitive changes require a registered passkey. Run <code>npm run email:test -- address</code> on the server for the same check from the command line.</p>
          </div>}
        </section>
        <section className="card"><h2 className="card-title">Deposits</h2><div className="table-wrap"><table className="table"><thead><tr><th>User</th><th>Provider</th><th>Amount</th><th>Status</th><th>Sandbox</th><th>Reference</th></tr></thead><tbody>{deposits.data?.items.map((row) => <tr key={String(row.id)}><td>{String(row.username)}</td><td>{String(row.provider)}</td><td>{formatMoney(Number(row.amount_cents))}</td><td>{String(row.status)}</td><td>{row.sandbox ? 'yes' : 'no'}</td><td className="mono tiny">{String(row.provider_reference ?? '—')}</td></tr>)}</tbody></table></div></section>
        <section className="card"><h2 className="card-title">Withdrawals</h2><div className="table-wrap"><table className="table"><thead><tr><th>User</th><th>Provider</th><th>Amount</th><th>Status</th><th>Destination</th></tr></thead><tbody>{withdrawals.data?.items.map((row) => <tr key={String(row.id)}><td>{String(row.username)}</td><td>{String(row.provider)}</td><td>{formatMoney(Number(row.amount_cents))}</td><td>{String(row.status)}</td><td>{String(row.destination)}</td></tr>)}</tbody></table></div></section>
        <section className="card"><h2 className="card-title">Provider events</h2><div className="table-wrap" style={{ maxHeight: 300, overflowY: 'auto' }}><table className="table"><thead><tr><th>Received</th><th>Provider</th><th>Signature</th><th>Event</th><th>Processed</th></tr></thead><tbody>{providerEvents.data?.items.map((row) => <tr key={String(row.id)}><td>{new Date(String(row.received_at)).toLocaleString()}</td><td>{String(row.provider)}</td><td>{row.signature_valid ? 'valid' : 'invalid'}</td><td className="mono tiny">{String(row.event_id).slice(0, 30)}</td><td>{row.processed_at ? 'yes' : 'no'}</td></tr>)}</tbody></table></div></section>
      </div></div>}

      {adminReady && tab === 'agents' && <div className="split"><div className="stack">
        <section className="card">
          <div className="card-header"><div><h2 className="card-title">Cash agents</h2>
            <p className="card-subtitle">Teller codes, float custody and daily limits. Cash on hand is the negative balance of the agent's custody account.</p></div>
            <span className="pill">{cashAgents.data?.items.length ?? 0}</span></div>
          {cashAgents.error && <ErrorState message={errorMessage(cashAgents.error)} retry={() => void cashAgents.refetch()} />}
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Agent</th><th>Cash on hand</th><th>Today in / out</th><th>Open</th><th>Status</th><th /></tr></thead>
            <tbody>{cashAgents.data?.items.map((row) => (
              <tr key={String(row.id)}>
                <td><strong className="mono">{String(row.code)}</strong><div className="tiny muted">{String(row.name)}{row.location ? ` · ${String(row.location)}` : ''}<br />{String(row.username)}</div></td>
                <td>{formatMoney(Number(row.cashHeldCents))}<div className="tiny muted">limit {formatMoney(Number(row.voucherLimitCents))}/code</div></td>
                <td className="small">{formatMoney(Number(row.todayDepositCents))} / {formatMoney(Number(row.todayPayoutCents))}</td>
                <td>{Number(row.openVouchers)}</td>
                <td><span className={`pill ${row.status === 'active' ? 'pill-success' : 'pill-danger'}`}>{String(row.status)}</span></td>
                <td className="row-wrap">
                  <button className="btn btn-sm" disabled={busy || Number(row.cashHeldCents) <= 0} onClick={() => setRemitForm({ agentId: String(row.id), amount: (Number(row.cashHeldCents) / 100).toFixed(2), reference: '' })}>Remit</button>
                  <button className="btn btn-sm" disabled={busy} onClick={() => void action(`/admin/cash-agents/${String(row.id)}/status`, { status: row.status === 'active' ? 'suspended' : 'active' })}>{row.status === 'active' ? 'Suspend' : 'Resume'}</button>
                </td>
              </tr>
            ))}</tbody>
          </table></div>
          {remitForm && <div className="alert" style={{ marginTop: '.75rem' }}>
            <strong>Record cash handed in</strong>
            <div className="row-wrap" style={{ marginTop: '.5rem' }}>
              <label className="field" style={{ minWidth: 130 }}><span className="field-label">Amount (USD)</span>
                <input className="input" type="number" min="0.01" step="0.01" value={remitForm.amount} onChange={(e) => setRemitForm({ ...remitForm, amount: e.target.value })} /></label>
              <label className="field grow" style={{ minWidth: 180 }}><span className="field-label">Bank slip / reference</span>
                <input className="input" value={remitForm.reference} onChange={(e) => setRemitForm({ ...remitForm, reference: e.target.value })} /></label>
              <button className="btn btn-sm" style={{ marginTop: '1.2rem' }} disabled={busy || remitForm.reference.trim().length < 2}
                onClick={() => void action(`/admin/cash-agents/${remitForm.agentId}/remit`, { amountCents: Math.round(Number(remitForm.amount) * 100), reference: remitForm.reference }).then(() => setRemitForm(null))}>Confirm remittance</button>
              <button className="btn btn-sm" style={{ marginTop: '1.2rem' }} onClick={() => setRemitForm(null)}>Cancel</button>
            </div>
          </div>}
        </section>

        <section className="card">
          <div className="card-header"><div><h2 className="card-title">Cash vouchers</h2>
            <p className="card-subtitle">Codes are stored as hashes, so staff cannot retrieve a lost code; cancel it and issue a new one. Search by the last four characters the player reads out.</p></div>
            <div className="row-wrap" style={{ alignItems: 'center' }}>
              <input className="input mono" style={{ width: 140 }} value={tellerCode} onChange={(e) => setTellerCode(agentCodeDraft(e.target.value))} placeholder="last 4" aria-label="Filter vouchers by last four characters" />
              <span className="pill">{visibleVouchers.length} / {cashVouchers.data?.items.length ?? 0}</span>
            </div></div>
          <div className="table-wrap" style={{ maxHeight: 340, overflowY: 'auto' }}><table className="table">
            <thead><tr><th>Issued</th><th>Agent</th><th>Type</th><th>Amount</th><th>Player</th><th>Status</th><th /></tr></thead>
            <tbody>{visibleVouchers.map((row) => (
              <tr key={String(row.id)}>
                <td className="tiny">{new Date(String(row.issuedAt)).toLocaleString()}<div className="mono tiny muted">••••{String(row.codeLast4)}</div></td>
                <td className="mono tiny">{String(row.agentCode)}</td>
                <td className="small">{String(row.kind)}{row.sandbox ? ' · test' : ''}</td>
                <td>{formatMoney(Number(row.amountCents))}</td>
                <td className="small">{row.playerUsername ? String(row.playerUsername) : '—'}</td>
                <td><span className={`pill ${row.status === 'redeemed' || row.status === 'paid' ? 'pill-success' : row.status === 'issued' ? 'pill-accent' : 'pill-danger'}`}>{String(row.status)}</span></td>
                <td>{row.status === 'issued' && <button className="btn btn-sm" disabled={busy} onClick={() => void action(`/admin/cash-vouchers/${String(row.id)}/cancel`, { reason })}>Cancel</button>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        </section>
      </div><div className="stack">
        <section className="card">
          <div className="card-header"><h2 className="card-title">Register a cash agent</h2></div>
          <div className="stack">
            <p className="tiny muted" style={{ marginBottom: 0 }}>The account must already exist. Registering promotes it to the agent role and gives it a custody float account. Uses explicit confirmation and a documented reason; sensitive changes require a registered passkey.</p>
            <label className="field"><span className="field-label">Username or email</span>
              <input className="input" value={agentForm.usernameOrEmail} onChange={(e) => setAgentForm({ ...agentForm, usernameOrEmail: e.target.value })} placeholder="TellerOne" /></label>
            <div className="row"><label className="field grow"><span className="field-label">Agent code</span>
              <input className="input mono" value={agentCodeDraft(agentForm.code)} onChange={(e) => setAgentForm({ ...agentForm, code: agentCodeDraft(e.target.value) })} placeholder="BTM01" /></label>
              <label className="field grow"><span className="field-label">Display name</span>
              <input className="input" value={agentForm.name} onChange={(e) => setAgentForm({ ...agentForm, name: e.target.value })} placeholder="Bulawayo Main" /></label></div>
            <label className="field"><span className="field-label">Location</span>
              <input className="input" value={agentForm.location} onChange={(e) => setAgentForm({ ...agentForm, location: e.target.value })} placeholder="8th Avenue, Bulawayo" /></label>
            <div className="row"><label className="field grow"><span className="field-label">Per-code limit (USD)</span>
              <input className="input" type="number" min="1" value={agentForm.voucherLimit} onChange={(e) => setAgentForm({ ...agentForm, voucherLimit: e.target.value })} /></label>
              <label className="field grow"><span className="field-label">Daily in (USD)</span>
              <input className="input" type="number" min="1" value={agentForm.dailyDepositLimit} onChange={(e) => setAgentForm({ ...agentForm, dailyDepositLimit: e.target.value })} /></label>
              <label className="field grow"><span className="field-label">Daily out (USD)</span>
              <input className="input" type="number" min="1" value={agentForm.dailyPayoutLimit} onChange={(e) => setAgentForm({ ...agentForm, dailyPayoutLimit: e.target.value })} /></label></div>
            <button className="btn btn-primary btn-block" disabled={busy || !confirmed || reason.trim().length < 8 || agentForm.usernameOrEmail.trim().length < 3 || agentForm.code.trim().length < 3}
              onClick={() => void action('/admin/cash-agents', {
                usernameOrEmail: agentForm.usernameOrEmail.trim(), code: agentForm.code.trim(), name: agentForm.name.trim() || agentForm.usernameOrEmail.trim(),
                location: agentForm.location.trim() || undefined,
                voucherLimitCents: Math.round(Number(agentForm.voucherLimit) * 100),
                dailyDepositLimitCents: Math.round(Number(agentForm.dailyDepositLimit) * 100),
                dailyPayoutLimitCents: Math.round(Number(agentForm.dailyPayoutLimit) * 100),
              })}>Register agent</button>
          </div>
        </section>
      </div></div>}

      {adminReady && tab === 'support' && <div className="stack">
        <section className="card">
          <div className="card-header"><div><h2 className="card-title">Support requests</h2><p className="card-subtitle">Each ticket carries the page, browser and measured latency captured at submission.</p></div>
            <button className="btn btn-sm" onClick={() => void supportTickets.refetch()}>Refresh</button></div>
          {supportTickets.error && <ErrorState message={errorMessage(supportTickets.error)} retry={() => void supportTickets.refetch()} />}
          {supportTickets.data?.items.length === 0 && <EmptyState title="No support requests">Player reports appear here with their diagnostics.</EmptyState>}
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Ref</th><th>Received</th><th>From</th><th>Category</th><th>Page</th><th>Message</th><th>Diagnostics</th></tr></thead>
            <tbody>{supportTickets.data?.items.map((row) => (
              <tr key={String(row.id)}>
                <td className="mono tiny">{String(row.reference)}</td>
                <td className="tiny">{new Date(String(row.createdAt)).toLocaleString()}</td>
                <td className="tiny">{String(row.username ?? 'guest')}<div className="muted">{String(row.email)}</div></td>
                <td className="tiny">{String(row.category)}</td>
                <td className="tiny mono">{String(row.page ?? '—')}</td>
                <td className="tiny" style={{ maxWidth: 320, whiteSpace: 'pre-wrap' }}>{String(row.message)}</td>
                <td className="tiny mono" style={{ maxWidth: 200, overflowWrap: 'anywhere' }}>{JSON.stringify(row.diagnostics ?? {})}</td>
              </tr>
            ))}</tbody>
          </table></div>
        </section>
      </div>}
      {adminReady && tab === 'security' && <div className="stack">
        <section className="card"><h2 className="card-title">Recent admin actions</h2><div className="table-wrap"><table className="table"><thead><tr><th>Date</th><th>Actor</th><th>Action</th><th>Target</th><th>Reason</th><th>Outcome</th></tr></thead><tbody>{adminActions.data?.items.map((row) => <tr key={String(row.id)}><td>{new Date(String(row.created_at)).toLocaleString()}</td><td className="mono tiny">{String(row.actor_id).slice(0, 8)}</td><td>{String(row.action)}</td><td>{String(row.target_id).slice(0, 12)}</td><td>{String(row.reason)}</td><td>{String(row.outcome)}</td></tr>)}</tbody></table></div></section>
        <div className="grid-2"><section className="card"><h2 className="card-title">Security events</h2><div style={{ maxHeight: 350, overflowY: 'auto' }}><pre className="mono tiny">{JSON.stringify(securityEvents.data?.items ?? [], null, 2)}</pre></div></section>
          <section className="card"><h2 className="card-title">Immutable audit events</h2><div style={{ maxHeight: 350, overflowY: 'auto' }}><pre className="mono tiny">{JSON.stringify(auditLogs.data?.items ?? [], null, 2)}</pre></div></section></div>
      </div>}

      {adminReady && tab === 'responsible' && <div className="split"><section className="card"><h2 className="card-title">Active restrictions</h2>
        {restrictions.data?.items.length === 0 && <EmptyState title="No restrictions">No responsible-play restriction is active.</EmptyState>}
        <div className="stack">{restrictions.data?.items.map((row) => <div className="alert" key={String(row.id)}><strong>{String(row.username)}</strong> · {String(row.type).replaceAll('_', ' ')}<div className="tiny muted">Value {row.value_cents === null ? 'n/a' : formatMoney(Number(row.value_cents))} · active: {String(row.active)}</div></div>)}</div>
      </section><aside className="card"><h2 className="card-title">Set restriction</h2><div className="stack">
        <label className="field"><span className="field-label">User UUID</span><input className="input mono small" value={restriction.userId} onChange={(e) => setRestriction((r) => ({ ...r, userId: e.target.value }))} /></label>
        <label className="field"><span className="field-label">Type</span><select className="select" value={restriction.type} onChange={(e) => setRestriction((r) => ({ ...r, type: e.target.value }))}><option value="daily_deposit_limit">Daily deposit limit</option><option value="daily_stake_limit">Daily stake limit</option><option value="session_limit">Session limit</option><option value="self_exclusion">Self-exclusion</option></select></label>
        <label className="field"><span className="field-label">Value (USD cents)</span><input className="input" type="number" min="0" value={restriction.value} onChange={(e) => setRestriction((r) => ({ ...r, value: e.target.value }))} /></label>
        <label className="field"><span className="field-label">Expires (optional ISO)</span><input className="input" type="datetime-local" value={restriction.expiresAt} onChange={(e) => setRestriction((r) => ({ ...r, expiresAt: e.target.value }))} /></label>
        <button className="btn btn-primary" disabled={busy} onClick={() => void action('/admin/responsible-play', { userId: restriction.userId, type: restriction.type, valueCents: Number(restriction.value), expiresAt: restriction.expiresAt ? new Date(restriction.expiresAt).toISOString() : null })}>Apply restriction</button>
      </div></aside></div>}

      {adminReady && tab === 'compliance' && <div className="split"><div className="stack">
        {kycEnabled && <section className="card" data-testid="kyc-health"><h2 className="card-title">Verification engine health</h2>
          {kycHealth.error && <ErrorState message={errorMessage(kycHealth.error)} retry={() => void kycHealth.refetch()} />}
          {kycHealth.data && (() => {
            const verdict = String(kycHealth.data.verdict);
            const probe = (kycHealth.data.probe ?? {}) as Record<string, any>;
            const backlog = (kycHealth.data.backlog ?? {}) as Record<string, any>;
            const reconciliation = (kycHealth.data.reconciliation ?? {}) as Record<string, any>;
            const tone = verdict === 'ready' ? 'pill-success' : verdict === 'degraded' ? 'pill-warning' : 'pill-danger';
            const label = verdict === 'ready' ? 'Provider reachable' : verdict === 'credentials' ? 'API key rejected'
              : verdict === 'unreachable' ? 'Provider unreachable' : verdict === 'degraded' ? 'Provider degraded' : 'No provider connected';
            return <div className="stack" style={{ gap: '.5rem' }}>
              <div className="row" style={{ flexWrap: 'wrap', gap: '.4rem' }}>
                <span className={`pill ${tone}`} data-testid="kyc-verdict">{label}</span>
                <span className={`pill ${kycHealth.data.automaticApproval ? 'pill-success' : 'pill-warning'}`}>
                  {kycHealth.data.automaticApproval ? 'Automatic approval active' : 'Manual approval required'}
                </span>
                {probe.host && <span className="pill mono tiny">{String(probe.host)}</span>}
                {typeof probe.latencyMs === 'number' && <span className="pill">{String(probe.latencyMs)} ms</span>}
                {probe.httpStatus && <span className="pill">HTTP {String(probe.httpStatus)}</span>}
              </div>
              <p className="small soft" style={{ margin: 0 }} data-testid="kyc-probe-detail">{String(probe.detail ?? '')}</p>
              <div className="row" style={{ gap: '.4rem', flexWrap: 'wrap' }}>
                <button className="btn btn-sm" disabled={busy} onClick={() => void probeKyc()}>Test provider now</button>
                <button className="btn btn-sm" disabled={busy} onClick={() => void reconcileKyc()}>Poll open sessions</button>
                {probe.at && <span className="tiny muted">checked {new Date(String(probe.at)).toLocaleTimeString()}</span>}
              </div>
              {Array.isArray(kycHealth.data.actions) && <ul className="small soft" style={{ margin: 0, paddingLeft: '1.1rem' }}>
                {kycHealth.data.actions.map((action: string) => <li key={action}>{action}</li>)}
              </ul>}
              <div className="row" style={{ gap: '.4rem', flexWrap: 'wrap' }}>
                <span className={`pill ${backlog.pending > 0 ? 'pill-warning' : ''}`}>open sessions: {String(backlog.pending ?? 0)}</span>
                <span className={`pill ${backlog.stalePending > 0 ? 'pill-danger' : ''}`}>waiting &gt;5 min: {String(backlog.stalePending ?? 0)}</span>
                <span className="pill">approved: {String(backlog.approved ?? 0)}</span>
                <span className="pill">declined: {String(backlog.declined ?? 0)}</span>
                <span className="pill">review: {String(backlog.review ?? 0)}</span>
                <span className={`pill ${kycHealth.data.webhook?.secretSet ? '' : 'pill-warning'}`}>
                  webhook {kycHealth.data.webhook?.secretSet ? 'signed' : 'not signed'}
                </span>
                <span className="pill">polling {reconciliation.lastRunAt ? `last ${new Date(String(reconciliation.lastRunAt)).toLocaleTimeString()}` : 'pending'}</span>
              </div>
            </div>;
          })()}
        </section>}
        {kycEnabled && <section className="card"><h2 className="card-title">Automated age &amp; identity verification</h2>
          {kyc.error && <ErrorState message={errorMessage(kyc.error)} retry={() => void kyc.refetch()} />}
          {kyc.data && <div className="stack" style={{ gap: '.5rem' }}>
            <div className="row" style={{ flexWrap: 'wrap', gap: '.4rem' }}>
              <span className={`pill ${kyc.data.configured ? 'pill-success' : 'pill-danger'}`}>{kyc.data.configured ? `${String(kyc.data.provider)} connected` : 'not connected'}</span>
              {kyc.data.sessionUrlHost && <span className="pill">{String(kyc.data.sessionUrlHost)}</span>}
              <span className="pill">18+ at {String(kyc.data.ageThreshold)}</span>
              <span className="pill">{kyc.data.trustIdForAge ? 'ID document accepted for age' : 'age needs a date of birth or age signal'}</span>
            </div>
            {!kyc.data.configured && <div className="alert alert-warning">
              <strong>Users cannot self-verify yet.</strong> Set {Array.isArray(kyc.data.missing) && kyc.data.missing.length ? kyc.data.missing.join(', ') : 'the provider environment variables'} and redeploy. Until then only the audited record on the Users tab can verify an account.
            </div>}
            {(() => {
              // The provider's own rejection sentence, surfaced where an operator
              // actually looks. Without this the card said only "400", and the
              // reason lived in runtime logs that the dashboard never shows.
              const failure = Array.isArray(kyc.data.sessions)
                ? kyc.data.sessions.find((row: Record<string, any>) => row.status === 'failed' && row.failureReason)
                : null;
              if (!failure) return null;
              const reason = String(failure.failureReason);
              const hint = /provider_http_40[13]/.test(reason)
                ? 'A 401/403 here is the API key: it is wrong, revoked, or from a different environment (live key, sandbox app).'
                : /workflow_id|workflow/i.test(reason)
                  ? 'workflow_id means that id does not exist for this key, or the workflow is still a draft — publish it and copy the UUID from the workflow itself.'
                  : /callback/i.test(reason)
                    ? 'callback means the provider refused the return URL: allowlist the site URL in the provider dashboard.'
                    : 'The provider answered with the text above; compare it with the provider dashboard before changing anything else.';
              const httpStatus = /provider_http_(\d{3})/.exec(reason)?.[1];
              return <div className="alert alert-warning small">
                <strong>Last rejected request:</strong>{' '}
                {httpStatus && <span className="pill pill-danger">HTTP {httpStatus}</span>}{' '}
                <span className="mono tiny">{reason}</span>
                <div className="tiny muted" style={{ marginTop: '.25rem' }}>{hint}</div>
              </div>;
            })()}
            <p className="small soft" style={{ margin: 0 }}>Webhook URL for the provider dashboard: <span className="mono tiny">{String(kyc.data.webhookUrl)}</span></p>
            <div className="row" style={{ gap: '.4rem' }}>
              {Object.entries(kyc.data.counts ?? {}).map(([key, value]) => <span className="pill" key={key}>{key}: {String(value)}</span>)}
            </div>
            {Array.isArray(kyc.data.sessions) && kyc.data.sessions.length > 0 && <div className="table-wrap"><table className="table"><thead><tr><th>User</th><th>Status</th><th>Reference</th><th>Notes</th><th>Created</th></tr></thead>
              <tbody>{kyc.data.sessions.slice(0, 10).map((row: Record<string, any>) => <tr key={String(row.id)}>
                <td>{String(row.username ?? '—')}</td>
                <td><span className={`pill ${row.status === 'approved' ? 'pill-success' : row.status === 'declined' || row.status === 'failed' ? 'pill-danger' : ''}`}>{String(row.status)}</span></td>
                <td className="mono tiny">{String(row.reference ?? '—')}</td>
                <td className="tiny">{Array.isArray(row.notes) && row.notes.length ? row.notes.join(', ') : String(row.failureReason ?? '—')}</td>
                <td className="tiny muted">{new Date(String(row.createdAt)).toLocaleString()}</td>
              </tr>)}</tbody></table></div>}
          </div>}
        </section>}
        <section className="card"><h2 className="card-title">Compliance status</h2><pre className="mono small" style={{ overflowX: 'auto' }}>{JSON.stringify(compliance.data ?? {}, null, 2)}</pre></section>
        <section className="card"><h2 className="card-title">Jurisdiction policies</h2>
          <p className="small soft">Server-enforced. A client country setting cannot override these rules.</p>
          <div className="table-wrap"><table className="table"><thead><tr><th>Code</th><th>Free</th><th>Money</th><th>Types</th><th>Providers</th><th>Reason</th></tr></thead>
            <tbody>{jurisdictions.data?.items.map((row) => <tr key={String(row.code)}><td><strong>{String(row.code)}</strong><div className="tiny muted">{String(row.label)}</div></td><td>{row.freePlayAllowed ? 'yes' : 'no'}</td><td>{row.realMoneyAllowed ? 'yes' : 'no'}</td><td className="mono tiny">{Array.isArray(row.permittedCompetitionTypes) ? row.permittedCompetitionTypes.join(', ') : String(row.permittedCompetitionTypes)}</td><td className="mono tiny">{Array.isArray(row.allowedProviders) ? row.allowedProviders.join(', ') || 'none' : String(row.allowedProviders)}</td><td className="small">{String(row.reason)}</td></tr>)}</tbody></table></div>
        </section>
        <section className="card"><h2 className="card-title">Currency design</h2>
          <p className="small soft">The ledger is USD-cent based. Other currencies get separate wallet accounts and explicit, non-applied conversion quotes.</p>
          <div className="grid-2">
            <div><h3>Exchange rates</h3>{exchangeRates.data?.items.length === 0 && <p className="small muted">No explicit rate recorded.</p>}
              <div className="stack" style={{ gap: '.35rem' }}>{exchangeRates.data?.items.slice(0, 5).map((row) => <div className="alert" key={String(row.id)} style={{ padding: '.5rem' }}><strong>{String(row.from_currency).trim()}/{String(row.to_currency).trim()} {String(row.rate)}</strong><div className="tiny muted">{String(row.source)} · {new Date(String(row.effective_at)).toISOString()}</div></div>)}</div>
            </div>
            <div><h3>Record a rate</h3><div className="stack" style={{ gap: '.4rem' }}>
              <div className="row"><input className="input" value={rate.fromCurrency} maxLength={3} onChange={(e) => setRate((r) => ({ ...r, fromCurrency: e.target.value.toUpperCase() }))} aria-label="From currency" /><input className="input" value={rate.toCurrency} maxLength={3} onChange={(e) => setRate((r) => ({ ...r, toCurrency: e.target.value.toUpperCase() }))} aria-label="To currency" /></div>
              <input className="input" value={rate.rate} onChange={(e) => setRate((r) => ({ ...r, rate: e.target.value }))} aria-label="Exchange rate" />
              <input className="input" value={rate.source} onChange={(e) => setRate((r) => ({ ...r, source: e.target.value }))} aria-label="Rate source" />
              <button className="btn btn-sm" disabled={busy} onClick={() => void action('/admin/currencies/rates', rate)}>Record explicit rate</button>
            </div></div>
          </div>
        </section>
        <section className="card"><h2 className="card-title">Platform configuration</h2><pre className="mono small">{JSON.stringify(config.data?.items ?? [], null, 2)}</pre></section>
      </div><aside className="card"><h2 className="card-title">Commission setting</h2>
        <p className="small soft">Changing commission affects new quotes only. Games already started retain their locked hashed terms.</p>
        <label className="field"><span className="field-label">Basis points (500 = 5%)</span><input className="input" type="number" min="0" max="2500" value={commission} onChange={(e) => setCommission(e.target.value)} /></label>
        <button className="btn btn-primary btn-block" style={{ marginTop: '.75rem' }} disabled={busy} onClick={() => void action('/admin/config/commission', { bps: Number(commission) })}>Update commission</button>
        <div className="alert alert-warning" style={{ marginTop: '.75rem' }}><strong>Legal review required.</strong> A fee change does not enable real money and does not replace regulatory approval.</div>
        <hr className="divider" />
        <h3 className="card-title">Update jurisdiction policy</h3>
        <div className="stack" style={{ gap: '.4rem' }}>
          <div className="row"><input className="input" value={policy.code} maxLength={2} onChange={(e) => setPolicy((p) => ({ ...p, code: e.target.value.toUpperCase() }))} aria-label="Jurisdiction code" /><input className="input" value={policy.label} onChange={(e) => setPolicy((p) => ({ ...p, label: e.target.value }))} aria-label="Jurisdiction label" /></div>
          <label className="checkbox"><input type="checkbox" checked={policy.freePlayAllowed} onChange={(e) => setPolicy((p) => ({ ...p, freePlayAllowed: e.target.checked }))} /> Free play allowed</label>
          <label className="checkbox"><input type="checkbox" checked={policy.realMoneyAllowed} onChange={(e) => setPolicy((p) => ({ ...p, realMoneyAllowed: e.target.checked }))} /> Real money allowed</label>
          <input className="input" value={policy.types} onChange={(e) => setPolicy((p) => ({ ...p, types: e.target.value }))} aria-label="Permitted competition types" placeholder="free,test,real" />
          <input className="input" value={policy.providers} onChange={(e) => setPolicy((p) => ({ ...p, providers: e.target.value }))} aria-label="Approved providers" placeholder="paynow,ecocash,pesepay" />
          <input className="input" value={policy.reason} onChange={(e) => setPolicy((p) => ({ ...p, reason: e.target.value }))} aria-label="Policy reason" placeholder="Documented reason" />
          <button className="btn btn-sm btn-primary" disabled={busy || !confirmed || reason.trim().length < 8} onClick={() => void action('/admin/jurisdictions', {
            ...policy,
            permittedCompetitionTypes: policy.types.split(',').map((v) => v.trim()).filter(Boolean),
            allowedProviders: policy.providers.split(',').map((v) => v.trim()).filter(Boolean),
            ageVerificationRequired: true, identityVerificationRequired: true,
          })}>Save server policy</button>
        </div>
      </aside></div>}
    </div>
  );
}
