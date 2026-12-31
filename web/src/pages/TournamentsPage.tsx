import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  TIME_PRESETS, formatMoney,
  type TimeControl, type TournamentEligibility, type TournamentPairing,
  type TournamentParticipant, type TournamentPrizeView, type TournamentStanding, type TournamentView,
} from '@shared/contracts';
import { countryFlag, formatLocalDateTime } from '@shared/countries';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../app/AuthProvider';
import { useToast } from '../app/ToastProvider';
import { PageHeader, EmptyState, ErrorState } from '../components/PageHeader';
import { Icon } from '../components/Icon';
import { onTournamentsChanged } from '../lib/tournament-events';

interface TournamentDetail {
  tournament: TournamentView;
  standings: TournamentStanding[];
  pairings: TournamentPairing[];
  /** Present on the public endpoint; older cached payloads may not have it. */
  participants?: TournamentParticipant[];
}

/** Status in ordinary words. "registration" is not a word players use. */
const STATUS_COPY: Record<TournamentView['status'], string> = {
  registration: 'Open for players',
  active: 'Playing now',
  finished: 'Finished',
  cancelled: 'Cancelled',
};

const FILTERS = [
  { id: 'live', label: 'Live' },
  { id: 'upcoming', label: 'Upcoming' },
  { id: 'mine', label: 'My tournaments' },
  { id: 'finished', label: 'Finished' },
] as const;
type FilterId = (typeof FILTERS)[number]['id'];

function whatsappMessage(tournament: TournamentView, url: string): string {
  const when = tournament.startsAt ? formatLocalDateTime(tournament.startsAt) : 'Starts when the host opens it';
  const lines = [
    `Join me in ${tournament.name} on UniChess.`,
    `Start: ${when}`,
  ];
  if (tournament.money === 'sponsored' && tournament.sponsorTotalCents > 0) {
    lines.push(`Prize pool: ${formatMoney(tournament.sponsorTotalCents)}`);
  }
  lines.push(url);
  return lines.join('\n');
}

interface TournamentListResponse {
  items: TournamentView[];
  capabilities?: { staked: boolean; sponsored: boolean };
}

const PRIZE_STATUS_COPY: Record<NonNullable<TournamentPrizeView['status']>, string> = {
  pending: 'Projected — not yet confirmed',
  eligible: 'Eligible — ready to pay',
  pending_fair_play: 'Held under review',
  paid: 'Paid',
  disqualified: 'Disqualified',
  redistributed: 'Moved to the next finisher',
  returned: 'Returned to sponsor',
};

/** The money line for an event, in the player's words, never in ledger words. */
export function tournamentMoneyLabel(tournament: TournamentView): string {
  if (tournament.money === 'free') return 'Free to enter';
  if (tournament.money === 'sponsored') return 'Prize pool funded by a sponsor';
  return `Staked boards · ${formatMoney(tournament.stakeCents)} per game`;
}

