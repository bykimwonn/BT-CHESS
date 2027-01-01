import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ALLOWED_STAKES_CENTS, formatStakeCents,
  type PlatformStatus, type TimeControl,
} from '@shared/contracts';
import { api, cookie, errorMessage } from '../lib/api';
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
  const [queuedAt,setQueuedAt]=useState<number|null>(null);
  const [elapsed,setElapsed]=useState(0);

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
  useEffect(()=>{if(!queuedAt)return;const tick=()=>setElapsed(Math.floor((Date.now()-queuedAt)/1000));tick();const timer=window.setInterval(tick,1000);return()=>window.clearInterval(timer)},[queuedAt]);
  useEffect(()=>{
    if(!queued)return;
    const cancel=()=>{const csrf=cookie('rs_csrf');void fetch('/api/matchmaking',{method:'DELETE',credentials:'same-origin',keepalive:true,headers:csrf?{'X-CSRF-Token':csrf}:{}})};
    window.addEventListener('pagehide',cancel);return()=>window.removeEventListener('pagehide',cancel);
  },[queued]);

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
      setQueued(null);setQueuedAt(null);
      toast.success('Match found', 'Opening your game.');
      navigate(`/game/${result.gameId}`);
    } else if (result.status !== 'queued') {
      setQueued(null);
      toast.info('Matchmaking ended', 'Your queue entry is no longer active.');
    }
  }, [queueStatus.data, queued, toast, navigate]);

  const chooseTime=async(key:string)=>{
    if(queued){
      const result=await api<{status:string;gameId?:string}>('/matchmaking',{method:'DELETE'});
      setQueued(null);setQueuedAt(null);
      if(result.status==='matched'&&result.gameId){navigate(`/game/${result.gameId}`);return;}
    }
    setTimeKey(key);
    if(stake===0&&user)void join(key);
  };

  const join = async (requestedKey=timeKey) => {
    if(busy)return;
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
    const selected=TIME_CONTROLS.find((entry)=>entry.key===requestedKey)??choice;
    try {
      const result = await api<{ status: 'queued' | 'matched'; gameId?: string; ticketId: string }>('/matchmaking', {
        method: 'POST',
        body: { timeControl: selected.timeControl, stakeCents: stake, ratingRange: 300, acceptedTermsHash: quote.data?.termsHash ?? undefined },
      });
      if (result.status === 'matched' && result.gameId) {
        toast.success('Match found', 'Opening your game.');
        navigate(`/game/${result.gameId}`);
      } else {
        setQueued({ ticketId: result.ticketId, label: selected.label });
        setQueuedAt(Date.now());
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
            <button key={entry.key} type="button" aria-pressed={timeKey === entry.key} disabled={busy} onClick={() => void chooseTime(entry.key)}>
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
            <strong>Searching for a player ({queued.label}) · {Math.floor(elapsed/60)}:{String(elapsed%60).padStart(2,'0')}</strong>
            <div className="small">Search continues while you wait. The optional bot fallback is not available in this build.</div>
            {elapsed>=12&&<div className="small" role="status">No player available right now. A [BOT] fallback is not yet configured.</div>}
            <button className="btn btn-sm" style={{ marginTop: '.5rem' }}
              onClick={() => void api<{status:string;gameId?:string}>('/matchmaking', { method: 'DELETE' }).then((result) => {setQueued(null);setQueuedAt(null);if(result.status==='matched'&&result.gameId)navigate(`/game/${result.gameId}`)}).catch(() => undefined)}>
              Cancel queue
            </button>
          </div>
        ) : stake>0 ? (
          <button className="btn btn-primary btn-block" onClick={() => void join()}
            disabled={busy || quote.isLoading || !termsAccepted || (!!quote.data && !quote.data.allowed)}>
            {busy ? <span className="loading" /> : <Icon name="play" size={16} />} Find a staked game
          </button>
        ) : <p className="tiny muted">Choose a time control to start searching immediately.</p>}
        {!user && <p className="tiny muted" style={{ margin: 0 }}>Sign in to join matchmaking.</p>}
      </div>
    </section>
  );
}

export function PlayPage() {
  const [searchParams] = useSearchParams();
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const navigate=useNavigate();const toast=useToast();
  const status = useQuery({ queryKey: ['platform-status'], queryFn: () => api<PlatformStatus>('/status'), staleTime: 60_000 });
  const mode = summarizeMode(status.data);
  const [playerQuery,setPlayerQuery]=useState('');const [debouncedQuery,setDebouncedQuery]=useState('');
  useEffect(()=>{const timer=window.setTimeout(()=>setDebouncedQuery(playerQuery.trim()),250);return()=>window.clearTimeout(timer)},[playerQuery]);
  const playerResults=useQuery({queryKey:['player-search',debouncedQuery],queryFn:()=>api<{items:Array<{username:string;displayName:string;rating:number;presence:string}>}>(`/users/search?q=${encodeURIComponent(debouncedQuery)}&limit=10`),enabled:!!user&&debouncedQuery.length>=2,staleTime:5_000});
  const incoming=useQuery({queryKey:['incoming-challenges'],queryFn:()=>api<{items:Array<{id:string;creator:{username:string};timeControl:TimeControl}>}>('/challenges/incoming'),enabled:!!user,refetchInterval:5_000});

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

      {user&&<section className="card" aria-label="Find players" style={{marginBottom:'1rem'}}>
        <label htmlFor="player-search"><strong>Find a player</strong></label>
        <input id="player-search" className="input" value={playerQuery} onChange={e=>setPlayerQuery(e.target.value)} placeholder="Search username (2+ characters)" />
        {playerResults.data?.items.map(player=><div key={player.username} className="spread" style={{padding:'.45rem 0'}}>
          <span><a href={`/profile/${encodeURIComponent(player.username)}`}>{player.displayName} <span className="muted">@{player.username}</span></a> · {player.rating} · {player.presence==='online'?'Online':player.presence==='recent'?'Recently active':'Presence hidden'}</span>
          <button className="btn btn-sm" onClick={()=>void api('/challenges',{method:'POST',body:{kind:'direct',opponentUsername:player.username,timeControl:TIME_CONTROLS.find(x=>x.key==='3+2')!.timeControl,stakeCents:0,rated:true}}).then(()=>toast.success('Challenge sent',`Invitation sent to ${player.username}.`)).catch(e=>toast.error('Could not challenge player',errorMessage(e)))}>Challenge</button>
        </div>)}
      </section>}
      {incoming.data?.items.map(ch=><section className="alert" key={ch.id} style={{marginBottom:'.5rem'}}><strong>Challenge from {ch.creator.username}</strong> · {ch.timeControl.category}
        <div className="row-wrap"><button className="btn btn-sm btn-primary" onClick={()=>void api<{gameId:string}>(`/challenges/${ch.id}/accept`,{method:'POST',body:{}}).then(r=>navigate(`/game/${r.gameId}`)).catch(e=>toast.error('Could not accept',errorMessage(e)))}>Accept</button><button className="btn btn-sm" onClick={()=>void api(`/challenges/${ch.id}/decline`,{method:'POST',body:{}}).then(()=>void queryClient.invalidateQueries({queryKey:['incoming-challenges']}))}>Decline</button></div>
      </section>)}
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
