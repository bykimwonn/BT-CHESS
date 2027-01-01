import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ALLOWED_STAKES_CENTS, formatCents, formatStakeCents,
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
import { QuoteDisclosure, type CompetitionQuote } from '../components/Competition';
import { CreateGameCard } from '../components/CreateGameCard';
import { OpenChallenges } from '../components/OpenChallenges';
import { LiveNowStrip } from '../components/LiveNowStrip';
import { IncomingChallenges } from '../features/match/IncomingChallenges';
import { ActiveGamesStrip } from '../components/ActiveGamesStrip';
import { PlayerSearch } from '../features/match/PlayerSearch';
import { useQuickMatch } from '../features/match/useQuickMatch';

/**
 * The lobby.
 *
 * Order on a phone is deliberate: greeting, three buttons, what is live, what is
 * open to accept, and only then the create form — because posting a challenge is
 * the slowest path to a game and it used to sit at the top of the screen. On a
 * laptop the create card keeps its old place, expanded, next to the feed.
 */

/** Three stakes plus Free: enough to choose, not a wall of buttons. */
const QUICK_STAKES = [100, 500, 1000] as const;

/** The four one-tap controls come from the shared shape so the server, the tests and this screen agree. */
const TIME_CONTROLS = QUICK_CONTROLS.map((entry) => ({
  key: entry.key,
  label: entry.key,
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
 * One-tap quick match.
 *
 * Tapping a control *is* the action: the ticket is created by that tap, there is
 * no "find a game" button in between, because the extra tap is the difference
 * between finding an opponent and losing them. The exceptions are deliberate:
 *
 * - a **staked** game keeps its confirm step, because money must never be entered
 *   by a single tap;
 * - a **signed-out** visitor is offered the two honest choices (sign in, or play a
 *   bot locally) rather than a queue they cannot join.
 *
 * After twelve seconds the bot offer appears *underneath* a queue that keeps
 * running. Tapping it asks the server to cancel, and the server may answer "a
 * human was matched with you" — in which case that game opens and no bot starts.
 */
function QuickMatch() {
  const { user } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const [timeKey, setTimeKey] = useState<string>('3+2');
  const [stake, setStake] = useState(0);
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [guestChoice, setGuestChoice] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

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

  const quote = useQuery({
    queryKey: ['quick-quote', timeKey, stake],
    queryFn: () => api<CompetitionQuote>('/competitions/quote', {
      method: 'POST',
      body: { context: 'matchmaking', timeControl: choice.timeControl, stakeCents: stake, ratingRange: 300 },
    }),
    enabled: stake > 0,
    staleTime: 30_000,
    retry: false,
  });

  useEffect(() => { setTermsAccepted(false); }, [timeKey, stake]);

  const queue = useQuickMatch({
    onMatched: (gameId) => {
      toast.success('Match found', 'Opening your game.');
      navigate(`/game/${gameId}`);
    },
    onEnded: (reason) => {
      if (reason === 'expired') toast.info('Queue expired', 'Your entry timed out. Tap a control to try again.');
    },
  });

  const searching = queue.state.status === 'queued';
  const offer = botFallbackFor(me.data?.rating ?? 1200);

  const joinNow = async (key: string, stakeCents: number) => {
    await queue.join({ timeControl: controlFor(key), stakeCents, acceptedTermsHash: quote.data?.termsHash ?? undefined });
  };

  /** A tap on a control: join, or switch queues, never both at once. */
  const tap = async (key: string) => {
    // A guest tap must move the selected control too: otherwise the big button
    // keeps saying "Play 3+2 now" (the default) beside a bot link that was
    // built from the tapped chip — two different controls on one card.
    if (!user) { setGuestChoice(key); setTimeKey(key); return; }
    if (stake > 0) {
      // Staked play keeps its review step; the tap only chooses the control.
      setTimeKey(key);
      return;
    }
    if (searching && key === timeKey) return;
    if (searching) {
      const left = await queue.leave();
      if (left?.status === 'matched') return; // a human got there first
    }
    setTimeKey(key);
    await joinNow(key, 0);
  };

  const confirmStake = async () => {
    if (!user) { navigate('/auth?next=/play'); return; }
    if (stake > 0 && quote.data && !quote.data.allowed) {
      toast.error('Stakes are closed on this server', quote.data.blockers[0] ?? 'Money play has not been approved yet.');
      return;
    }
    if (stake > 0 && !termsAccepted) {
      toast.error('Accept the competition terms', 'Confirm the exact terms before entering the queue.');
      return;
    }
    await joinNow(timeKey, stake);
  };

  /**
   * "Play a bot instead", after the queue has had its twelve seconds.
   *
   * The cancel is the gate, not a formality: if it answers `matched`, a human was
   * paired in the moment before the tap and their game is opened instead.
   */
  const playBot = async () => {
    setStarting(true);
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
      setStarting(false);
    }
  };

  const guestControl = guestChoice ? TIME_CONTROLS.find((entry) => entry.key === guestChoice) ?? choice : choice;
  const guestOffer = botFallbackFor(1200);

  return (
    <section className="card quick-match" id="quick-match" data-testid="quick-match">
      <div className="card-header">
        <div>
          <h2 className="card-title">Quick match</h2>
          <p className="card-subtitle">
            {stake > 0 ? 'Staked pairing: review the terms, then confirm.' : 'Tap a time control. The queue starts immediately.'}
          </p>
        </div>
      </div>
      <div className="stack">
        <div className="segmented segmented-lg" role="group" aria-label="Quick match time control">
          {TIME_CONTROLS.map((entry) => (
            <button
              key={entry.key}
              type="button"
              aria-pressed={timeKey === entry.key}
              aria-busy={queue.busy && timeKey === entry.key}
              onClick={() => void tap(entry.key)}
              disabled={queue.busy && queue.state.status !== 'queued'}
            >
              {entry.label}
            </button>
          ))}
        </div>
        <div className="stake-grid stake-grid-4">
          <button type="button" className="stake-option" aria-pressed={stake === 0} onClick={() => setStake(0)}>Free</button>
          {QUICK_STAKES.map((amount) => (
            <button type="button" key={amount} className="stake-option" aria-pressed={stake === amount}
              disabled={!stakingEnabled}
              onClick={() => setStake(amount)}>
              {formatStakeCents(amount)}
            </button>
          ))}
        </div>
        {stake > 0 && quote.data && <QuoteDisclosure quote={quote.data} showAccept accepted={termsAccepted} onAccept={setTermsAccepted} />}
        {stake > 0 && <p className="tiny muted" style={{ margin: 0 }}>Real money · 18+ verified players only · authorised where we operate.</p>}
        {stake > 0 && quote.isLoading && <span className="loading" />}

        {searching ? (
          <div className="searching-panel" role="status" aria-live="polite" data-testid="quick-match-searching">
            <div className="searching-head">
              <span className="loading" aria-hidden="true" />
              <strong>Looking for an opponent ({choice.label})</strong>
              <span className="tabular muted" aria-label={`Waiting ${clock(queue.elapsedMs)}`}>{clock(queue.elapsedMs)}</span>
            </div>
            <p className="tiny muted" style={{ margin: '.35rem 0 .6rem' }}>
              You are in the queue for real players. Leaving the page removes you from it.
            </p>
            <button className="btn btn-sm" onClick={() => void queue.leave()}>Cancel</button>
          </div>
        ) : queue.state.status === 'matched' ? (
          <div className="alert alert-success" role="status">Match found. Opening your game…</div>
        ) : (
          <button
            className="btn btn-primary btn-block"
            onClick={() => void (stake > 0 ? confirmStake() : tap(timeKey))}
            disabled={queue.busy || (stake > 0 && (quote.isLoading || !termsAccepted || (!!quote.data && !quote.data.allowed)))}
          >
            {queue.busy ? <span className="loading" /> : <Icon name="play" size={16} />}
            {stake > 0 ? `Find a game · ${formatStakeCents(stake)}` : `Play ${choice.label} now`}
          </button>
        )}

        {searching && queue.botOfferAvailable && (
          <div className="bot-offer" data-testid="quick-match-bot-offer">
            <p style={{ margin: 0 }}>
              No player available right now. Play a <strong>[BOT]</strong> at {choice.label}?
            </p>
            <p className="tiny muted" style={{ margin: '.25rem 0 .5rem' }}>{offer.note} The queue keeps running until you tap.</p>
            <button className="btn btn-sm btn-accent" disabled={starting} onClick={() => void playBot()}>
              {starting ? <span className="loading" /> : `Play ${offer.bot.avatar} ${offer.bot.name}`}
            </button>
          </div>
        )}

        {queue.error && <p className="tiny" role="alert" style={{ margin: 0 }}>{queue.error}</p>}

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
        {!user && !guestChoice && <p className="tiny muted" style={{ margin: 0 }}>Tap a control to see your options.</p>}
      </div>
    </section>
  );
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
      <div className="play-layout">
        <header className="lobby-hero">
          <div className="lobby-hello">
            <span className="eyebrow">Live lobby</span>
            <h1 className="lobby-greeting">
              {user ? `${greeting()}, ${user.displayName || user.username}` : 'Play chess'}
            </h1>
            <p className="tiny muted lobby-sub">
              {user ? 'Free games, rated games, or a bot on the ladder.' : 'Every opponent is a real signed-in account.'}
            </p>
          </div>
          <div className="lobby-pills">
            {user && rating !== null && <span className="pill"><span className="tiny muted">Rating</span> <strong className="tabular">{rating}</strong></span>}
            {user && balance && <span className="pill gold"><span className="tiny muted">Wallet</span> <strong className="tabular">{balance}</strong></span>}
            {!user && <Link className="btn btn-sm btn-primary" to="/auth?next=/play">Sign in to play</Link>}
          </div>
        </header>

        <nav className="quick-actions" aria-label="Quick actions">
          <a className="quick-action" href="#quick-match">
            <Icon name="play" size={18} />
            <span>Quick Play</span>
          </a>
          <Link className="quick-action" to="/bots">
            <Icon name="robot" size={18} />
            <span>Play a Bot</span>
          </Link>
          <Link className="quick-action" to="/competitions">
            <Icon name="trophy" size={18} />
            <span>Tournaments</span>
          </Link>
        </nav>

        {/* One board on a phone, the whole hall on a laptop: the shared strip
            shows exactly that, and keeps the lobby and the dashboard identical. */}
        <LiveNowStrip bare heading="Watch live" testId="play-live" />

        {/* Unfinished boards first: a game left on another tab is the one thing a
          player must be able to find, and it used to be invisible. */}
      <ActiveGamesStrip />

      {/* Invitations sit above the queue: an unanswered invite expires in five
            minutes, and a player who came back to the lobby should see it first. */}
        <div id="invitations" className="lobby-invitations">
          <IncomingChallenges />
        </div>

        <div className="quick-play">
          <QuickMatch />
        </div>

        <div className="lobby-search card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Challenge a player</h2>
              <p className="card-subtitle">Find someone by name and invite them to a game.</p>
            </div>
          </div>
          <PlayerSearch />
        </div>

        <div className="challenges">
          <OpenChallenges showFilters heading="Open challenges" />
        </div>

        <section className="create" ref={createRef} id="create-game">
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

        <aside className="how">
          <section className="card">
            <div className="card-header">
              <h2 className="card-title">How a game starts</h2>
              <span className={`pill ${mode.tone}`} title={mode.message}>{mode.label}</span>
            </div>
            <ol className="small soft play-steps">
              <li>You post the terms — time control, rated or casual, and any stake.</li>
              <li>The server locks the terms hash; a staked challenge reserves both stakes only when it is accepted.</li>
              <li>The result is decided by the server, and settlement is exactly once.</li>
            </ol>
            <p className="tiny muted" data-testid="play-mode" style={{ margin: 0 }}>{mode.message}</p>
          </section>
        </aside>
      </div>
    </div>
  );
}
