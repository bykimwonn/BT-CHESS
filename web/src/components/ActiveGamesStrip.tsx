import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ActiveGameView } from '@shared/contracts';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../app/AuthProvider';
import { useToast } from '../app/ToastProvider';
import { Icon } from './Icon';

/**
 * "Your active games (N)" — the strip that makes an unfinished board findable.
 *
 * The bug it fixes was observed live: one forgotten game silently blocked Quick
 * Match and every challenge acceptance, and nothing on the site pointed at it.
 * Every entry is one tap from Resume, and the strip lives on `/play` and in the
 * live-game menu of the board itself.
 *
 * Clocks are the server's remaining time, refreshed with the same poll the rest
 * of the lobby uses; nothing is recomputed locally from a client clock.
 */
const POLL_MS = 4_000;

function clockLabel(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1_000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function ActiveGameRow({ game, currentPath, onDone }: {
  game: ActiveGameView;
  currentPath: string;
  onDone: () => void;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const href = `/game/${game.gameId}`;
  const isCurrent = currentPath === href;

  const finish = async (action: 'abort' | 'resign') => {
    if (busy) return;
    setBusy(true);
    try {
      await api(`/games/${game.gameId}/${action}`, { method: 'POST', body: {} });
      queryClient.invalidateQueries({ queryKey: ['active-games'] });
      toast.success(action === 'abort' ? 'Game aborted' : 'You resigned',
        action === 'abort' ? 'No rating changed and any stake went back to both players.' : 'The game is recorded as a loss.');
      onDone();
      if (isCurrent) navigate('/play', { replace: true });
    } catch (error) {
      toast.error(action === 'abort' ? 'Could not abort' : 'Could not resign', errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="active-game-row" data-testid={`active-game-${game.gameId}`} data-turn={game.yourTurn ? 'you' : 'opponent'}>
      <span className="avatar" aria-hidden="true">{game.opponent.username.slice(0, 1).toUpperCase()}</span>
      <div className="active-game-main">
        <strong className="active-game-opponent">{game.opponent.username}</strong>
        <span className="tiny muted">
          {game.label} · {game.yourTurn ? 'Your turn' : 'Waiting on them'}
          {game.abortable ? ' · not started' : ''}
        </span>
      </div>
      <span className={`clock-chip tabular ${game.yourTurn ? 'is-yours' : ''}`} aria-label={`Your clock ${clockLabel(game.yourClockMs)}`}>
        {clockLabel(game.yourClockMs)}
      </span>
      <div className="active-game-actions">
        {isCurrent
          ? <Link className="btn btn-sm btn-ghost" to="/play" data-testid="active-game-back"><Icon name="arrowLeft" size={14} /> Lobby</Link>
          : <Link className="btn btn-sm btn-primary" to={href} data-testid={`resume-${game.gameId}`}>Resume</Link>}
        {game.abortable && <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void finish('abort')}>Abort</button>}
      </div>
    </div>
  );
}

export function ActiveGamesStrip() {
  const { user } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(true);

  const games = useQuery({
    queryKey: ['active-games'],
    queryFn: () => api<{ items: ActiveGameView[] }>('/games/active'),
    enabled: Boolean(user),
    staleTime: 2_000,
    refetchInterval: POLL_MS,
    refetchOnWindowFocus: false,
    retry: 2,
  });

  // A finished board must not linger in the strip until the next poll.
  useEffect(() => {
    if (!games.data?.items.length) return;
    const current = games.data.items.find((game) => `/game/${game.gameId}` === location.pathname);
    if (current) void queryClient.invalidateQueries({ queryKey: ['active-games'] });
  }, [location.pathname, games.data, queryClient]);

  const items = useMemo(() => games.data?.items ?? [], [games.data]);
  if (!user || items.length === 0) return null;

  return (
    <section className="active-games" aria-label="Your active games" data-testid="active-games">
      <div className="active-games-head">
        <button className="active-games-toggle" type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          <Icon name="board" size={16} />
          <span>Your active games ({items.length})</span>
          <span className="caret" aria-hidden="true">{open ? '▾' : '▸'}</span>
        </button>
        <Link className="tiny" to="/play" onClick={() => navigate('/play')}>Lobby</Link>
      </div>
      {open && (
        <div className="active-games-list" role="list">
          {items.map((game) => (
            <ActiveGameRow key={game.gameId} game={game} currentPath={location.pathname} onDone={() => void queryClient.invalidateQueries({ queryKey: ['active-games'] })} />
          ))}
        </div>
      )}
    </section>
  );
}
