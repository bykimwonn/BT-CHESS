import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ALLOWED_STAKES_CENTS, MAX_STAKE_CENTS, MIN_STAKE_CENTS,
  formatCents, formatStakeCents, isStakeAllowed,
  type PlatformStatus, type TimeControl,
} from '@shared/contracts';
import { QUICK_CONTROLS } from '@shared/matchmaking';
import { botFallbackFor } from '@shared/bots';
import { api, errorMessage } from '../lib/api';
import { summarizeMode } from '../lib/platformMode';
import { useMediaQuery } from '../lib/useMediaQuery';
import { useAuth } from '../app/AuthProvider';
import { useToast } from '../app/ToastProvider';
import { Icon } from '../components/Icon';
import { Modal } from '../components/Modal';
import { QuoteDisclosure, type CompetitionQuote } from '../components/Competition';
import { CreateGameCard } from '../components/CreateGameCard';
import { OpenChallenges } from '../components/OpenChallenges';
import { LiveNowStrip } from '../components/LiveNowStrip';
import { IncomingChallenges } from '../features/match/IncomingChallenges';
import { ActiveGamesStrip } from '../components/ActiveGamesStrip';
import { PlayerSearch } from '../features/match/PlayerSearch';
import { useQuickMatch } from '../features/match/useQuickMatch';

/**
 * The lobby, mobile first.
 *
 * A phone opening `/play` wants one thing above the fold: the fastest way into a
 * game. So the order is greeting → unfinished games → **quick match** → three
 * doors → what is live → what is open to accept → and only then the create form,
 * because posting a challenge is the slowest path to a game and it used to sit at
 * the top of the screen.
 *
 * The quick-match card is a 2×2 grid of time controls behind a Free | Money
 * switch: a tap in Free mode *is* the queue entry, and a staked game keeps its
 * review step because money must never be entered by a single tap.
 */

/** Four chips: the amounts people actually pick, in dollars, and no more. */
const STAKE_CHIPS = [100, 200, 500, 1000] as const;

const FREE_HINT = 'Tap any time to play now · Free';
const MONEY_HINT = 'Pick a stake, review, then join';

/** The four one-tap controls come from the shared shape so the server, the tests and this screen agree. */
const TIME_CONTROLS = QUICK_CONTROLS.map((entry) => ({
  key: entry.key,
  label: entry.key,
  category: entry.category,
  timeControl: { category: entry.category, baseMs: entry.baseMs, incrementMs: entry.incrementMs } as TimeControl,
}));

function controlFor(key: string): TimeControl {
  const found = TIME_CONTROLS.find((entry) => entry.key === key) ?? TIME_CONTROLS[1];
  return found.timeControl;
}

