import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { formatMoney, type BerserkState } from '@shared/contracts';
import { api, errorMessage } from '../lib/api';
import { useToast } from '../app/ToastProvider';

/**
 * Money Berserk, on the board.
 *
 * The cost is shown before anyone can agree to it, consent is mutual, and the
 * reserve is released after the game whether or not it was used. A player who
 * has already moved cannot activate it, and the server enforces that — this
 * button is a convenience, not the rule.
 */
export function BerserkPanel({ gameId, userId, live, movesPlayed }: {
  gameId: string;
  userId: string | null;
  live: boolean;
  movesPlayed: number;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const state = useQuery({
    queryKey: ['berserk', gameId],
    queryFn: () => api<BerserkState>(`/games/${gameId}/berserk`),
    enabled: !!gameId && !!userId,
    retry: false,
  });
  const data = state.data;
  if (!data?.enabled) return null;
  const me = data.players.find((player) => player.userId === userId);
  const opponent = data.players.find((player) => player.userId !== userId);
  const canActivate = live && !!me && me.consented && !me.activated && movesPlayed < 2;

  const activate = async () => {
    setBusy(true);
    try {
      await api(`/games/${gameId}/berserk`, { method: 'POST', body: {} });
      toast.success('Money Berserk activated', 'The reserve was already held; nothing new is charged now.');
      void queryClient.invalidateQueries({ queryKey: ['berserk', gameId] });
      void queryClient.invalidateQueries({ queryKey: ['wallet'] });
    } catch (error) {
      toast.error('Berserk could not be activated', errorMessage(error));
    } finally { setBusy(false); }
  };

  return (
    <div className="alert" data-testid="berserk-panel" style={{ marginTop: '.5rem' }}>
      <div className="spread">
        <strong>Money Berserk</strong>
        <span className="pill">{formatMoney(data.reserveCents)} reserve each</span>
      </div>
      <p className="tiny muted" style={{ margin: '.25rem 0' }}>
        Both players agreed. The reserve is returned in full after the game; only the transfer below ever moves.
      </p>
      <ul className="tiny muted" style={{ margin: '0 0 .25rem 1rem' }}>
        {data.table.map((row) => (
          <li key={row.case}>
            {row.case}: {row.cents > 0 ? `${row.payer} pays ${row.payee} ${formatMoney(row.cents)}` : 'no transfer'}
          </li>
        ))}
      </ul>
      <div className="row-wrap">
        <span className={`pill${me?.activated ? ' pill-teal' : ''}`}>You: {me?.activated ? 'activated' : me?.consented ? 'agreed, not activated' : 'not offered'}</span>
        <span className={`pill${opponent?.activated ? ' pill-teal' : ''}`}>
          {opponent?.username ?? 'Opponent'}: {opponent?.activated ? 'activated' : opponent?.consented ? 'agreed, not activated' : 'not offered'}
        </span>
        {canActivate && <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => void activate()}>Activate Berserk</button>}
        {!me?.activated && !canActivate && live && me?.consented && movesPlayed >= 2 && (
          <span className="tiny muted">Too late to activate: the game has started.</span>
        )}
      </div>
    </div>
  );
}
