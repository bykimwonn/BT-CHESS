import { Icon } from './Icon';
import { formatCents } from '@shared/contracts';

/**
 * One fair-play review, written the way an administrator reads it at a desk:
 * what each player's signals actually were, then the two decisions available.
 * Scores are shown as signals, never as proof, and nothing here acts on its own.
 */
export interface FairPlayPlayer {
  userId: string;
  username: string;
  color: string;
  engineSimilarity: number;
  matchRate: number | null;
  averageLossCp: number | null;
  analysedMoves: number | null;
  moveTimingScore: number;
  averageMoveMs: number | null;
  moveTimingCv: number | null;
  focusScore: number;
  awayEvents: number | null;
  awayMs: number | null;
  turnSyncedSwitches: number | null;
  splitScreenFlags: number | null;
  copyAttempts: number | null;
  riskScore: number;
  reportReason: string | null;
  reportNote: string | null;
}

export interface FairPlayReviewRow {
  id: string;
  game_id: string;
  reason: string;
  status: string;
  decision?: string | null;
  reviewer?: string | null;
  stake_cents?: number | null;
  result?: string | null;
  termination?: string | null;
  created_at?: string;
  players: FairPlayPlayer[];
}

/** One account as the automated screen sees it — a hold or a pause, and why. */
export interface FairPlayAccountRow {
  userId: string;
  username: string;
  status: 'clear' | 'watch' | 'restricted';
  tier: 'none' | 'monitor' | 'review' | 'restrict';
  score: number;
  screenings: number;
  plies: number;
  logLikelihood: number;
  reason: string | null;
  signals: Record<string, number>;
  restrictedUntil: string | null;
  updatedAt: string;
}

const REASON_COPY: Record<string, string> = {
  engine_use: 'Engine use',
  engine: 'Engine use',
  abuse: 'Abusive behavior',
  other: 'Other',
  automatic: 'Automatic check',
  'engine-use': 'Player report — suspected engine use',
};

function seconds(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—';
  return `${(ms / 1000).toFixed(1)} s`;
}

function percent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${Math.round(value * 100)}%`;
}

function riskTone(score: number): string {
  return score >= 80 ? 'pill-danger' : score >= 65 ? 'pill-warning' : '';
}

export function FairPlayReviewCard({ row, busy, decision, onDecisionChange, onClear, onHold }: {
  row: FairPlayReviewRow;
  busy: boolean;
  decision: string;
  onDecisionChange: (value: string) => void;
  onClear: () => void;
  onHold: () => void;
}) {
  const stake = Number(row.stake_cents ?? 0);
  const closed = row.status === 'closed';
  return (
    <div className="alert fair-play-review" data-testid="fair-play-review">
      <div className="spread" style={{ alignItems: 'flex-start', gap: '.5rem' }}>
        <div>
          <strong>{REASON_COPY[String(row.reason)] ?? String(row.reason)}</strong>
          <p className="tiny muted" style={{ margin: 0 }}>
            Game {String(row.game_id).slice(0, 8)} · {String(row.result ?? 'in progress')}
            {row.termination ? ` · ${String(row.termination)}` : ''}
            {row.created_at ? ` · opened ${new Date(String(row.created_at)).toLocaleString()}` : ''}
          </p>
        </div>
        <div className="row" style={{ gap: '.35rem', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          {stake > 0 && <span className="pill">{formatCents(stake)} staked</span>}
          <span className={`pill ${closed ? '' : 'pill-warning'}`}>{String(row.status)}</span>
        </div>
      </div>

      <div className="fair-play-players">
        {row.players.map((player) => (
          <div className="fair-play-player" key={player.userId} data-testid="fair-play-player">
            <div className="spread">
              <strong>{player.username}</strong>
              <span className={`pill ${riskTone(player.riskScore)}`}>Signal {player.riskScore}</span>
            </div>
            <ul className="fair-play-facts">
              <li>Engine match {percent(player.matchRate)} of {player.analysedMoves ?? 0} moves after the opening · avg loss {player.averageLossCp ?? '—'} cp</li>
              <li>Move timing signal {player.moveTimingScore} · avg {seconds(player.averageMoveMs)} · CV {player.moveTimingCv === null ? '—' : player.moveTimingCv.toFixed(2)}</li>
              <li>Focus signal {player.focusScore} · {player.awayEvents ?? 0} away, {Math.round(Number(player.awayMs ?? 0) / 1000)} s total · {player.turnSyncedSwitches ?? 0} turn-synced · {player.splitScreenFlags ?? 0} split-screen · {player.copyAttempts ?? 0} copy</li>
              {player.reportReason && <li>Reported by the opponent: {REASON_COPY[player.reportReason] ?? player.reportReason}{player.reportNote ? ` — “${player.reportNote}”` : ''}</li>}
            </ul>
          </div>
        ))}
      </div>

      {!closed ? (
        <div className="stack" style={{ marginTop: '.5rem', gap: '.4rem' }}>
          <label className="field" style={{ margin: 0 }}>
            <span className="field-label">Decision note (audited)</span>
            <input className="input" placeholder="What you checked" value={decision} onChange={(event) => onDecisionChange(event.target.value)} />
          </label>
          <div className="row-wrap">
            <button className="btn btn-sm btn-primary" disabled={busy || decision.trim().length < 8} onClick={onClear} data-testid="fair-play-clear">
              <Icon name="check" size={14} /> Clear (release payout)
            </button>
            <button className="btn btn-sm" disabled={busy} onClick={onHold} data-testid="fair-play-hold">
              <Icon name="lock" size={14} /> Keep under review
            </button>
          </div>
          <p className="tiny muted" style={{ margin: 0 }}>
            Clearing releases any staked-win payout hold for this game. Keeping it under review leaves the hold in place. Neither decision bans or penalises a player.
          </p>
        </div>
      ) : (
        <p className="tiny muted" style={{ marginTop: '.4rem' }}>
          Closed as “{String(row.decision ?? 'cleared')}”{row.reviewer ? ` by ${String(row.reviewer)}` : ''}.
        </p>
      )}
    </div>
  );
}
