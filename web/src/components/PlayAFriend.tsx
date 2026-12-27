import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  ALLOWED_STAKES_CENTS, TIME_PRESETS, formatStakeCents, isStakeAllowed,
  type ChallengeView, type TimeControl,
} from '@shared/contracts';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../app/AuthProvider';
import { useToast } from '../app/ToastProvider';
import { Icon } from './Icon';
import { PotBreakdown } from './PotBreakdown';

/**
 * One compact card for "play this person": pick a time control and a stake, and
 * get a link you can send. Free links are always available; stake links quote the
 * server first and require the exact hashed terms before creation. If the server
 * says staking is closed, the card still shows the full pot arithmetic and the
 * reason — never a silent, dead button.
 */
const CHOICES: Array<{ key: string; label: string; hint: string; timeControl: TimeControl }> = [
  { key: '1+0', label: '1+0', hint: 'Bullet', timeControl: { category: 'bullet', baseMs: 60_000, incrementMs: 0 } },
  { key: '3+2', label: '3+2', hint: 'Blitz', timeControl: TIME_PRESETS.blitz },
  { key: '5+0', label: '5+0', hint: 'Blitz', timeControl: { category: 'blitz', baseMs: 300_000, incrementMs: 0 } },
  { key: '10+0', label: '10+0', hint: 'Rapid', timeControl: { category: 'rapid', baseMs: 600_000, incrementMs: 0 } },
];
const COLOURS = [
  { key: 'random', label: 'Random' },
  { key: 'white', label: 'White' },
  { key: 'black', label: 'Black' },
] as const;
/** The ladder a bet link may use. $1/$5/$10 are the headline choices. */
const QUICK_STAKES = [100, 500, 1000];
const FEE_BPS = 500;

