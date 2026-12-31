import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ALLOWED_STAKES_CENTS, formatCents, formatStakeCents,
  type PlatformStatus, type TimeControl,
} from '@shared/contracts';
import { api, errorMessage } from '../lib/api';
import { summarizeMode } from '../lib/platformMode';
import { useMediaQuery } from '../lib/useMediaQuery';
import { useAuth } from '../app/AuthProvider';
import { useToast } from '../app/ToastProvider';
import { Icon } from '../components/Icon';
import { QuoteDisclosure, type CompetitionQuote } from '../components/Competition';
import { CreateGameCard } from '../components/CreateGameCard';
import { OpenChallenges } from '../components/OpenChallenges';
import { ExhibitionBoard } from '../components/ExhibitionBoard';
import { useExhibitions } from '../features/bots/useExhibitions';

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

const TIME_CONTROLS: Array<{ key: string; label: string; timeControl: TimeControl }> = [
  { key: '1+0', label: '1+0', timeControl: { category: 'bullet', baseMs: 60_000, incrementMs: 0 } },
  { key: '3+2', label: '3+2', timeControl: { category: 'blitz', baseMs: 180_000, incrementMs: 2_000 } },
  { key: '5+0', label: '5+0', timeControl: { category: 'blitz', baseMs: 300_000, incrementMs: 0 } },
  { key: '10+0', label: '10+0', timeControl: { category: 'rapid', baseMs: 600_000, incrementMs: 0 } },
];

function QuickMatch() {
  const { user } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const [timeKey, setTimeKey] = useState('3+2');
  const [stake, setStake] = useState(0);
  const [busy, setBusy] = useState(false);
  const [queued, setQueued] = useState<{ ticketId: string; label: string } | null>(null);
  const [termsAccepted, setTermsAccepted] = useState(false);

  const choice = TIME_CONTROLS.find((entry) => entry.key === timeKey) ?? TIME_CONTROLS[1];
  const status = useQuery({ queryKey: ['platform-status'], queryFn: () => api<PlatformStatus>('/status'), staleTime: 60_000 });
  const stakingEnabled = !!status.data?.competitionsEnabled || status.data?.mode === 'test';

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

  const queueStatus = useQuery({
    queryKey: ['matchmaking-status', queued?.ticketId],
    queryFn: () => api<{ status: string; gameId?: string }>('/matchmaking'),
    enabled: !!queued,
    refetchInterval: queued ? 2_000 : false,
  });

  useEffect(() => {
    const result = queueStatus.data;
    if (!queued || !result) return;
    if (result.status === 'matched' && result.gameId) {
      setQueued(null);
      toast.success('Match found', 'Opening your game.');
      navigate(`/game/${result.gameId}`);
    } else if (result.status !== 'queued') {
      setQueued(null);
      toast.info('Matchmaking ended', 'Your queue entry is no longer active.');
    }
  }, [queueStatus.data, queued, toast, navigate]);

  const join = async () => {
    if (!user) { navigate('/auth?next=/play'); return; }
    if (stake > 0 && quote.data && !quote.data.allowed) {
      toast.error('Stakes are closed on this server', quote.data.blockers[0] ?? 'Money play has not been approved yet.');
      return;
    }
    if (stake > 0 && !termsAccepted) {
      toast.error('Accept the competition terms', 'Confirm the exact terms before entering the queue.');
      return;
    }
    setBusy(true);
    try {
      const result = await api<{ status: 'queued' | 'matched'; gameId?: string; ticketId: string }>('/matchmaking', {
        method: 'POST',
        body: { timeControl: choice.timeControl, stakeCents: stake, ratingRange: 300, acceptedTermsHash: quote.data?.termsHash ?? undefined },
      });
      if (result.status === 'matched' && result.gameId) {
        toast.success('Match found', 'Opening your game.');
        navigate(`/game/${result.gameId}`);
      } else {
        setQueued({ ticketId: result.ticketId, label: choice.label });
      }
    } catch (error) { toast.error('Could not join the queue', errorMessage(error)); }
    finally { setBusy(false); }
  };

  return (
    <section className="card quick-match" id="quick-match" data-testid="quick-match">
      <div className="card-header">
        <div>
          <h2 className="card-title">Quick match</h2>
          <p className="card-subtitle">Rating-aware pairing with another real account.</p>
        </div>
      </div>
      <div className="stack">
        <div className="segmented" role="group" aria-label="Quick match time control">
          {TIME_CONTROLS.map((entry) => (
            <button key={entry.key} type="button" aria-pressed={timeKey === entry.key} onClick={() => setTimeKey(entry.key)}>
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
        {queued ? (
          <div className="alert alert-warning">
            <strong>Waiting for an opponent ({queued.label}).</strong>
            <div className="small">No opponent exists yet — you move to the board automatically when another real account matches.</div>
            <button className="btn btn-sm" style={{ marginTop: '.5rem' }}
              onClick={() => void api('/matchmaking', { method: 'DELETE' }).then(() => setQueued(null)).catch(() => undefined)}>
              Cancel queue
            </button>
          </div>
        ) : (
          <button className="btn btn-primary btn-block" onClick={() => void join()}
            disabled={busy || (stake > 0 && (quote.isLoading || !termsAccepted || (!!quote.data && !quote.data.allowed)))}>
            {busy ? <span className="loading" /> : <Icon name="play" size={16} />} Find a game
          </button>
        )}
        {!user && <p className="tiny muted" style={{ margin: 0 }}>Sign in to join matchmaking.</p>}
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

  // The lobby only needs to know the boards are running: five seconds is plenty
  // there, two seconds is right on the exhibition page itself.
  const exhibitions = useExhibitions(true, 5_000);
  // One board on a phone, the whole hall on a laptop.
  const liveBoards = isMobile ? exhibitions.boards.slice(0, 1) : exhibitions.boards;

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

        <section className="watch-live" aria-label="Watch live">
          <div className="section-head">
            <h2>Watch live</h2>
            <span className="live-pill"><span className="live-dot" /> LIVE</span>
            <Link className="tiny" to="/exhibitions">All boards</Link>
          </div>
          {liveBoards.length ? (
            <div className={`watch-grid ${liveBoards.length > 1 ? 'many' : ''}`}>
              {liveBoards.map((board) => <ExhibitionBoard key={board.timeControl} board={board} compact />)}
            </div>
          ) : (
            <div className="card watch-empty">
              <strong>No live games right now.</strong>
              <p className="tiny muted" style={{ margin: '.2rem 0 .5rem' }}>
                The exhibition boards start themselves every few seconds — try again in a moment.
              </p>
              <button className="btn btn-sm" onClick={exhibitions.refresh}>Refresh</button>
            </div>
          )}
        </section>

        <div className="quick-play">
          <QuickMatch />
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
