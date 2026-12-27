import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { ChallengeView, TimeControl } from '@shared/contracts';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../app/AuthProvider';
import { useToast } from '../app/ToastProvider';
import { Icon } from './Icon';

/**
 * One-tap "play a friend": pick a time control and colour, get a shareable
 * short link, and send it. Nothing else is required — no modal, no form.
 */
const CHOICES: Array<{ key: string; label: string; hint: string; timeControl: TimeControl }> = [
  { key: '1+0', label: '1+0', hint: 'Bullet', timeControl: { category: 'bullet', baseMs: 60_000, incrementMs: 0 } },
  { key: '3+2', label: '3+2', hint: 'Blitz', timeControl: { category: 'blitz', baseMs: 180_000, incrementMs: 2_000 } },
  { key: '5+0', label: '5+0', hint: 'Blitz', timeControl: { category: 'blitz', baseMs: 300_000, incrementMs: 0 } },
  { key: '10+0', label: '10+0', hint: 'Rapid', timeControl: { category: 'rapid', baseMs: 600_000, incrementMs: 0 } },
];
const COLORS = [
  { key: 'random', label: 'Random' },
  { key: 'white', label: 'White' },
  { key: 'black', label: 'Black' },
] as const;

function label(choiceKey: string): string {
  const choice = CHOICES.find((item) => item.key === choiceKey);
  return choice ? `${choice.label} ${choice.hint}` : choiceKey;
}

function remaining(expiresAt: string): number {
  return Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000));
}