interface BetQuote {
  terms: { stakeCents: number; potCents: number; feeCents: number; payoutCents: number; feeBps: number } | null;
  termsHash: string | null;
  feeBps: number;
  mode: 'free' | 'test' | 'real';
  label: string;
  disclosures: string[];
  allowed: boolean;
  blockers: string[];
}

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
  const [color, setColor] = useState<(typeof COLOURS)[number]['key']>('random');
  const [stakeCents, setStakeCents] = useState(0);
  const [customDollars, setCustomDollars] = useState('');
  const [customOpen, setCustomOpen] = useState(false);
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [invite, setInvite] = useState<{ challenge: ChallengeView; url: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [showQr, setShowQr] = useState(false);
  const [qr, setQr] = useState<string | null>(null);
  const [left, setLeft] = useState(0);
  const copyTimer = useRef<number | null>(null);

  const timeControl = CHOICES.find((item) => item.key === choice)?.timeControl;

  // The quote is the server's answer, not a local guess: fee, payout, mode and
  // whether this player is allowed to stake at all.
  const quote = useQuery({
    queryKey: ['bet-link-quote', choice, stakeCents],
    queryFn: () => api<BetQuote>('/competitions/quote', {
      method: 'POST',
      body: { context: 'challenge', kind: 'private', timeControl, stakeCents, ratingRange: 300 },
    }),
    enabled: stakeCents > 0 && !!timeControl,
    staleTime: 30_000,
    retry: false,
  });
  const stakingAllowed = stakeCents === 0 || Boolean(quote.data?.allowed);
  const feeBps = quote.data?.feeBps ?? FEE_BPS;

  useEffect(() => {
    setTermsAccepted(false);
  }, [stakeCents, choice]);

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
    ? (stakeCents > 0
      ? `Play me for ${formatStakeCents(stakeCents)} on Rookstone Arena — ${label(choice)}, pot ${formatStakeCents(stakeCents * 2)}: ${invite.url}`
      : `Play me in ${label(choice)} on Rookstone Arena — free game, no stake: ${invite.url}`)
    : '', [invite, choice, stakeCents]);

  const customCents = Math.round(Number(customDollars) * 100);
  const customValid = !customOpen || (Number.isFinite(customCents) && isStakeAllowed(customCents));

  const create = async () => {
    if (!user) { navigate(`/auth?next=${encodeURIComponent('/play')}`); return; }
    if (!timeControl) return;
    if (customOpen && !customValid) {
      toast.error('Unsupported stake', 'Choose one of the listed USD amounts.');
      return;
    }
    if (stakeCents > 0) {
      if (quote.data && !quote.data.allowed) {
        toast.error('Stakes are closed on this server', quote.data.blockers[0] ?? 'The server has not enabled money play.');
        return;
      }
      if (!termsAccepted || !quote.data?.termsHash) {
        toast.error('Accept the exact terms', 'The hashed competition terms must be accepted before a stake link exists.');
        return;
      }
    }
    setBusy(true);
    try {
      const result = await api<{ challenge: ChallengeView; inviteUrl: string | null }>('/challenges', {
        method: 'POST',
        body: {
          kind: 'private', timeControl, stakeCents, ratingRange: 300, creatorColor: color,
          ...(stakeCents > 0 ? { acceptedTermsHash: quote.data?.termsHash } : {}),
        },
      });
      if (!result.inviteUrl) throw new Error('The server did not return an invitation link.');
      setInvite({ challenge: result.challenge, url: result.inviteUrl });
      setLeft(remaining(result.challenge.expiresAt));
      setQr(null);
      setShowQr(false);
      toast.success(stakeCents > 0 ? 'Stake link ready' : 'Invite ready',
        stakeCents > 0 ? 'Send it — the stakes are only reserved when they accept.' : 'Send the link — the game starts when they accept.');
    } catch (error) {
      toast.error('Could not create the link', errorMessage(error));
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
      toast.info('Link cancelled', 'The link no longer works.');
    } catch (error) {
      toast.error('Could not cancel the link', errorMessage(error));
    } finally { setInvite(null); setQr(null); setShowQr(false); }
  };

  const expired = invite ? Date.parse(invite.challenge.expiresAt) <= Date.now() : false;

  if (invite) {
    return (
      <section id="bet-link" className={`card play-friend${compact ? ' play-friend-compact' : ''}`} aria-live="polite">
        <div className="card-header">
          <div>
            <h2 className="card-title">{expired ? 'Link expired' : stakeCents > 0 ? 'Stake link ready' : 'Invite ready'}</h2>
            <p className="card-subtitle">
              {label(choice)} · {invite.challenge.creatorColor === 'random' ? 'random colours' : `${invite.challenge.creatorColor} for you`}
              {stakeCents > 0 && <> · {formatStakeCents(stakeCents)} each</>}
              {!expired && <> · expires in <strong>{clock(left)}</strong></>}
            </p>
          </div>
          <button className="btn btn-sm" onClick={() => void cancel()}>{expired ? 'Clear' : 'Cancel'}</button>
        </div>
        <div className="share-strip">
          <input className="input mono" readOnly value={invite.url} aria-label="Invitation link" onFocus={(e) => e.currentTarget.select()} />
          <button className="btn btn-primary" onClick={() => void copy()} disabled={expired}>
            {copied ? <><Icon name="check" size={16} /> Copied ✓</> : 'Copy link'}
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
          {expired && <button className="btn btn-primary" onClick={() => { setInvite(null); void create(); }}>New link</button>}
        </div>
        {showQr && qr && (
          <div className="qr-panel">
            <img src={qr} alt="QR code for this invitation link" width={180} height={180} />
            <p className="tiny muted" style={{ margin: 0 }}>Two phones, one table — scan to open the match contract.</p>
          </div>
        )}
      </section>
    );
  }

  const quickStake = QUICK_STAKES.includes(stakeCents) ? stakeCents : 0;

  return (
    <section className={`card play-friend${compact ? ' play-friend-compact' : ''}`} data-signed-in={Boolean(user)}>
      <div className="card-header">
        <div>
          <h2 className="card-title">Play a friend</h2>
          <p className="card-subtitle">One card, one link. Free or staked — WhatsApp, class group, QR on the table.</p>
        </div>
      </div>

      <div className="segmented" role="group" aria-label="Link time control">
        {CHOICES.map((item) => (
          <button key={item.key} type="button" aria-pressed={choice === item.key} onClick={() => setChoice(item.key)}>
            {item.label}
          </button>
        ))}
      </div>

      <div className="field" style={{ marginTop: '.65rem' }}>
        <span className="field-label">Stake each</span>
        <div className="stake-grid">
          <button type="button" className="stake-option" aria-pressed={stakeCents === 0}
            onClick={() => { setStakeCents(0); setCustomOpen(false); }}>Free</button>
          {QUICK_STAKES.map((amount) => (
            <button type="button" key={amount} className="stake-option" aria-pressed={quickStake === amount && !customOpen}
              onClick={() => { setStakeCents(amount); setCustomOpen(false); }}>
              {formatStakeCents(amount)}
            </button>
          ))}
          <button type="button" className="stake-option" aria-pressed={customOpen}
            onClick={() => { setCustomOpen(true); setStakeCents(customCents > 0 ? customCents : 250); }}>
            Custom
          </button>
        </div>
        {customOpen && (
          <div className="row" style={{ marginTop: '.4rem', gap: '.4rem' }}>
            <input className="input" style={{ maxWidth: 140 }} inputMode="decimal" placeholder="Amount in USD"
              value={customDollars}
              onChange={(event) => {
                const next = event.target.value.replace(/[^0-9.]/g, '');
                setCustomDollars(next);
                const cents = Math.round(Number(next) * 100);
                if (Number.isFinite(cents) && cents > 0) setStakeCents(cents);
              }} />
            <span className="tiny muted">
              {customDollars === '' ? 'Whole dollars or cents.'
                : !customValid ? `Not a supported stake. Use ${ALLOWED_STAKES_CENTS.map((c) => formatStakeCents(c)).slice(0, 6).join(', ')}…`
                  : `Stake ${formatStakeCents(customCents)} per player.`}
            </span>
          </div>
        )}
      </div>

      <div className="row" style={{ marginTop: '.65rem', flexWrap: 'wrap', gap: '.5rem', alignItems: 'center' }}>
        <span className="tiny muted">You play</span>
        <div className="segmented" role="group" aria-label="Your colour">
          {COLOURS.map((item) => (
            <button key={item.key} type="button" aria-pressed={color === item.key} onClick={() => setColor(item.key)}>
              {item.label}
            </button>
          ))}
        </div>
        <button className="btn btn-primary" onClick={() => void create()}
          disabled={busy || (stakeCents > 0 && (!stakingAllowed || (!!quote.data && !termsAccepted)))}>
          {busy ? <span className="loading" /> : <Icon name="link" size={16} />}
          {stakeCents > 0 ? 'Create bet link' : 'Create invite link'}
        </button>
      </div>

      {stakeCents > 0 && (
        <>
          <div style={{ marginTop: '.7rem' }}>
            <PotBreakdown
              stakeCents={stakeCents}
              feeBps={feeBps}
              mode={quote.data?.mode ?? 'free'}
              terms={quote.data?.terms ?? null}
              note={quote.data?.label ?? null}
            />
          </div>
          {quote.isLoading && <p className="tiny muted">Checking the server quote…</p>}
          {quote.error && <p className="tiny muted">The server quote could not be loaded; the link stays disabled until it can.</p>}
          {quote.data && !quote.data.allowed && (
            <div className="alert alert-warning" style={{ marginTop: '.5rem' }}>
              <strong>Stakes are closed on this server.</strong>
              <div className="tiny" style={{ marginTop: '.25rem' }}>{quote.data.blockers.slice(0, 3).join(' ')}</div>
              <div className="tiny muted">Your pot preview above is exact; free links are always available.</div>
            </div>
          )}
          {quote.data?.allowed && quote.data.termsHash && (
            <label className="check-row" style={{ marginTop: '.5rem' }}>
              <input type="checkbox" checked={termsAccepted} onChange={(event) => setTermsAccepted(event.target.checked)} />
              <span className="tiny">
                I accept the exact hashed terms: {quote.data.label} · draws follow the disclosed policy.
              </span>
            </label>
          )}
        </>
      )}

      <p className="tiny muted" style={{ margin: '.5rem 0 0' }}>
        Free links never touch a wallet. Stake links reserve funds on the server only when your friend accepts.
      </p>
    </section>
  );
}