function PrizeTable({ prizes }: { prizes: TournamentPrizeView[] }) {
  if (!prizes.length) return null;
  return (
    <div className="table-wrap" data-testid="tournament-prizes">
      <table className="table">
        <thead><tr><th>Place</th><th>Prize</th><th>Player</th><th>Status</th></tr></thead>
        <tbody>
          {prizes.map((prize) => (
            <tr key={prize.position}>
              <td>{prize.position}</td>
              <td>
                <strong>{formatMoney(prize.cents)}</strong>
                <span className="tiny muted" style={{ display: 'block' }}>{prize.percent}% of the pool</span>
              </td>
              <td>{prize.username ?? '—'}</td>
              <td>
                {prize.status
                  ? <span className={`pill${prize.status === 'pending_fair_play' ? ' pill-warn' : ''}`}>{PRIZE_STATUS_COPY[prize.status]}</span>
                  : <span className="pill">Projected</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="tiny muted" style={{ marginTop: '.4rem' }}>
        Sponsor money, not player stakes. A projected prize is not a confirmed winning until the event finishes
        and any review closes.
      </p>
    </div>
  );
}

export function TournamentsPage() {
  const { user } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  // The selected tournament lives in the URL, so the page a director shares is
  // the page a player opens: /tournaments/<id>.
  const { id: routeId } = useParams<{ id: string }>();
  const [selectedId, setSelectedId] = useState<string | null>(routeId ?? null);
  const [form, setForm] = useState({
    name: '', category: 'blitz' as TimeControl['category'], maxPlayers: '16', rated: true,
    format: 'arena' as TournamentView['format'], stakeCents: '0', minEntryCents: '200',
    sponsored: false, sponsorTotalCents: '10', prizes: '60,30,10', allowBerserk: false,
    startsDate: '', startsTime: '',
  });
  const [berserkOptIn, setBerserkOptIn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState<FilterId>('live');

  useEffect(() => {
    if (routeId && routeId !== selectedId) setSelectedId(routeId);
  }, [routeId, selectedId]);

  const selectTournament = (id: string) => {
    setSelectedId(id);
    navigate(`/tournaments/${id}`);
  };

  // A shared link or an open list is public: the query runs whether or not
  // anybody is signed in.
  const list = useQuery({
    queryKey: ['tournaments'],
    queryFn: () => api<TournamentListResponse>('/tournaments'),
    // A background tab does not need a new list every ten seconds; a visible one
    // does, because someone is reading it.
    refetchInterval: 10_000,
    refetchIntervalInBackground: false,
    staleTime: 0,
  });
  const detail = useQuery({
    queryKey: ['tournament', selectedId],
    queryFn: () => api<TournamentDetail>(`/tournaments/${selectedId}`),
    enabled: !!selectedId,
    refetchInterval: 10_000,
    refetchIntervalInBackground: false,
    staleTime: 0,
  });

  // Announcements arrive on the lobby socket when the deployment has one; the
  // ten-second poll above is the floor, so nothing depends on the socket.
  useEffect(() => onTournamentsChanged(() => {
    void queryClient.invalidateQueries({ queryKey: ['tournaments'] });
    if (selectedId) void queryClient.invalidateQueries({ queryKey: ['tournament', selectedId] });
  }), [queryClient, selectedId]);
  const eligibility = useQuery({
    queryKey: ['tournament-eligibility', selectedId, user?.id],
    queryFn: () => api<TournamentEligibility>(`/tournaments/${selectedId}/eligibility`),
    enabled: !!selectedId && !!user,
  });
  const capabilities = list.data?.capabilities ?? { staked: false, sponsored: false };

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['tournaments'] });
    if (selectedId) {
      void queryClient.invalidateQueries({ queryKey: ['tournament', selectedId] });
      void queryClient.invalidateQueries({ queryKey: ['tournament-eligibility', selectedId] });
    }
  };

  const requireUser = () => {
    // Sign-in returns to the exact page that was shared, not the bare list.
    if (!user) { navigate(`/auth?next=${encodeURIComponent(selectedId ? `/tournaments/${selectedId}` : '/tournaments')}`); return false; }
    return true;
  };

  const create = async () => {
    if (!requireUser()) return;
    if (form.name.trim().length < 3) { toast.error('Enter a tournament name'); return; }
    setBusy(true);
    try {
      // Date and time are typed in the director's own timezone and stored as UTC.
      let startsAt: string | undefined;
      if (form.startsDate) {
        const when = new Date(`${form.startsDate}T${form.startsTime || '18:00'}`);
        if (Number.isNaN(when.getTime())) { toast.error('Check the date and time'); setBusy(false); return; }
        startsAt = when.toISOString();
      }
      const stakeCents = Math.max(0, Math.round(Number(form.stakeCents) * 100));
      const prizes = form.sponsored
        ? form.prizes.split(',').map((part) => Math.round(Number(part.trim())))
          .filter((n) => Number.isFinite(n) && n > 0)
          // Percentages are stored in basis points so the split can be exact.
          .map((percent, index) => ({ position: index + 1, kind: 'percent' as const, value: percent * 100 }))
        : [];
      const created = await api<TournamentView>('/tournaments', {
        method: 'POST',
        body: {
          name: form.name, timeControl: { ...TIME_PRESETS[form.category as Exclude<TimeControl['category'], 'custom'>] },
          maxPlayers: Number(form.maxPlayers), rated: form.rated,
          format: form.format,
          ...(startsAt ? { startsAt } : {}),
          stakeCents,
          minEntryCents: Math.max(200, Math.round(Number(form.minEntryCents) * 100)),
          allowBerserk: stakeCents > 0 && form.allowBerserk,
          isSponsored: form.sponsored,
          sponsorTotalCents: form.sponsored ? Math.max(0, Math.round(Number(form.sponsorTotalCents) * 100)) : 0,
          prizes,
        },
      });
      // Seed the page the host is about to open, then navigate to its real URL.
      // The URL is the whole point: a refresh, a bookmark and a shared link all
      // land on the same working page because the detail endpoint is public.
      queryClient.setQueryData(['tournament', created.id], {
        tournament: created, standings: [], pairings: [], participants: [],
      } satisfies TournamentDetail);
      setSelectedId(created.id);
      navigate(`/tournaments/${created.id}`);
      setForm((f) => ({ ...f, name: '', startsDate: '', startsTime: '' }));
      toast.success('Tournament created — ready for players.', 'Share the link, or send it on WhatsApp.');
      invalidate();
    } catch (error) { toast.error('Could not create tournament', errorMessage(error)); }
    finally { setBusy(false); }
  };

  const act = async (path: string, success: string, body: Record<string, unknown> = {}) => {
    if (!requireUser()) return;
    setBusy(true);
    try {
      await api(path, { method: 'POST', body });
      toast.success(success);
      invalidate();
    } catch (error) { toast.error('Tournament action failed', errorMessage(error)); }
    finally { setBusy(false); }
  };

  const selected = detail.data?.tournament;
  const isDirector = !!selected && !!user && (selected.createdBy === user.id || user.role === 'admin');
  const joined = !!detail.data?.standings.some((s) => s.userId === user?.id);
  const activeRoundGames = detail.data?.pairings.filter((p) => p.roundNo === selected?.currentRound) ?? [];
  const roundFinished = activeRoundGames.length > 0 && activeRoundGames.every((p) => p.result !== null);
  const gate = eligibility.data;
  // The invitation uses the site's public address, not whatever host the host
  // happens to be on, so a copied link opens for a player anywhere.
  const shareUrl = selectedId ? `${window.location.origin}/tournaments/${selectedId}` : '';
  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      toast.success('Copied!', 'Paste the link wherever your players are.');
    } catch {
      toast.error('Copy this link', shareUrl);
    }
  };
  const shareOnWhatsApp = () => {
    if (!selected) return;
    const text = encodeURIComponent(whatsappMessage(selected, shareUrl));
    window.open(`https://wa.me/?text=${text}`, '_blank', 'noopener,noreferrer');
  };

  // The four tabs people actually ask for: what is happening now, what is
  // coming, their own events, and the record of what happened.
  const items = list.data?.items ?? [];
  const visible = items.filter((item) => {
    if (filter === 'live') return item.status === 'active' || item.status === 'registration';
    if (filter === 'upcoming') return item.status === 'registration';
    if (filter === 'mine') return !!user && item.createdBy === user.id;
    return item.status === 'finished' || item.status === 'cancelled';
  });
  const countFor = (id: FilterId) => {
    if (id === 'live') return items.filter((i) => i.status === 'active' || i.status === 'registration').length;
    if (id === 'upcoming') return items.filter((i) => i.status === 'registration').length;
    if (id === 'mine') return user ? items.filter((i) => i.createdBy === user.id).length : 0;
    return items.filter((i) => i.status === 'finished' || i.status === 'cancelled').length;
  };

  return (
    <div className="container">
      <PageHeader eyebrow="International competition" title="Tournaments"
        description="Arena and Swiss events, server-paired from real entrants in any supported country. Free events need no payment at all; events with prizes are gated separately and say so on the card."
        actions={<Link className="btn btn-sm" to="/play">Back to lobby</Link>} />

      <div className="split">
        <div className="stack">
          <section className="card">
            <div className="card-header"><h2 className="card-title">Tournaments</h2><span className="pill">{items.length} events</span></div>
            <div className="row-wrap" role="tablist" aria-label="Filter tournaments" style={{ marginBottom: '.8rem' }}>
              {FILTERS.map((tab) => (
                <button key={tab.id} type="button" role="tab" aria-selected={filter === tab.id}
                  className={`btn btn-sm${filter === tab.id ? ' btn-primary' : ''}`}
                  data-testid={`tournament-filter-${tab.id}`}
                  onClick={() => setFilter(tab.id)}>
                  {tab.label} <span className="tiny muted">{countFor(tab.id)}</span>
                </button>
              ))}
            </div>
            {list.isLoading && <div className="empty-state"><span className="loading" /> Loading tournaments…</div>}
            {list.error && <ErrorState message={errorMessage(list.error)} retry={() => void list.refetch()} />}
            {!list.isLoading && visible.length === 0 && <EmptyState title={filter === 'mine' ? 'Nothing of yours yet' : 'Nothing here yet'}>
              {filter === 'mine'
                ? 'Create a tournament and it will appear here, with its link ready to share.'
                : 'Create one and invite real players. The server pairs real entrants only.'}
            </EmptyState>}
            <div className="stack">
              {visible.map((item) => (
                <button key={item.id} className={`btn tournament-row ${selectedId === item.id ? 'btn-primary' : ''}`} onClick={() => selectTournament(item.id)}>
                  <span className="grow" style={{ textAlign: 'left' }}>
                    <strong>{item.name}</strong>
                    {user && item.createdBy === user.id && <span className="pill pill-teal" style={{ marginLeft: '.5rem' }}>Created by you</span>}
                    <span className="tiny muted" style={{ display: 'block' }}>
                      {STATUS_COPY[item.status]} · {item.format === 'arena' ? 'Arena' : 'Swiss'} · {item.timeControl.category} · {item.entrants}/{item.maxPlayers} players · {item.rated ? 'rated' : 'casual'} · {tournamentMoneyLabel(item)}
                      {' · '}{item.startsAt ? `starts ${formatLocalDateTime(item.startsAt)}` : 'opens when the host starts it'}
                    </span>
                  </span>
                  <Icon name="arrowRight" size={16} />
                </button>
              ))}
            </div>
          </section>

          {selectedId && detail.data && <section className="card" data-testid="tournament-detail">
            <div className="card-header"><div><h2 className="card-title">{detail.data.tournament.name}</h2><p className="card-subtitle">
              {detail.data.tournament.status === 'registration' && 'Open for players'}
              {detail.data.tournament.status === 'active' && `Round ${detail.data.tournament.currentRound}${detail.data.tournament.format === 'swiss' ? ` of ${detail.data.tournament.totalRounds}` : ''}`}
              {detail.data.tournament.status === 'finished' && 'Finished'}
              {detail.data.tournament.status === 'cancelled' && 'Cancelled'}
              {' · '}{detail.data.tournament.format === 'arena' ? 'Arena' : 'Swiss'} · hosted by {detail.data.tournament.creatorUsername}
            </p></div>
              <span className="pill">{STATUS_COPY[detail.data.tournament.status]}</span></div>

            {detail.data.tournament.status === 'cancelled' && (
              <div className="alert alert-warn" style={{ marginBottom: '1rem' }} data-testid="tournament-cancelled">
                <strong>{detail.data.tournament.cancelReason ?? 'This tournament was cancelled.'}</strong>
                <div className="tiny muted">Any game that had not finished was voided and both stakes went back to the players.</div>
              </div>
            )}

            <div className="alert" data-testid="tournament-share" style={{ marginBottom: '1rem' }}>
              <strong>Share this tournament</strong>
              <div className="row-wrap" style={{ marginTop: '.4rem' }}>
                <input className="input" readOnly value={shareUrl} aria-label="Tournament link"
                  onFocus={(event) => event.currentTarget.select()} style={{ minWidth: 260, flex: 1 }} />
                <button className="btn btn-sm" onClick={() => void copyLink()} data-testid="tournament-copy">Copy link</button>
                <button className="btn btn-sm" onClick={shareOnWhatsApp} data-testid="tournament-whatsapp">Share on WhatsApp</button>
              </div>
              <div className="tiny muted">
                {detail.data.tournament.startsAt
                  ? `Starts ${formatLocalDateTime(detail.data.tournament.startsAt)} in your timezone.`
                  : 'No time set: the host starts it once enough players have joined.'}
                {detail.data.tournament.endsAt && ` Ends ${formatLocalDateTime(detail.data.tournament.endsAt)}.`}
                {' '}Anyone with the link can watch the standings and pairings. Joining needs an account.
              </div>
            </div>

            <div className="alert" style={{ marginBottom: '1rem' }}>
              <strong>{tournamentMoneyLabel(detail.data.tournament)}</strong>
              <div className="tiny muted">
                {detail.data.tournament.money === 'free' && 'Nothing is deducted to enter and no prize money is involved.'}
                {detail.data.tournament.money === 'staked' && `Each board escrows ${formatMoney(detail.data.tournament.stakeCents)} from both players through the existing ledger. Registration itself is free.`}
                {detail.data.tournament.money === 'sponsored' && `${formatMoney(detail.data.tournament.sponsorTotalCents)} advertised by the sponsor, held before the event starts. Players never stake anything.`}
                {detail.data.tournament.money === 'staked' && ` You need at least ${formatMoney(detail.data.tournament.minEntryCents)} available to register — that is an eligibility requirement, not a fee.`}
                {detail.data.tournament.money === 'sponsored' && ' Nothing is deducted from your wallet at any point.'}
              </div>
            </div>

            {detail.data.tournament.prizes.length > 0 && <PrizeTable prizes={detail.data.tournament.prizes} />}

            {gate && !gate.eligible && (
              <div className="alert" style={{ marginBottom: '1rem' }} data-testid="tournament-identity-check">
                <strong>One quick check before you can join</strong>
                <div className="small" style={{ marginTop: '.3rem' }}>
                  {gate.identityRequired && !gate.identityVerified
                    ? 'This event has prizes, so we confirm who is playing. It takes about a minute and nothing is charged.'
                    : gate.reason}
                </div>
                {gate.identityRequired && !gate.identityVerified && (
                  <div style={{ marginTop: '.5rem' }}><Link className="btn btn-sm" to="/profile">Confirm my identity</Link></div>
                )}
              </div>
            )}

            <div className="row-wrap" style={{ marginBottom: '1rem' }}>
              {detail.data.tournament.status === 'registration' && !joined && (
                <>
                  {detail.data.tournament.allowBerserk && (
                    <label className="checkbox">
                      <input type="checkbox" checked={berserkOptIn} onChange={(e) => setBerserkOptIn(e.target.checked)} />
                      I agree to Money Berserk ({formatMoney(30)} reserve per board, released after the game)
                    </label>
                  )}
                  <button className="btn btn-primary btn-sm"
                    disabled={busy || (!!user && !!gate && !gate.eligible)}
                    data-testid="tournament-join"
                    onClick={() => {
                      // Signed-out visitors can read everything; joining is the
                      // one thing that needs an account, so it says so plainly.
                      if (!user) { navigate(`/auth?next=${encodeURIComponent(`/tournaments/${selectedId}`)}`); return; }
                      void act(`/tournaments/${selectedId}/join`, 'You are in', { berserkOptIn });
                    }}>
                    {user ? 'Join tournament' : 'Sign in to join'}
                  </button>
                </>
              )}
              {detail.data.tournament.status === 'registration' && joined && <span className="pill pill-teal">You are entered</span>}
              {isDirector && detail.data.tournament.status === 'registration' && <button className="btn btn-sm" disabled={busy || detail.data.tournament.entrants < 2} onClick={() => void act(`/tournaments/${selectedId}/start`, 'First round paired')}>Start & pair round 1</button>}
              {isDirector && detail.data.tournament.status === 'active' && <button className="btn btn-sm" disabled={busy || !roundFinished} onClick={() => void act(`/tournaments/${selectedId}/pair`, 'Next round paired')}>Pair next round</button>}
              {isDirector && detail.data.tournament.status === 'active' && <button className="btn btn-sm" disabled={busy || !roundFinished} onClick={() => void act(`/tournaments/${selectedId}/finish`, 'Tournament finished')}>Finish tournament</button>}
              {isDirector && detail.data.tournament.status !== 'finished' && detail.data.tournament.status !== 'cancelled' && (
                <button className="btn btn-sm" disabled={busy}
                  onClick={() => void act(`/tournaments/${selectedId}/cancel`, 'Tournament cancelled', { reason: 'Cancelled by the host before the event finished' })}>
                  Cancel
                </button>
              )}
              {detail.data.tournament.format === 'arena' && detail.data.tournament.status === 'active' && (
                <span className="tiny muted">Arena: win 2, draw 1, plus 1 for each consecutive win after the first.</span>
              )}
            </div>

            <div className="grid-2">
              <div>
                <h3>Standings</h3>
                {detail.data.standings.length === 0 && <p className="small muted">No entrants yet.</p>}
                <div className="table-wrap"><table className="table"><thead><tr><th>#</th><th>Player</th><th>Rating</th><th>Points</th></tr></thead>
                  <tbody>{detail.data.standings.map((standing) => <tr key={standing.userId}>
                    <td>{standing.rank}</td>
                    <td>{standing.countryShared ? `${countryFlag(standing.country)} ` : ''}<Link to={`/profile/${standing.username}`}>{standing.username}</Link></td>
                    <td>{standing.rating}</td><td><strong>{standing.points}</strong></td>
                  </tr>)}</tbody></table></div>
              </div>
              <div>
                <h3>Players</h3>
                {(detail.data.participants ?? []).length === 0 && <p className="small muted">Nobody has joined yet.</p>}
                <div className="stack" style={{ gap: '.3rem' }} data-testid="tournament-participants">
                  {(detail.data.participants ?? []).map((player) => (
                    <div className="spread" key={player.userId}>
                      <Link to={`/profile/${player.username}`}>{player.displayName}</Link>
                      <span className="tiny muted">{player.rating}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <div className="grid-2">
              <div>
                <h3>Pairings</h3>
                {detail.data.pairings.length === 0 && <p className="small muted">No games have been paired yet.</p>}
                <div className="stack" style={{ gap: '.4rem' }}>
                  {detail.data.pairings.map((pairing) => <div className="alert" key={pairing.id} style={{ padding: '.6rem' }}>
                    <div className="spread"><strong>Round {pairing.roundNo} · board {pairing.boardNo}</strong><span className="pill">{pairing.result ?? 'live'}</span></div>
                    <div className="small">{pairing.whiteUsername} vs {pairing.blackUsername}</div>
                    {pairing.gameId && <Link className="tiny" to={`/game/${pairing.gameId}`}>Open game</Link>}
                  </div>)}
                </div>
              </div>
            </div>
          </section>}
        </div>

        <aside className="card">
          <h2 className="card-title">Create a tournament</h2>
          <p className="small soft">Same rules, clocks and ratings as regular games.</p>
          <div className="stack">
            <label className="field"><span className="field-label">Name</span><input className="input" value={form.name} maxLength={80} placeholder="Global Blitz Open" onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} /></label>
            <div className="grid-2">
              <label className="field"><span className="field-label">Date (optional)</span>
                <input className="input" type="date" value={form.startsDate}
                  onChange={(e) => setForm((f) => ({ ...f, startsDate: e.target.value }))} /></label>
              <label className="field"><span className="field-label">Start time (your timezone)</span>
                <input className="input" type="time" value={form.startsTime} disabled={!form.startsDate}
                  onChange={(e) => setForm((f) => ({ ...f, startsTime: e.target.value }))} /></label>
            </div>
            <p className="tiny muted" style={{ marginTop: '-.4rem' }}>
              Leave the date empty for an open start. A scheduled time is shown in each player&apos;s own
              timezone; the director still starts the first round.
            </p>
            <label className="field"><span className="field-label">Format</span>
              <select className="select" value={form.format} onChange={(e) => setForm((f) => ({ ...f, format: e.target.value as TournamentView['format'] }))}>
                <option value="arena">Arena · open rounds, streak bonus</option>
                <option value="swiss">Swiss · fixed rounds, Buchholz tie-break</option>
              </select></label>
            <label className="field"><span className="field-label">Time control</span>
              <select className="select" value={form.category} onChange={(e) => setForm((f) => ({ ...f, category: e.target.value as TimeControl['category'] }))}>
                {['bullet', 'blitz', 'rapid', 'classical'].map((c) => <option key={c} value={c}>{c} · {Math.round(TIME_PRESETS[c as Exclude<TimeControl['category'], 'custom'>].baseMs / 60000)}+{TIME_PRESETS[c as Exclude<TimeControl['category'], 'custom'>].incrementMs / 1000}</option>)}
              </select></label>
            <label className="field"><span className="field-label">Maximum players</span><input className="input" type="number" min="2" max="128" value={form.maxPlayers} onChange={(e) => setForm((f) => ({ ...f, maxPlayers: e.target.value }))} /></label>
            <label className="checkbox"><input type="checkbox" checked={form.rated} onChange={(e) => setForm((f) => ({ ...f, rated: e.target.checked }))} /> Rated games</label>

            {capabilities.staked && (
              <fieldset className="stack" style={{ border: '1px solid var(--line)', borderRadius: 8, padding: '.6rem' }}>
                <legend className="field-label">Staked boards (optional)</legend>
                <label className="field"><span className="field-label">Stake per game (USD)</span>
                  <input className="input" type="number" min="0" step="0.01" value={form.stakeCents}
                    onChange={(e) => setForm((f) => ({ ...f, stakeCents: e.target.value }))} /></label>
                <label className="checkbox"><input type="checkbox" checked={form.allowBerserk} disabled={Number(form.stakeCents) <= 0}
                  onChange={(e) => setForm((f) => ({ ...f, allowBerserk: e.target.checked }))} /> Offer Money Berserk</label>
                <p className="tiny muted">Both players must agree before Berserk is even possible. The reserve is released after the game; registration stays free.</p>
              </fieldset>
            )}

            {capabilities.sponsored && (
              <fieldset className="stack" style={{ border: '1px solid var(--line)', borderRadius: 8, padding: '.6rem' }}>
                <legend className="field-label">Sponsor prize pool (optional)</legend>
                <label className="checkbox"><input type="checkbox" checked={form.sponsored}
                  onChange={(e) => setForm((f) => ({ ...f, sponsored: e.target.checked }))} /> This event has a sponsor</label>
                {form.sponsored && <>
                  <label className="field"><span className="field-label">Advertised pool (USD)</span>
                    <input className="input" type="number" min="1" step="0.01" value={form.sponsorTotalCents}
                      onChange={(e) => setForm((f) => ({ ...f, sponsorTotalCents: e.target.value }))} /></label>
                  <label className="field"><span className="field-label">Split by place, %</span>
                    <input className="input" value={form.prizes} onChange={(e) => setForm((f) => ({ ...f, prizes: e.target.value }))} /></label>
                  <p className="tiny muted">The split must total 100%. Finance records the sponsor transfer and locks it before round one.</p>
                </>}
              </fieldset>
            )}

            {!capabilities.staked && !capabilities.sponsored && (
              <div className="alert">
                <strong>Free events only.</strong>
                <div className="tiny muted">Staked and sponsored tournaments are switched off on this deployment. They are separate server-side flags and are never enabled by accident.</div>
              </div>
            )}

            <button className="btn btn-primary btn-block" disabled={busy || !user} onClick={() => void create()}>{user ? 'Create tournament' : 'Sign in to create'}</button>
          </div>
        </aside>
      </div>
    </div>
  );
}
