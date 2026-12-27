import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../app/AuthProvider';
import { useToast } from '../app/ToastProvider';

const categories = ['Account/Login', 'Live Game/Pairing Bug', 'Feature Request', 'Fair-Play Report', 'General'] as const;
export function SupportPage() {
  const { user } = useAuth();
  const location = useLocation();
  const toast = useToast();
  const [category, setCategory] = useState<(typeof categories)[number]>('General');
  const [message, setMessage] = useState('');
  const [diagnostics, setDiagnostics] = useState(false);
  const contact = useQuery({ queryKey: ['my-support-contact'], queryFn: () => api<{ email: string }>('/me/contact'), enabled: !!user, staleTime: 60_000 });
  const [email, setEmail] = useState('');
  useEffect(()=>{ if(contact.data?.email) setEmail(contact.data.email); },[contact.data?.email]);
  const [username, setUsername] = useState(user?.username ?? '');
  const prepare = async () => {
    const snapshot = diagnostics ? `\n\nDiagnostics (user opted in):\nBrowser: ${navigator.userAgent}\nViewport width: ${window.innerWidth}px\nLast ping: unavailable\nRoute: ${location.pathname}${location.search}` : '';
    const text = `Category: ${category}\nUsername: ${username || '(not provided)'}\nEmail: ${email || '(not provided)'}\n\n${message}${snapshot}`;
    try { await navigator.clipboard.writeText(text); toast.success('Support report copied', 'Paste it into a support message using your preferred contact channel.'); }
    catch { toast.error('Clipboard unavailable', 'Select and copy the report text manually.'); }
  };
  return <div className="container container-narrow"><header className="page-header"><span className="eyebrow">Support</span><h1>How can we help?</h1><p className="soft">Prepare a support report. Nothing is sent automatically; you choose where to share it.</p></header>
    <form className="card stack" onSubmit={e=>{e.preventDefault();void prepare();}}>
      <label className="field"><span className="field-label">Category</span><select className="select" value={category} onChange={e=>setCategory(e.target.value as typeof category)}>{categories.map(item=><option key={item}>{item}</option>)}</select></label>
      <div className="grid-2"><label className="field"><span className="field-label">Email (optional)</span><input className="input" type="email" value={email} onChange={e=>setEmail(e.target.value)} autoComplete="email" /></label><label className="field"><span className="field-label">Username (optional)</span><input className="input" value={username} onChange={e=>setUsername(e.target.value)} /></label></div>
      <label className="field"><span className="field-label">Message</span><textarea className="input" rows={6} required maxLength={4000} value={message} onChange={e=>setMessage(e.target.value)} placeholder="Describe what happened and what you expected." /></label>
      <label className="checkbox"><input type="checkbox" checked={diagnostics} onChange={e=>setDiagnostics(e.target.checked)} /><span>Attach a diagnostics snapshot (browser, viewport width, route; no passwords or account tokens).</span></label>
      <div className="row-wrap"><button className="btn btn-primary" type="submit" disabled={!message.trim()}>Copy support report</button><Link className="btn" to="/help">Visit Help</Link></div>
      <p className="tiny muted">{user ? `Signed in as ${user.username}; you can edit the contact details above.` : 'Sign in is optional for general questions.'}</p>
    </form>
  </div>;
}