function clock(ms: number): string {
  const total = Math.floor(ms / 1_000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * Quick match.
 *
 * Tapping a time control *is* the action in Free mode: the ticket is created by
 * that tap, and the card says "Starting 5+0…" before the request has even come
 * back, because a button that looks asleep for 400 ms gets tapped again.
 *
 * The exceptions are deliberate:
 * - a **staked** game keeps its confirm step, because money must never be entered
 *   by a single tap;
 * - a **signed-out** visitor is offered the two honest choices (sign in, or play a
 *   bot locally) rather than a queue they cannot join.
 *
 * After twelve seconds the bot offer appears *underneath* a queue that keeps
 * running. Tapping it asks the server to cancel, and the server may answer "a
 * human was matched with you" — in which case that game opens and no bot starts.
 */
function QuickMatch({ initialStake = 0 }: { initialStake?: number }) {
  const { user } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const [timeKey, setTimeKey] = useState<string>('3+2');
  const [mode, setMode] = useState<'free' | 'money'>(initialStake > 0 ? 'money' : 'free');
  const [stake, setStake] = useState(initialStake > 0 ? initialStake : 100);
  const [custom, setCustom] = useState('');
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [guestChoice, setGuestChoice] = useState<string | null>(null);
  const [startingKey, setStartingKey] = useState<string | null>(null);
  const [startingBot, setStartingBot] = useState(false);

  const choice = TIME_CONTROLS.find((entry) => entry.key === timeKey) ?? TIME_CONTROLS[1];
  const status = useQuery({ queryKey: ['platform-status'], queryFn: () => api<PlatformStatus>('/status'), staleTime: 60_000 });
  const stakingEnabled = !!status.data?.competitionsEnabled || status.data?.mode === 'test';
  const me = useQuery({
    queryKey: ['me-summary'],
    queryFn: () => api<{ rating?: number | null }>('/me'),
    enabled: Boolean(user),
    staleTime: 60_000,
    retry: false,
  });

  const effectiveStake = mode === 'money' ? stake : 0;
  const quote = useQuery({
    queryKey: ['quick-quote', timeKey, effectiveStake],
    queryFn: () => api<CompetitionQuote>('/competitions/quote', {
      method: 'POST',
      body: { context: 'matchmaking', timeControl: choice.timeControl, stakeCents: effectiveStake, ratingRange: 300 },
    }),
    enabled: effectiveStake > 0,
    staleTime: 30_000,
    retry: false,
  });

  useEffect(() => { setTermsAccepted(false); }, [timeKey, stake, mode]);

  const queue = useQuickMatch({
    onMatched: (gameId) => {
      toast.success('Match found', 'Opening your game.');
      navigate(`/game/${gameId}`);
    },
    onEnded: (reason) => {
      if (reason === 'expired') toast.info('Queue expired', 'Your entry timed out. Tap a time control to try again.');
    },
  });

  const searching = queue.state.status === 'queued';
  const starting = startingKey !== null;
  const offer = botFallbackFor(me.data?.rating ?? 1200);
  const customCents = customCentsFrom(custom);
  const customInvalid = custom.trim().length > 0 && !customCents;

  /** Join (or switch to) the queue, showing the tap's own feedback immediately. */
  const startQueue = async (key: string, stakeCents: number, termsHash?: string) => {
    setStartingKey(key);
    setTimeKey(key);
    try {
      await queue.join({ timeControl: controlFor(key), stakeCents, acceptedTermsHash: termsHash });
    } finally {
      setStartingKey(null);
    }
  };

  /** A tap on a time control. */
  const tapControl = async (key: string) => {
    // A guest tap must move the selected control too: otherwise the bot link
    // below is built from a different control than the one they tapped.
    if (!user) { setGuestChoice(key); setTimeKey(key); return; }
    if (mode === 'money') { setTimeKey(key); return; }
    if (starting) return;
    if (searching && key === timeKey) return;
    if (searching) {
      const left = await queue.leave();
      if (left?.status === 'matched') return; // a human got there first
    }
    setGuestChoice(null);
    await startQueue(key, 0);
  };

  const confirmStake = async () => {
    if (!user) { navigate('/auth?next=/play'); return; }
    if (!quote.data) return;
    if (!quote.data.allowed) {
      toast.error('Stakes are closed on this server', quote.data.blockers[0] ?? 'Money play has not been approved yet.');
      return;
    }
    if (!termsAccepted) {
      toast.error('Accept the competition terms', 'Confirm the exact terms before entering the queue.');
      return;
    }
    await startQueue(timeKey, stake, quote.data.termsHash ?? undefined);
  };

  const switchMode = (next: 'free' | 'money') => {
    if (next === 'money' && !stakingEnabled) {
      toast.info('Money play is closed on this server', 'Free games are always available.');
      return;
    }
    setMode(next);
    if (next === 'free') { setStake(100); setCustom(''); }
  };

  /** A chip, or a typed amount: both end at a stake the server accepts. */
  const pickStake = (cents: number) => {
    setStake(cents);
    setCustom('');
  };

  const typeCustom = (raw: string) => {
    setCustom(raw);
    const cents = customCentsFrom(raw);
    if (cents) setStake(cents);
  };

  /**
   * "Play a bot instead", after the queue has had its twelve seconds.
   *
   * The cancel is the gate, not a formality: if it answers `matched`, a human was
   * paired in the moment before the tap and their game is opened instead.
   */
  const playBot = async () => {
    setStartingBot(true);
    try {
      const left = await queue.leave();
      if (left?.status === 'matched') return;
      const created = await api<{ gameId: string }>('/bots/games', {
        method: 'POST',
        body: {
          botId: offer.bot.id,
          colour: Math.random() < 0.5 ? 'white' : 'black',
          source: 'quick_fallback',
          timeControl: controlFor(timeKey),
        },
      });
      toast.info(`Playing ${offer.bot.name}`, 'Unrated: nothing here moves a rating, a ladder crown or a balance.');
      navigate(`/bots/${offer.bot.id}?game=${created.gameId}&source=quick_fallback`);
    } catch (error) {
      toast.error('Could not start the bot game', errorMessage(error));
    } finally {
      setStartingBot(false);
    }
  };

  const guestControl = guestChoice ? TIME_CONTROLS.find((entry) => entry.key === guestChoice) ?? choice : choice;
  const guestOffer = botFallbackFor(1200);
  const busyTile = startingKey ?? (searching ? timeKey : null);
  const canConfirm = mode === 'money' && !!quote.data && quote.data.allowed && termsAccepted && !queue.busy;

  /** Is the stake a typed amount rather than one of the four chips? */
  const customValid = customCents !== null && custom.trim().length > 0;

  return (
    <section className="card quick-match dash-quick" id="quick-match" data-testid="quick-match">
      <div className="qm-head">
        <div className="qm-title">
          <h2 className="card-title">Quick match</h2>
          <p className="qm-hint tiny" data-testid="quick-match-hint">
            {mode === 'free' ? FREE_HINT : MONEY_HINT}
          </p>
        </div>
        <div className="qm-mode" role="group" aria-label="Play for free or for money">
          <button type="button" aria-pressed={mode === 'free'} onClick={() => switchMode('free')}>Free</button>
          <button type="button" aria-pressed={mode === 'money'} onClick={() => switchMode('money')}>
            Money
            {!stakingEnabled && <span className="sr-only"> (closed on this server)</span>}
          </button>
        </div>
      </div>

      {mode === 'money' && (
        <div className="qm-stakes" role="group" aria-label="Stake">
          {STAKE_CHIPS.map((amount) => (
            <button type="button" key={amount} className="stake-option"
              aria-pressed={!customValid && stake === amount}
              disabled={!stakingEnabled}
              onClick={() => pickStake(amount)}>
              {formatStakeCents(amount)}
            </button>
          ))}
          <label className="qm-custom">
            <span className="sr-only">Custom stake in dollars</span>
            <span className="qm-custom-prefix" aria-hidden="true">$</span>
            <input className="input" inputMode="decimal" value={custom} placeholder="Custom"
              aria-label="Custom stake in dollars"
              aria-invalid={customInvalid ? true : undefined}
              onChange={(event) => typeCustom(event.target.value)} />
          </label>
        </div>
      )}

      {mode === 'money' && customInvalid && (
        <p className="tiny qm-error-text" role="alert" data-testid="quick-match-stake-error">
          {customCentsFrom(custom) === null && custom.replace(/[^0-9.]/g, '') !== ''
            ? `Use an amount from ${formatStakeCents(MIN_STAKE_CENTS)} to ${formatStakeCents(MAX_STAKE_CENTS)} that the server lists, e.g. $1, $2, $5 or $10.`
            : 'Enter an amount in dollars.'}
        </p>
      )}

      {/* The three numbers a staked player needs before deciding, then the full
          disclosure one tap away and the terms hash they are accepting. The whole
          quote used to be expanded on this screen — 700px of it — which pushed the
          time controls off the phone entirely. */}
      {mode === 'money' && quote.data && (
        <div className="qm-terms" data-testid="quick-match-terms">
          <div className="qm-terms-head">
            <span>Stake <strong>{formatStakeCents(quote.data.terms?.stakeCents ?? stake)}</strong></span>
            <span>Pot <strong>{formatStakeCents(quote.data.terms?.potCents ?? stake * 2)}</strong></span>
            <span>Win <strong className="accent">{formatStakeCents(quote.data.terms?.payoutCents ?? stake * 2)}</strong></span>
            <span className="pill">{quote.data.feeBps / 100}% fee</span>
          </div>
          <details className="qm-terms-more">
            <summary>Review the exact terms</summary>
            <QuoteDisclosure quote={quote.data} />
          </details>
          {quote.data.blockers.length > 0 && !quote.data.allowed && (
            <p className="tiny qm-error-text" role="alert" data-testid="quick-match-blocked">
              {quote.data.blockers[0]}
            </p>
          )}
          <label className="check-row qm-accept">
            <input type="checkbox" checked={termsAccepted} onChange={(event) => setTermsAccepted(event.target.checked)} />
            <span>
              I accept the competition terms
              {quote.data.termsHash && <code className="qm-hash"> · {(quote.data.termsHash ?? '').slice(0, 8)}</code>}
            </span>
          </label>
        </div>
      )}
      {mode === 'money' && (
        <p className="tiny muted qm-money-note">
          Real money · 18+ verified players only · authorised where we operate. Nothing is reserved until both players are matched.
        </p>
      )}
      {mode === 'money' && quote.isLoading && <span className="loading" />}

      <div className="qm-grid" role="group" aria-label="Quick match time control">
        {TIME_CONTROLS.map((entry) => {
          const isActive = timeKey === entry.key;
          const isBusyTile = busyTile === entry.key;
          return (
            <button key={entry.key} type="button" className="qm-tile" data-active={isActive ? 'true' : undefined}
              aria-pressed={isActive}
              aria-busy={isBusyTile || undefined}
              disabled={starting && !isBusyTile}
              onClick={() => void tapControl(entry.key)}>
              <span className="qm-tile-time">{entry.key}</span>
              <span className="qm-tile-cat">{entry.category}</span>
              {isBusyTile && <span className="loading qm-tile-spinner" aria-hidden="true" />}
            </button>
          );
        })}
      </div>

      {(starting || searching) && (
        <div className="qm-searching" role="status" aria-live="polite" data-testid="quick-match-searching">
          {searching
            ? <span className="qm-elapsed tabular" aria-label={`Waiting ${clock(queue.elapsedMs)}`}>{clock(queue.elapsedMs)}</span>
            : <span className="loading" aria-hidden="true" />}
          <div className="qm-searching-copy">
            <strong>
              {searching ? `Looking for an opponent (${choice.label})` : `Starting ${choice.label}…`}
            </strong>
            <span className="tiny muted">
              {searching ? 'You are in the queue for real players.' : 'Joining the queue…'}
            </span>
          </div>
          {searching && <button type="button" className="btn btn-sm" onClick={() => void queue.leave()}>Cancel</button>}
        </div>
      )}

      {searching && queue.state.status === 'queued' && queue.botOfferAvailable && (
        <div className="bot-offer qm-bot-offer" data-testid="quick-match-bot-offer">
          <p style={{ margin: 0 }}>
            No player available right now. Play a <strong>[BOT]</strong> at {choice.label}?
          </p>
          <p className="tiny muted" style={{ margin: '.25rem 0 .5rem' }}>{offer.note} The queue keeps running until you tap.</p>
          <button type="button" className="btn btn-sm btn-accent" disabled={startingBot} onClick={() => void playBot()}>
            {startingBot ? <span className="loading" /> : `Play ${offer.bot.avatar} ${offer.bot.name}`}
          </button>
        </div>
      )}

      {queue.state.status === 'matched' && (
        <div className="alert alert-success" role="status">Match found. Opening your game…</div>
      )}

      {mode === 'money' && (
        <button type="button" className="btn btn-primary btn-block qm-confirm"
          onClick={() => void confirmStake()}
          disabled={!canConfirm}>
          {queue.busy && starting ? <span className="loading" /> : <Icon name="play" size={16} />}
          Find a game · {formatStakeCents(stake)}
        </button>
      )}

      {queue.error && (
        <div className="qm-error" role="alert">
          <span>{queue.error}</span>
          <button type="button" className="btn btn-sm" onClick={() => void tapControl(timeKey)}>Try again</button>
        </div>
      )}

      {!user && guestChoice && (
        <div className="alert alert-warning" data-testid="quick-match-guest">
          <strong>Sign in to play a real opponent.</strong>
          <div className="tiny muted">Guest games are never rated, ranked or recorded.</div>
          <div className="row" style={{ gap: '.4rem', marginTop: '.5rem', flexWrap: 'wrap' }}>
            <Link className="btn btn-sm btn-primary" to="/auth?next=/play">Sign in to play humans</Link>
            <Link className="btn btn-sm" to={`/bots/${guestOffer.bot.id}?local=1&control=${encodeURIComponent(guestControl.key)}`}>
              Play a bot at {guestControl.key}
            </Link>
          </div>
        </div>
      )}
      {!user && !guestChoice && <p className="tiny muted" style={{ margin: 0 }}>Tap a time control to see your options.</p>}
    </section>
  );
}

/**
 * `"5"` → 500, `"5.50"` → 550, `""` / garbage → null.
 *
 * Typed dollars are only ever a hint: the value still has to belong to the
 * server's allowed list before it can be sent, which is what `customValid` checks.
 */
function customCentsFrom(raw: string): number | null {
  const cleaned = raw.replace(/[^0-9.]/g, '');
  if (!cleaned) return null;
  const dollars = Number(cleaned);
  if (!Number.isFinite(dollars) || dollars <= 0) return null;
  const cents = Math.round(dollars * 100);
  return isStakeAllowed(cents) ? cents : null;
}

function greeting(): string {
  const hour = new Date().getHours();
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

export function PlayPage() {
  const [searchParams] = useSearchParams();
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const isMobile = useMediaQuery('(max-width: 767px)');
  const [createOpen, setCreateOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const createRef = useRef<HTMLElement | null>(null);

  const status = useQuery({ queryKey: ['platform-status'], queryFn: () => api<PlatformStatus>('/status'), staleTime: 60_000 });
  const mode = summarizeMode(status.data);

  // Rating and balance are one query each and share the cache with the pages
  // that own them, so the pills never show a second, different number.
  const me = useQuery({
    queryKey: ['me-summary'],
    queryFn: () => api<{ rating?: number | null }>('/me'),
    enabled: Boolean(user),
    staleTime: 60_000,
    retry: false,
  });
  const wallet = useQuery({
    queryKey: ['wallet'],
    queryFn: () => api<{ availableCents: number; currency: string }>('/wallet'),
    enabled: Boolean(user),
    staleTime: 30_000,
    retry: false,
  });

  const requested = searchParams.get('mode');
  const defaultStake = useMemo(() => {
    if (requested !== 'stakes') return 0;
    return ALLOWED_STAKES_CENTS.includes(100) ? 100 : 0;
  }, [requested]);

  useEffect(() => {
    void queryClient.invalidateQueries({ queryKey: ['challenges'] });
  }, [queryClient]);

  // The drawer starts closed on a phone and is always expanded on a laptop.
  useEffect(() => { if (!isMobile) setCreateOpen(true); }, [isMobile]);

  const openCreate = () => {
    setCreateOpen(true);
    window.setTimeout(() => createRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 40);
  };

  const rating = me.data?.rating ?? null;
  const balance = wallet.data ? formatCents(wallet.data.availableCents) : null;

  return (
    <div className="container play-page">
      <div className="play-layout dash-layout">
        {/* 1. Greeting, rating and wallet: one compact line of context, no hero. */}
        <header className="dash-hero">
          <div className="dash-hello">
            <span className="eyebrow">Live lobby</span>
            <h1 className="dash-greeting">
              {user ? `${greeting()}, ${user.displayName || user.username}` : 'Play chess'}
            </h1>
          </div>
          <div className="dash-pills">
            {user && rating !== null && (
              <span className="pill" data-testid="dash-rating"><span className="tiny muted">Rating</span> <strong className="tabular">{rating}</strong></span>
            )}
            {user && balance && (
              <span className="pill gold" data-testid="dash-wallet"><span className="tiny muted">Wallet</span> <strong className="tabular">{balance}</strong></span>
            )}
            {!user && <Link className="btn btn-sm btn-primary" to="/auth?next=/play">Sign in to play</Link>}
          </div>
        </header>

        {/* 2. Unfinished boards, only when there are any: the strip renders nothing otherwise. */}
        <div className="dash-active">
          <ActiveGamesStrip />
        </div>

        {/* 3. The One Thing: a time control, one tap, a queue entry. */}
        <QuickMatch initialStake={defaultStake} />

        {/* 4. Three other doors, one row, three words each. */}
        <nav className="dash-actions" aria-label="More ways to play">
          <Link className="dash-action" to="/bots">
            <Icon name="robot" size={18} />
            <span>Play a Bot</span>
          </Link>
          <button type="button" className="dash-action" onClick={() => setSearchOpen(true)}>
            <Icon name="user" size={18} />
            <span>Search</span>
          </button>
          <Link className="dash-action" to="/competitions">
            <Icon name="trophy" size={18} />
            <span>Tournaments</span>
          </Link>
        </nav>

        {/* 5. What is on right now: one horizontal card whose board really plays. */}
        <LiveNowStrip bare heading="Watch live" testId="play-live" className="dash-live" />

        {/* Invitations sit above the open feed: an unanswered invite expires in five
            minutes, and a player who came back to the lobby should see it first. */}
        <div id="invitations" className="dash-invites">
          <IncomingChallenges />
        </div>

        <div className="dash-open">
          <OpenChallenges showFilters heading="Open challenges" />
        </div>

        <section className="dash-create create" ref={createRef} id="create-game">
          {isMobile && (
            <button
              className="btn btn-primary btn-block create-toggle"
              aria-expanded={createOpen}
              onClick={() => (createOpen ? setCreateOpen(false) : openCreate())}
            >
              {createOpen ? 'Close' : '+ Create Game'}
            </button>
          )}
          <div className={createOpen ? '' : 'is-collapsed'}>
            <CreateGameCard
              defaultStakeCents={defaultStake}
              defaultVisibility={requested === 'invite' ? 'private' : 'open'}
            />
          </div>
        </section>

        <aside className="dash-how how">
          <section className="card">
            <div className="card-header">
              <h2 className="card-title">How a game starts</h2>
              <span className={`pill ${mode.tone}`} title={mode.message}>{mode.label}</span>
            </div>
            <ol className="small soft play-steps">
              <li>You pick a time control — the queue entry is the tap itself.</li>
              <li>A staked game locks its terms hash first; both stakes are reserved only when an opponent is matched.</li>
              <li>The server decides the result, and settlement happens exactly once.</li>
            </ol>
            <p className="tiny muted" data-testid="play-mode" style={{ margin: 0 }}>{mode.message}</p>
          </section>
        </aside>
      </div>

      <Modal open={searchOpen} onClose={() => setSearchOpen(false)} title="Challenge a player" footer={
        <button className="btn" onClick={() => setSearchOpen(false)}>Close</button>
      }>
        <p className="card-subtitle" style={{ marginTop: 0 }}>Find someone by name and invite them to a game.</p>
        <PlayerSearch />
      </Modal>
    </div>
  );
}
