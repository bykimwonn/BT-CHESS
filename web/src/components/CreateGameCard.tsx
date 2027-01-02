import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ALLOWED_STAKES_CENTS, formatMoney, formatStakeCents, isStakeAllowed,
  type ChallengeView, type PlatformStatus, type TimeControl, type WalletView,
} from '@shared/contracts';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../app/AuthProvider';
import { useToast } from '../app/ToastProvider';
import { Icon } from './Icon';
import { PotBreakdown } from './PotBreakdown';
import { QuoteDisclosure, type CompetitionQuote } from './Competition';

/**
 * The one "create a game" surface in the product (dashboard and /play are the
 * same component, so the stake arithmetic, time controls and terms acceptance
 * can never drift between them).
 *
 * Money rules it must keep:
 * - exactly one payout preview, and it is shown only when a stake is selected;
 * - the numbers come from the server quote, never from a hardcoded example;
 * - a staked post requires the accepted terms (`acceptedTermsHash`), which
 *   the server re-checks, and it reserves nothing until an opponent accepts.
 */

const TIME_CONTROLS: Array<{ key: string; label: string; hint: string; timeControl: TimeControl }> = [
  { key: '1+0', label: '1+0', hint: 'Bullet', timeControl: { category: 'bullet', baseMs: 60_000, incrementMs: 0 } },
  { key: '3+2', label: '3+2', hint: 'Blitz', timeControl: { category: 'blitz', baseMs: 180_000, incrementMs: 2_000 } },
  { key: '5+0', label: '5+0', hint: 'Blitz', timeControl: { category: 'blitz', baseMs: 300_000, incrementMs: 0 } },
  { key: '10+0', label: '10+0', hint: 'Rapid', timeControl: { category: 'rapid', baseMs: 600_000, incrementMs: 0 } },
  { key: '15+10', label: '15+10', hint: 'Classical', timeControl: { category: 'classical', baseMs: 900_000, incrementMs: 10_000 } },
];

/** The headline stake ladder. Custom accepts anything on the server's list. */
// The same three chips the lobby's quick-match card offers, so an amount a player
// has just seen is an amount they can post as a challenge.
const QUICK_STAKES = [100, 200, 500, 1000];
const DEFAULT_FEE_BPS = 500;
const SIDES = [
  { key: 'random', label: 'Random' },
  { key: 'white', label: 'White' },
  { key: 'black', label: 'Black' },
] as const;

type Visibility = 'open' | 'private';
type Side = (typeof SIDES)[number]['key'];

function remaining(expiresAt: string): number {
  return Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000));
}

