import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ALLOWED_STAKES_CENTS, formatStakeCents,
  type PlatformStatus, type TimeControl,
} from '@shared/contracts';
import { api, errorMessage } from '../lib/api';
import { summarizeMode } from '../lib/platformMode';
import { useAuth } from '../app/AuthProvider';
import { useToast } from '../app/ToastProvider';
import { Icon } from '../components/Icon';
import { PageHeader } from '../components/PageHeader';
import { QuoteDisclosure, type CompetitionQuote } from '../components/Competition';
import { CreateGameCard } from '../components/CreateGameCard';
import { OpenChallenges } from '../components/OpenChallenges';

/**
 * The lobby: post a challenge, accept one from the live feed, or join
 * matchmaking. Stakes are picked in exactly two places — the shared
 * `CreateGameCard` (posting) and the compact quick-match panel (queueing) — and
 * both price themselves from the server quote, so no two numbers on this page
 * can disagree.
 */

/** Four stake chips plus Free: enough to choose, not a wall of buttons. */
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
    <section className="card quick-match" data-testid="quick-match">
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

export function PlayPage() {
  const [searchParams] = useSearchParams();
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const status = useQuery({ queryKey: ['platform-status'], queryFn: () => api<PlatformStatus>('/status'), staleTime: 60_000 });
  const mode = summarizeMode(status.data);

  // `?mode=stakes` opens the staked ladder; `?mode=invite` opens the link flow.
  const requested = searchParams.get('mode');
  const defaultStake = useMemo(() => {
    if (requested !== 'stakes') return 0;
    return ALLOWED_STAKES_CENTS.includes(100) ? 100 : 0;
  }, [requested]);

  useEffect(() => {
    // The lobby feed refreshes itself; a fresh page load should not show a
    // challenge the server has already matched.
    void queryClient.invalidateQueries({ queryKey: ['challenges'] });
  }, [queryClient]);

  return (
    <div className="container">
      <PageHeader
        eyebrow="Live lobby"
        title="Play chess"
        description="Post a challenge, accept one from the live feed, or queue for a rating-aware match. Every opponent is a real signed-in account."
        actions={user
          ? <a className="btn btn-primary" href="#create-game"><Icon name="play" size={17} /> Create a game</a>
          : <a className="btn btn-primary" href="#create-game"><Icon name="play" size={17} /> Sign in to play</a>}
      />

      {/* One line, one source: the same /status flags the banner and wallet read. */}
      <section className="card play-mode-card" data-testid="play-mode">
        <div className="spread" style={{ flexWrap: 'wrap', gap: '.4rem' }}>
          <span className={`pill ${mode.tone}`} title={mode.message}>{mode.label}</span>
          <span className="tiny muted">{mode.message}</span>
        </div>
      </section>

      <div className="play-layout">
        <div className="stack">
          <CreateGameCard
            defaultStakeCents={defaultStake}
            defaultVisibility={requested === 'invite' ? 'private' : 'open'}
          />
          <OpenChallenges showFilters heading="Open challenges" />
        </div>
        <aside className="sidebar">
          <QuickMatch />
          <section className="card">
            <div className="card-header"><h2 className="card-title">How a game starts</h2></div>
            <ol className="small soft play-steps">
              <li>You post the terms — time control, rated or casual, and any stake.</li>
              <li>The server locks the terms hash; a staked challenge reserves both stakes only when it is accepted.</li>
              <li>The result is decided by the server, and settlement is exactly once.</li>
            </ol>
          </section>
        </aside>
      </div>
    </div>
  );
}
