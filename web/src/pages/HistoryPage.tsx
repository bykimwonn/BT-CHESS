import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, errorMessage } from '../lib/api';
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
  const games = useQuery({ queryKey: ['game-history', query], queryFn: () => api<{ items: GameHistoryRow[] }>(`/games?${query}`) });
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
      <PageHeader eyebrow="Archive" title="Game history" description="Every finished game, straight from the server. Results, rating movement and PGN come from persisted rows — no local-only games are invented."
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

      {games.isLoading && <div className="empty-state"><span className="loading" /> Loading persisted games…</div>}
      {games.error && <ErrorState message={errorMessage(games.error)} retry={() => void games.refetch()} />}
      {!games.isLoading && !games.error && rows.length === 0 && <EmptyState title="No games match these filters">Play a real game or broaden the filters. No synthetic history is shown.</EmptyState>}
      {rows.length > 0 && <section className="card" style={{ marginTop: '1.5rem' }}>
        <div className="card-header"><h2 className="card-title">Games</h2><span className="pill">{rows.length} rows</span></div>
        <div className="table-wrap">
          <table className="table"><GameHistoryHead />
            <tbody>{rows.map((game) => <tr key={game.id}><GameHistoryCells game={game} /></tr>)}</tbody></table>
        </div>
      </section>}
    </div>
  );
}