function clock(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

export function CreateGameCard({
  defaultStakeCents = 0,
  defaultVisibility = 'open',
  id = 'create-game',
}: {
  defaultStakeCents?: number;
  defaultVisibility?: Visibility;
  id?: string;
}) {
  const { user } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();

  const [visibility, setVisibility] = useState<Visibility>(defaultVisibility);
  const [stakeCents, setStakeCents] = useState(defaultStakeCents);
  const [customOpen, setCustomOpen] = useState(false);
  const [customDollars, setCustomDollars] = useState('');
  const [timeKey, setTimeKey] = useState('3+2');
  const [rated, setRated] = useState(true);
  const [side, setSide] = useState<Side>('random');
  const [termsAccepted, setTermsAccepted] = useState(false);
  /** The host's own answer for Money Berserk. The opponent must also agree. */
  const [berserkOffered, setBerserkOffered] = useState(false);
  const [busy, setBusy] = useState(false);
  const [posted, setPosted] = useState<{ challenge: ChallengeView; inviteUrl: string | null } | null>(null);
  const [copied, setCopied] = useState(false);
  const [showQr, setShowQr] = useState(false);
  const [qr, setQr] = useState<string | null>(null);
  const [left, setLeft] = useState(0);
  const copyTimer = useRef<number | null>(null);

  const choice = TIME_CONTROLS.find((entry) => entry.key === timeKey) ?? TIME_CONTROLS[1];
  const timeControl = choice.timeControl;

  const status = useQuery({
    queryKey: ['platform-status'],
    queryFn: () => api<PlatformStatus>('/status'),
    staleTime: 60_000,
  });
  const wallet = useQuery({
    queryKey: ['wallet'],
    queryFn: () => api<WalletView>('/wallet'),
    enabled: Boolean(user),
    staleTime: 20_000,
  });

  // One quote, one payout preview. Free games never ask the server to price them.
  const quote = useQuery({
    queryKey: ['create-quote', visibility, timeKey, stakeCents],
    queryFn: () => api<CompetitionQuote>('/competitions/quote', {
      method: 'POST',
      body: { context: 'challenge', kind: visibility, timeControl, stakeCents, ratingRange: 300 },
    }),
    enabled: stakeCents > 0,
    staleTime: 30_000,
    retry: false,
  });

  const customCents = Math.round(Number(customDollars) * 100);
  const customValid = !customOpen || (Number.isFinite(customCents) && isStakeAllowed(customCents));

  // Whoever posts waits on the same page. The server is the only source of the
  // match: this polls the posted challenge and opens the board the moment it is
  // accepted, for invite links and lobby posts alike.
  const postedId = posted?.challenge.id;
  const waiting = useQuery({
    queryKey: ['challenge-wait', postedId],
    queryFn: () => api<ChallengeView>(`/challenges/${postedId}`),
    enabled: Boolean(postedId),
    // Stop polling once the server says the challenge will never be taken.
    refetchInterval: (query) => (query.state.data?.status === 'open' || !query.state.data ? 3_000 : false),
  });

  useEffect(() => {
    const latest = waiting.data;
    if (!latest?.gameId || (latest.status !== 'matched' && latest.status !== 'accepted')) return;
    toast.success('Opponent found', 'Opening the game board.');
    void api(`/games/${latest.gameId}/presence`, { method: 'POST', body: {} }).catch(() => undefined);
    navigate(`/game/${latest.gameId}`);
  }, [waiting.data, navigate, toast]);

  useEffect(() => {
    setTermsAccepted(false);
  }, [stakeCents, timeKey, visibility, customOpen]);

  useEffect(() => {
    if (!posted) return;
    setLeft(remaining(posted.challenge.expiresAt));
    const timer = window.setInterval(() => setLeft(remaining(posted.challenge.expiresAt)), 1000);
    return () => window.clearInterval(timer);
  }, [posted]);

  // The QR encoder is only fetched when a player asks for it.
  useEffect(() => {
    if (!showQr || !posted?.inviteUrl || qr) return;
    let cancelled = false;
    void import('qrcode')
      .then((mod) => mod.toDataURL(posted.inviteUrl!, { margin: 0, width: 220, errorCorrectionLevel: 'M' }))
      .then((data) => { if (!cancelled) setQr(data); })
      .catch(() => { if (!cancelled) setShowQr(false); });
    return () => { cancelled = true; };
  }, [showQr, posted, qr]);

  const available = wallet.data?.availableCents;
  const shortOfFunds = stakeCents > 0 && available !== undefined && available < stakeCents;
  const quoteBlocked = stakeCents > 0 && !!quote.data && !quote.data.allowed;
  const needsTerms = stakeCents > 0 && !termsAccepted;
  const feeBps = quote.data?.feeBps ?? DEFAULT_FEE_BPS;

  const shareText = useMemo(() => posted?.inviteUrl
    ? (stakeCents > 0
      ? `Play me for ${formatStakeCents(stakeCents)} on UniChess — ${choice.label} ${choice.hint}, pot ${formatStakeCents(stakeCents * 2)}: ${posted.inviteUrl}`
      : `Play me in ${choice.label} ${choice.hint} on UniChess — free game, no stake: ${posted.inviteUrl}`)
    : '', [posted, stakeCents, choice]);

  const signIn = () => {
    const next = `${location.pathname}${location.search}`;
    navigate(`/auth?next=${encodeURIComponent(next === '/' ? '/play' : next)}`);
  };

  const post = async () => {
    if (!user) { signIn(); return; }
    if (!customValid) {
      toast.error('Unsupported stake', 'Choose one of the listed USD amounts.');
      return;
    }
    if (stakeCents > 0) {
      if (quote.data && !quote.data.allowed) {
        toast.error('Stakes are closed on this server', quote.data.blockers[0] ?? 'The server has not enabled money play.');
        return;
      }
      if (!termsAccepted || !quote.data?.termsHash) {
        toast.error('Accept the terms', 'Accept the match terms before posting a staked challenge.');
        return;
      }
    }
    setBusy(true);
    try {
      const result = await api<{ challenge: ChallengeView; inviteUrl: string | null }>('/challenges', {
        method: 'POST',
        body: {
          kind: visibility,
          timeControl,
          stakeCents,
          ratingRange: 300,
          creatorColor: side,
          rated,
          ...(stakeCents > 0 ? { acceptedTermsHash: quote.data?.termsHash, allowBerserk: berserkOffered } : {}),
        },
      });
      setPosted({ challenge: result.challenge, inviteUrl: result.inviteUrl });
      setQr(null);
      setShowQr(false);
      setCopied(false);
      void queryClient.invalidateQueries({ queryKey: ['challenges'] });
      void queryClient.invalidateQueries({ queryKey: ['dashboard-lobby'] });
      toast.success(
        visibility === 'open' ? 'Challenge posted' : 'Invite ready',
        visibility === 'open'
          ? 'It is in Open Challenges now — anyone eligible can accept it.'
          : stakeCents > 0 ? 'Send it — stakes are only reserved when they accept.' : 'Send the link — the game starts when they accept.',
      );
    } catch (error) {
      toast.error('Could not create the challenge', errorMessage(error));
    } finally { setBusy(false); }
  };

  const copy = async () => {
    if (!posted?.inviteUrl) return;
    try {
      await navigator.clipboard.writeText(posted.inviteUrl);
      setCopied(true);
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error('Copy failed', 'Select the link and copy it manually.');
    }
  };

  const cancel = async () => {
    if (!posted) return;
    try {
      await api(`/challenges/${posted.challenge.id}`, { method: 'DELETE' });
      toast.info(visibility === 'open' ? 'Challenge withdrawn' : 'Link cancelled',
        visibility === 'open' ? 'It no longer appears in the lobby.' : 'The link no longer works.');
    } catch (error) {
      toast.error('Could not cancel', errorMessage(error));
    } finally {
      setPosted(null); setQr(null); setShowQr(false);
      void queryClient.invalidateQueries({ queryKey: ['challenges'] });
    }
  };

  /** Start over with the same settings — the common "post another" path. */
  const again = () => { setPosted(null); setQr(null); setShowQr(false); };

  if (posted) {
    const expired = Date.parse(posted.challenge.expiresAt) <= Date.now();
    const title = visibility === 'open'
      ? (expired ? 'Challenge expired' : 'Challenge posted')
      : (expired ? 'Link expired' : stakeCents > 0 ? 'Stake link ready' : 'Invite ready');
    return (
      <section id={id} className="card create-game" aria-live="polite" data-testid="create-game-posted">
        <div className="card-header">
          <div>
            <h2 className="card-title">{title}</h2>
            <p className="card-subtitle">
              {choice.label} {choice.hint} · {rated ? 'Rated' : 'Casual'} ·{' '}
              {stakeCents > 0 ? `${formatStakeCents(stakeCents)} each` : 'Free'}
              {!expired && <> · expires in <strong>{clock(left)}</strong></>}
            </p>
          </div>
          <span className={`pill ${expired ? 'pill-danger' : 'pill-success'}`}>{expired ? 'Expired' : 'Open'}</span>
        </div>

        {posted.inviteUrl ? (
          <>
            <div className="share-strip">
              <input className="input mono" readOnly value={posted.inviteUrl} aria-label="Invitation link" onFocus={(event) => event.currentTarget.select()} />
              <button className="btn btn-primary" onClick={() => void copy()} disabled={expired}>
                {copied ? <><Icon name="check" size={16} /> Copied ✓</> : 'Copy link'}
              </button>
            </div>
            <div className="row" style={{ flexWrap: 'wrap', gap: '.5rem' }}>
              <a className="btn" href={`https://wa.me/?text=${encodeURIComponent(shareText)}`} target="_blank" rel="noreferrer noopener"
                aria-disabled={expired}>
                <Icon name="share" size={16} /> Share on WhatsApp
              </a>
              <button className="btn" onClick={() => setShowQr((value) => !value)} aria-pressed={showQr}>
                {showQr ? 'Hide QR' : 'Show QR'}
              </button>
              <button className="btn" onClick={again}>Create another</button>
              <button className="btn" onClick={() => void cancel()}>{expired ? 'Clear' : 'Cancel link'}</button>
            </div>
            {showQr && qr && (
              <div className="qr-panel">
                <img src={qr} alt="QR code for this invitation link" width={180} height={180} />
                <p className="tiny muted" style={{ margin: 0 }}>Two phones, one table — scan to open the match contract.</p>
              </div>
            )}
          </>
        ) : (
          <div className="stack" style={{ gap: '.6rem' }}>
            <p className="small soft" style={{ margin: 0 }}>
              Live in <Link to="/play">Open Challenges</Link> — this card opens the board the moment someone accepts.
              Anyone within ±300 rating can take it with one tap;
              {stakeCents > 0 ? ' your funds are only reserved when they do.' : ' free games never touch a wallet.'}
            </p>
            <div className="row" style={{ flexWrap: 'wrap', gap: '.5rem' }}>
              <Link className="btn btn-primary" to="/play">View in lobby</Link>
              <button className="btn" onClick={again}>Post another</button>
              <button className="btn" onClick={() => void cancel()}>{expired ? 'Clear' : 'Withdraw'}</button>
            </div>
          </div>
        )}
      </section>
    );
  }

  const stakingEnabled = !!status.data?.competitionsEnabled || status.data?.mode === 'test';
  const quickStake = QUICK_STAKES.includes(stakeCents) ? stakeCents : 0;
  const actionLabel = visibility === 'open' ? 'Post challenge' : 'Create invite link';

  return (
    <section id={id} className="card create-game" data-testid="create-game">
      <div className="card-header">
        <div>
          <h2 className="card-title">Create a game</h2>
          <p className="card-subtitle">
            {visibility === 'open'
              ? 'Post it to the lobby — anyone eligible can accept.'
              : 'One link for one person. Free or staked, ready to send.'}
          </p>
        </div>
        <div className="segmented" role="group" aria-label="Visibility">
          <button type="button" aria-pressed={visibility === 'open'} onClick={() => setVisibility('open')}>
            <Icon name="user" size={14} /> Public lobby
          </button>
          <button type="button" aria-pressed={visibility === 'private'} onClick={() => setVisibility('private')}>
            <Icon name="link" size={14} /> Invite link
          </button>
        </div>
      </div>

      <div className="field" style={{ marginTop: 0 }}>
        <span className="field-label">Stake each</span>
        <div className="stake-grid stake-grid-5">
          <button type="button" className="stake-option" aria-pressed={stakeCents === 0 && !customOpen}
            onClick={() => { setStakeCents(0); setCustomOpen(false); }}>Free</button>
          {QUICK_STAKES.map((amount) => (
            <button type="button" key={amount} className="stake-option"
              aria-pressed={quickStake === amount && !customOpen}
              disabled={!stakingEnabled && status.data !== undefined}
              onClick={() => { setStakeCents(amount); setCustomOpen(false); }}>
              {formatStakeCents(amount)}
            </button>
          ))}
          <button type="button" className="stake-option" aria-pressed={customOpen}
            disabled={!stakingEnabled && status.data !== undefined}
            onClick={() => {
              setCustomOpen(true);
              const fallback = isStakeAllowed(customCents) ? customCents : 250;
              setStakeCents(fallback);
            }}>
            Custom
          </button>
        </div>
        {customOpen && (
          <div className="row" style={{ marginTop: '.4rem', gap: '.4rem', flexWrap: 'wrap' }}>
            <input className="input" style={{ maxWidth: 150 }} inputMode="decimal" placeholder="Amount in USD"
              aria-label="Custom stake in USD" value={customDollars}
              onChange={(event) => {
                const next = event.target.value.replace(/[^0-9.]/g, '');
                setCustomDollars(next);
                const cents = Math.round(Number(next) * 100);
                if (Number.isFinite(cents) && cents > 0) setStakeCents(cents);
              }} />
            <span className="tiny muted">
              {customDollars === '' ? 'Whole dollars or cents.'
                : !customValid ? `Unsupported amount. Use ${ALLOWED_STAKES_CENTS.map((cents) => formatStakeCents(cents)).slice(0, 6).join(', ')}…`
                  : `Stake ${formatStakeCents(customCents)} per player.`}
            </span>
          </div>
        )}
        {!stakingEnabled && status.data !== undefined && (
          <span className="field-hint">
            Stakes are closed on this server. Free games are always available.
          </span>
        )}
      </div>

      <div className="field">
        <span className="field-label">Time control</span>
        <div className="segmented time-control-row" role="group" aria-label="Time control">
          {TIME_CONTROLS.map((entry) => (
            <button key={entry.key} type="button" aria-pressed={timeKey === entry.key} onClick={() => setTimeKey(entry.key)}>
              {entry.label}
            </button>
          ))}
        </div>
      </div>

      <div className="create-game-rules">
        <div className="field" style={{ margin: 0 }}>
          <span className="field-label">Game type</span>
          <div className="segmented" role="group" aria-label="Rated or casual">
            <button type="button" aria-pressed={rated} onClick={() => setRated(true)}>Rated</button>
            <button type="button" aria-pressed={!rated} onClick={() => setRated(false)}>Casual</button>
          </div>
        </div>
        <div className="field" style={{ margin: 0 }}>
          <span className="field-label">You play</span>
          <div className="segmented" role="group" aria-label="Your colour">
            {SIDES.map((entry) => (
              <button key={entry.key} type="button" aria-pressed={side === entry.key} onClick={() => setSide(entry.key)}>
                {entry.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <p className="tiny muted create-game-note">
        {rated
          ? "Rated: updates both players' ratings after the game."
          : 'Casual: the game is recorded and staked normally, but no rating moves.'}
      </p>

      {/* The only payout preview on the page: absent for free games. */}
      {stakeCents > 0 && (
        <div className="create-game-preview">
          <PotBreakdown
            stakeCents={stakeCents}
            feeBps={feeBps}
            mode={quote.data?.mode ?? status.data?.mode ?? 'free'}
            terms={quote.data?.terms ?? null}
            note={quote.data?.label ?? (quote.isLoading ? 'Checking the server quote…' : null)}
          />
          <p className="tiny muted create-game-fairplay" data-testid="fair-play-notice">
            Staked games are checked for fair play before payouts are sent. Confirmed engine use forfeits winnings.
          </p>
          {quote.error && (
            <p className="tiny muted" style={{ margin: '.35rem 0 0' }}>
              The server quote could not be loaded; posting stays disabled until it can.
            </p>
          )}
          {quoteBlocked && (
            <div className="alert alert-warning" style={{ marginTop: '.5rem' }}>
              <strong>Stakes are closed on this server.</strong>
              <div className="tiny" style={{ marginTop: '.25rem' }}>{quote.data?.blockers.slice(0, 2).join(' ')}</div>
            </div>
          )}
          {shortOfFunds && (
            <div className="alert alert-warning" style={{ marginTop: '.5rem' }}>
              <strong>Your balance covers {formatMoney(available ?? 0)}.</strong>{' '}
              <Link to="/wallet">Deposit to stake {formatStakeCents(stakeCents)}</Link> — nothing is reserved until an opponent accepts.
            </div>
          )}
          {quote.data?.allowed && quote.data.termsHash && (
            <label className="check-row" style={{ marginTop: '.5rem' }}>
              <input type="checkbox" checked={termsAccepted} onChange={(event) => setTermsAccepted(event.target.checked)} />
              <span className="tiny">
                I accept these terms: {quote.data.label} · draws refund both stakes with no fee.
              </span>
            </label>
          )}
          {quote.data?.allowed && quote.data.termsHash && (
            <label className="check-row" style={{ marginTop: '.25rem' }}>
              <input type="checkbox" checked={berserkOffered} onChange={(event) => setBerserkOffered(event.target.checked)} />
              <span className="tiny">
                Offer Money Berserk ({formatMoney(30)} reserve, returned after the game). Your opponent must
                agree before it is possible, and either of you can decline.
              </span>
            </label>
          )}
        </div>
      )}

      <div className="create-game-actions">
        <button className="btn btn-primary" onClick={() => void post()}
          disabled={busy || quoteBlocked || shortOfFunds || needsTerms || !customValid || (stakeCents > 0 && quote.isLoading)}>
          {busy ? <span className="loading" /> : <Icon name={visibility === 'open' ? 'trophy' : 'link'} size={16} />}
          {actionLabel}
        </button>
        <span className="tiny muted">
          {stakeCents > 0
            ? 'Staked: both stakes are escrowed by the server the moment it is accepted.'
            : 'Free: no money staked, no fee.'}
        </span>
      </div>
      {!user && <p className="tiny muted" style={{ margin: 0 }}>Sign in to post a challenge.</p>}
    </section>
  );
}