function clock(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

export function PlayAFriend({ compact = false }: { compact?: boolean }) {
  const { user } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const [choice, setChoice] = useState('3+2');
  const [color, setColor] = useState<(typeof COLORS)[number]['key']>('random');
  const [busy, setBusy] = useState(false);
  const [invite, setInvite] = useState<{ challenge: ChallengeView; url: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [showQr, setShowQr] = useState(false);
  const [qr, setQr] = useState<string | null>(null);
  const [left, setLeft] = useState(0);
  const copyTimer = useRef<number | null>(null);

  useEffect(() => {
    if (!invite) return;
    setLeft(remaining(invite.challenge.expiresAt));
    const timer = window.setInterval(() => setLeft(remaining(invite.challenge.expiresAt)), 1000);
    return () => window.clearInterval(timer);
  }, [invite]);

  // The QR encoder is only fetched when a player actually asks for it.
  useEffect(() => {
    if (!showQr || !invite || qr) return;
    let cancelled = false;
    void import('qrcode')
      .then((mod) => mod.toDataURL(invite.url, { margin: 0, width: 220, errorCorrectionLevel: 'M' }))
      .then((data) => { if (!cancelled) setQr(data); })
      .catch(() => { if (!cancelled) setShowQr(false); });
    return () => { cancelled = true; };
  }, [showQr, invite, qr]);

  const shareText = useMemo(() => invite
    ? `Play me in ${label(choice)} on Rookstone Arena — free game, no stake: ${invite.url}`
    : '', [invite, choice]);

  const create = async () => {
      if (!user) { navigate(`/auth?next=${encodeURIComponent('/play')}`); return; }
    const timeControl = CHOICES.find((item) => item.key === choice)?.timeControl;
    if (!timeControl) return;
    setBusy(true);
    try {
      const result = await api<{ challenge: ChallengeView; inviteUrl: string | null }>('/challenges', {
        method: 'POST',
        body: { kind: 'private', timeControl, stakeCents: 0, ratingRange: 300, creatorColor: color },
      });
      if (!result.inviteUrl) throw new Error('The server did not return an invitation link.');
      setInvite({ challenge: result.challenge, url: result.inviteUrl });
      // Seed the countdown from the server expiry in the same commit, so the card
      // never flashes "expired" for a frame while the interval starts.
      setLeft(remaining(result.challenge.expiresAt));
      setQr(null);
      setShowQr(false);
      toast.success('Invite ready', 'Send the link — the game starts when they accept.');
    } catch (error) {
      toast.error('Could not create invite', errorMessage(error));
    } finally { setBusy(false); }
  };

  const copy = async () => {
    if (!invite) return;
    try {
      await navigator.clipboard.writeText(invite.url);
      setCopied(true);
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error('Copy failed', 'Select the link and copy it manually.');
    }
  };

  const cancel = async () => {
    if (!invite) return;
    try {
      await api(`/challenges/${invite.challenge.id}`, { method: 'DELETE' });
      toast.info('Invite cancelled', 'The link no longer works.');
    } catch (error) {
      toast.error('Could not cancel invite', errorMessage(error));
    } finally { setInvite(null); setQr(null); setShowQr(false); }
  };

  // Expired is decided by the server timestamp, not by the tick counter (which
  // is still 0 on the first render after the invite arrives).
  const expired = invite ? Date.parse(invite.challenge.expiresAt) <= Date.now() : false;

  if (invite) {
    return (
      <section className={`card play-friend${compact ? ' play-friend-compact' : ''}`} aria-live="polite">
        <div className="card-header">
          <div>
            <h2 className="card-title">{expired ? 'Invite expired' : 'Invite ready'}</h2>
            <p className="card-subtitle">
              {label(choice)} · {invite.challenge.creatorColor === 'random' ? 'random colours' : `${invite.challenge.creatorColor} for you`}
              {!expired && <> · Expires in <strong>{clock(left)}</strong></>}
            </p>
          </div>
          <button className="btn btn-sm" onClick={() => void cancel()}>{expired ? 'Clear' : 'Cancel'}</button>
        </div>
        <div className="share-strip">
          <input className="input mono" readOnly value={invite.url} aria-label="Invitation link" onFocus={(e) => e.currentTarget.select()} />
          <button className="btn btn-primary" onClick={() => void copy()} disabled={expired}>
            {copied ? <><Icon name="check" size={16} /> Copied</> : 'Copy link'}
          </button>
        </div>
        <div className="row" style={{ flexWrap: 'wrap', gap: '.5rem' }}>
          <a
            className="btn"
            href={`https://wa.me/?text=${encodeURIComponent(shareText)}`}
            target="_blank"
            rel="noreferrer noopener"
            aria-disabled={expired}
          >
            <Icon name="share" size={16} /> Share on WhatsApp
          </a>
          <button className="btn" onClick={() => setShowQr((value) => !value)} aria-pressed={showQr}>
            {showQr ? 'Hide QR' : 'Show QR'}
          </button>
          {expired && <button className="btn btn-primary" onClick={() => { setInvite(null); void create(); }}>New invite</button>}
        </div>
        {showQr && qr && (
          <div className="qr-panel">
            <img src={qr} alt="QR code for this invitation link" width={180} height={180} />
            <p className="tiny muted" style={{ margin: 0 }}>Two phones, one table — scan to open the challenge.</p>
          </div>
        )}
      </section>
    );
  }

  return (
    <section className={`card play-friend${compact ? ' play-friend-compact' : ''}`} data-signed-in={Boolean(user)}>
      <div className="card-header">
        <div>
          <h2 className="card-title">Play a friend</h2>
          <p className="card-subtitle">One tap creates a link. Send it anywhere — WhatsApp, class group, QR on the table.</p>
        </div>
      </div>
      <div className="segmented" role="group" aria-label="Invite time control">
        {CHOICES.map((item) => (
          <button key={item.key} type="button" aria-pressed={choice === item.key} onClick={() => setChoice(item.key)}>
            {item.label}
          </button>
        ))}
      </div>
      <div className="row" style={{ marginTop: '.65rem', flexWrap: 'wrap', gap: '.5rem', alignItems: 'center' }}>
        <span className="tiny muted">You play</span>
        <div className="segmented" role="group" aria-label="Your colour">
          {COLORS.map((item) => (
            <button key={item.key} type="button" aria-pressed={color === item.key} onClick={() => setColor(item.key)}>
              {item.label}
            </button>
          ))}
        </div>
        <button className="btn btn-primary" onClick={() => void create()} disabled={busy}>
          {busy ? <span className="loading" /> : <Icon name="link" size={16} />} Create invite link
        </button>
      </div>
      <p className="tiny muted" style={{ margin: '.5rem 0 0' }}>
        Free game, no stake. Your friend taps the link, signs in if needed, and lands straight on the board.
      </p>
    </section>
  );
}
