import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, errorMessage, transientReadRetry } from '../lib/api';
import { PageHeader, EmptyState, ErrorState } from '../components/PageHeader';
import { Icon } from '../components/Icon';
import { GameHistoryCells, GameHistoryHead, type GameHistoryRow } from '../components/GameHistoryTable';

const EMPTY_FILTERS = { result: '', timeCategory: '', opponent: '', from: '', mode: '' };

export function HistoryPage() {
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const query = useMemo(() => {
    const params = new URLSearchParams({ limit: '100' });
    if (filters.timeCategory) params.set('timeCategory', filters.timeCategory);
    return params.toString();
  }, [filters.timeCategory]);
  const games = useQuery({ queryKey: ['game-history', query], queryFn: () => api<{ items: GameHistoryRow[] }>(`/games?${query}`), ...transientReadRetry });
  const rows = useMemo(() => (games.data?.items ?? []).filter((game) => {
    if (filters.opponent) {
      const opponent = String(game.played_white ? game.black_name : game.white_name).toLowerCase();
      if (!opponent.includes(filters.opponent.toLowerCase())) return false;
    }
    if (filters.from && new Date(game.started_at) < new Date(filters.from)) return false;
    if (filters.mode && game.mode !== filters.mode) return false;
    if (filters.result === 'draw' && game.result !== 'draw') return false;
    if (filters.result === 'win' && game.outcome !== 'win') return false;
    if (filters.result === 'loss' && game.outcome !== 'loss') return false;
    return true;
  }), [games.data, filters]);
  const summary = useMemo(() => ({
    total: rows.length,
    wins: rows.filter((r) => r.outcome === 'win').length,
    losses: rows.filter((r) => r.outcome === 'loss').length,
    draws: rows.filter((r) => r.result === 'draw').length,
  }), [rows]);
  const active = Object.entries(filters).filter(([, value]) => value).length;

  return (
    <div className="container">
      <PageHeader eyebrow="Archive" title="Game history" description="Your finished games, with results, rating movement and downloadable PGN."
        actions={<Link className="btn btn-sm" to="/analysis"><Icon name="analysis" size={15} /> Analysis board</Link>} />
      <div className="stat-grid" style={{ marginBottom: '1.5rem' }}>
        <div className="stat"><div className="stat-label">Games shown</div><div className="stat-value">{summary.total}</div></div>
        <div className="stat"><div className="stat-label">Wins</div><div className="stat-value positive">{summary.wins}</div></div>
        <div className="stat"><div className="stat-label">Losses</div><div className="stat-value negative">{summary.losses}</div></div>
        <div className="stat"><div className="stat-label">Draws</div><div className="stat-value">{summary.draws}</div></div>
      </div>
      <section className="card">
        <div className="card-header">
          <h2 className="card-title">Filter</h2>
          <button className="btn btn-sm btn-ghost mobile-only" aria-expanded={filtersOpen} aria-controls="history-filters" onClick={() => setFiltersOpen((open) => !open)}>
            <Icon name="filter" size={14} /> Filters{active ? ` (${active})` : ''}
          </button>
        </div>
        <div id="history-filters" className={`filter-bar ${filtersOpen ? '' : 'filters-collapsed'}`} style={{ marginBottom: 0 }}>
          <input className="input" placeholder="Opponent username…" aria-label="Filter by opponent" value={filters.opponent} onChange={(e) => setFilters((f) => ({ ...f, opponent: e.target.value }))} />
          <select className="select" aria-label="Filter by outcome" value={filters.result} onChange={(e) => setFilters((f) => ({ ...f, result: e.target.value }))}>
            <option value="">All outcomes</option><option value="win">Wins</option><option value="loss">Losses</option><option value="draw">Draws</option>
          </select>
          <select className="select" aria-label="Filter by time control" value={filters.timeCategory} onChange={(e) => setFilters((f) => ({ ...f, timeCategory: e.target.value }))}>
            <option value="">All controls</option>{['bullet', 'blitz', 'rapid', 'classical', 'custom'].map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <select className="select" aria-label="Filter by mode" value={filters.mode} onChange={(e) => setFilters((f) => ({ ...f, mode: e.target.value }))}>
            <option value="">All modes</option><option value="free">Free</option><option value="test">Internal test</option><option value="real">Real money</option>
          </select>
          <input className="input" type="date" aria-label="From date" value={filters.from} onChange={(e) => setFilters((f) => ({ ...f, from: e.target.value }))} />
          {active > 0 && <button className="btn btn-sm btn-ghost" onClick={() => setFilters(EMPTY_FILTERS)}>Clear</button>}
        </div>
      </section>

      {games.isLoading && <div className="empty-state"><span className="loading" /> Loading games…</div>}
      {games.error && <ErrorState message={errorMessage(games.error)} retry={() => void games.refetch()} />}
      {!games.isLoading && !games.error && rows.length === 0 && <EmptyState title="No games match these filters">Play a game or widen the filters to see your history.</EmptyState>}
      {rows.length > 0 && <section className="card" style={{ marginTop: '1.5rem' }}>
        <div className="card-header"><h2 className="card-title">Games</h2><span className="pill">{rows.length} rows</span></div>
        <div className="table-wrap">
          <table className="table history-table"><GameHistoryHead />
            <tbody>{rows.map((game) => <tr key={game.id}><GameHistoryCells game={game} canReport /></tr>)}</tbody></table>
        </div>
      </section>}

      {/* Bot games are kept apart on purpose: they have no rating, no stake and no
          ladder effect, so folding them into the table above would imply they do.
          The opponent is always labelled `[BOT]`, here as everywhere else. */}
      <BotGameHistory />
    </div>
  );
}

interface BotGameRow {
  id: string;
  botId: string;
  opponent: string;
  botLevel: number;
  source: 'ladder' | 'quick_fallback' | 'practice';
  status: string;
  result: 'win' | 'draw' | 'loss' | null;
  plies: number | null;
  playerColor: 'white' | 'black';
  timeControl: { baseMs?: number; incrementMs?: number } | null;
  startedAt: string;
}

function sourceLabel(source: BotGameRow['source']): string {
  if (source === 'quick_fallback') return 'Quick match fallback';
  if (source === 'practice') return 'Practice';
  return 'Ladder';
}

function BotGameHistory() {
  const games = useQuery({
    queryKey: ['bot-game-history'],
    queryFn: () => api<{ items: BotGameRow[] }>('/bots/games?limit=25'),
    // Deliberately unretried: this optional section must never fail the page.
    retry: false,
  });
  // A history table is never the reason the page fails: anything unexpected from
  // this optional section is treated as "no bot games yet".
  const items = Array.isArray(games.data?.items) ? games.data.items : [];
  if (!items.length) return null;
  return (
    <section className="card" style={{ marginTop: '1.5rem' }}>
      <div className="card-header">
        <h2 className="card-title">Bot games</h2>
        <span className="pill">unrated</span>
      </div>
      <p className="tiny muted" style={{ margin: '0 0 .6rem' }}>
        These never touch your rating, your ladder crowns or your balance.
      </p>
      <div className="table-wrap">
        <table className="table history-table">
          <thead>
            <tr><th>Opponent</th><th>Result</th><th>Mode</th><th>Moves</th><th>Date</th></tr>
          </thead>
          <tbody>
            {items.map((game) => (
              <tr key={game.id}>
                <td><strong>{game.opponent}</strong> <span className="tiny muted">Level {game.botLevel}</span></td>
                <td><span className={`pill ${game.result === 'win' ? 'pill-success' : game.result === 'loss' ? 'pill-danger' : ''}`}>
                  {game.result ? game.result[0].toUpperCase() + game.result.slice(1) : 'Ongoing'}
                </span></td>
                <td className="small">{sourceLabel(game.source)}</td>
                <td className="small muted">{game.plies ?? '—'}</td>
                <td className="small muted">{new Date(game.startedAt).toLocaleDateString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
