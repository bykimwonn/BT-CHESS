import { useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { EXHIBITION_CLOCKS, EXHIBITION_CONTROLS, type ExhibitionTimeControl } from '@shared/exhibitions';
import { PageHeader } from '../components/PageHeader';
import { ChessBoard } from '../features/chess/ChessBoard';
import { ExhibitionBoard } from '../components/ExhibitionBoard';
import { clockText, useExhibitions, type LiveBoard } from '../features/bots/useExhibitions';

/**
 * The exhibition hall: the bot matches that are running right now.
 *
 * There is deliberately nothing to press. No play, no pause, no seek bar — the
 * moves arrive as a timeline and play themselves, the clocks tick from the same
 * timeline, and when a match ends the result holds for a few seconds before the
 * next one takes the board. Everyone watching sees the same thing, and closing a
 * browser has no effect on anybody else's board.
 */

const CONTROL_NAME: Record<ExhibitionTimeControl, string> = { blitz: 'Blitz', rapid: 'Rapid' };

export function ExhibitionsPage() {
  const [params, setParams] = useSearchParams();
  const requested = params.get('board') as ExhibitionTimeControl | null;
  const focus: ExhibitionTimeControl = requested && EXHIBITION_CONTROLS.includes(requested) ? requested : EXHIBITION_CONTROLS[0]!;
  const { boards, pool, inventory, loading, error, refresh } = useExhibitions();

  const board = boards.find((entry) => entry.timeControl === focus) ?? boards[0] ?? null;

  return (
    <div className="container">
      <PageHeader
        eyebrow="Live now"
        title="Bot exhibitions"
        description="Bot matches, running all day. Every board is a bot exhibition — not a human game — and everyone watching sees the same moves and the same clocks."
      />

      <div className="segmented exhibition-tabs" role="group" aria-label="Choose a board">
        {EXHIBITION_CONTROLS.map((control) => (
          <button
            key={control}
            type="button"
            aria-pressed={focus === control}
            onClick={() => setParams({ board: control }, { replace: true })}
          >
            {CONTROL_NAME[control]} {EXHIBITION_CLOCKS[control].label}
          </button>
        ))}
      </div>

      {loading && !boards.length && <div className="card"><span className="loading" /> Warming up the boards…</div>}

      {error && !boards.length && (
        <div className="alert alert-danger">
          <strong>The exhibition boards could not load.</strong>
          <div className="small">This is usually a connection problem. Nothing you did caused it.</div>
          <button className="btn btn-sm" style={{ marginTop: '.5rem' }} onClick={refresh}>Try again</button>
        </div>
      )}

      {board && <FocusedBoard board={board} />}

      {boards.length > 1 && (
        <div className="exhibition-grid">
          {boards.filter((entry) => entry.timeControl !== board?.timeControl)
            .map((entry) => <ExhibitionBoard key={entry.timeControl} board={entry} compact />)}
        </div>
      )}

      <p className="tiny muted">
        Games are pre-played by developer tooling and replayed here on a shared schedule
        {pool ? ` (${Object.values(pool).reduce((sum, value) => sum + value, 0)} games in the pool)` : ''}.
        A game cannot repeat until every game in its pool has been shown
        {inventory[board?.timeControl ?? ''] ? ` — ${inventory[board!.timeControl].remaining} left in this cycle` : ''}.
      </p>
    </div>
  );
}

/**
 * The featured board, laid out like a real broadcast: the opponent and their
 * clock above the board, the player and their clock below it, and the right half
 * of the card doing something useful — the move list and the game's facts.
 */
function FocusedBoard({ board }: { board: LiveBoard }) {
  const sans = useMemo(
    () => board.timeline.slice(0, board.ply).map((move) => move.san).filter(Boolean),
    [board.timeline, board.ply],
  );
  // Pairs of plies, so the list reads like a score sheet: "1. e4 e5".
  const rows = useMemo(() => {
    const pairs: Array<{ number: number; white: string; black: string }> = [];
    for (let index = 0; index < sans.length; index += 2) {
      pairs.push({ number: index / 2 + 1, white: sans[index] ?? '', black: sans[index + 1] ?? '' });
    }
    return pairs;
  }, [sans]);

  const whiteToMove = board.turn === 'white';
  const showingResult = board.phase === 'result';
  const remainingMs = Math.max(0, board.nextStartsAt - board.serverNow);
  const resultText = board.result === 'draw'
    ? 'Draw'
    : board.result === 'white' ? `${board.white.name} wins` : `${board.black.name} wins`;

  return (
    <section className="card exhibition-focus" data-testid="exhibition-focus">
      <div className="exhibition-stage">
        <div className="exhibition-player">
          <span className="avatar" aria-hidden="true">{board.black.avatar}</span>
          <div><strong>{board.black.name}</strong><div className="tiny muted">Level {board.black.level} bot · Black</div></div>
          <span className={`clock clock-lg ${!whiteToMove && !showingResult ? 'clock-active' : ''}`}>{clockText(board.clockBlackMs)}</span>
        </div>

        {/* `data-ply` / `data-game` make the board observable from the outside:
            support can see which ply a spectator is actually on. */}
        <div className="exhibition-focus-board" data-ply={board.ply} data-game={board.gameId}>
          <ChessBoard
            fen={board.fen}
            disabled
            lastMove={board.lastMove}
            allowArrows={false}
            showCaption={false}
            showControls={false}
            animationMs={board.animationMs}
          />
        </div>

        <div className="exhibition-player">
          <span className="avatar" aria-hidden="true">{board.white.avatar}</span>
          <div><strong>{board.white.name}</strong><div className="tiny muted">Level {board.white.level} bot · White</div></div>
          <span className={`clock clock-lg ${whiteToMove && !showingResult ? 'clock-active' : ''}`}>{clockText(board.clockWhiteMs)}</span>
        </div>
      </div>

      <aside className="exhibition-side" aria-label="Match details">
        <div className="row" style={{ gap: '.4rem', flexWrap: 'wrap' }}>
          <span className="live-pill"><span className="live-dot" aria-hidden="true" /> {showingResult ? 'RESULT' : 'LIVE'}</span>
          <span className="pill">{board.label}</span>
        </div>
        <div className="tiny muted">
          <span className="exhibition-tag">BOT EXHIBITION</span>
          {' · '}{board.opening ?? 'Irregular'} · Game {board.cyclePosition + 1} of {board.cycleSize} this cycle
        </div>

        {showingResult ? (
          <div className="exhibition-result big" role="status">
            <strong>{resultText}</strong>
            <span className="small soft">{board.termination ?? 'finished'} · next match in {Math.ceil(remainingMs / 1000)}s</span>
          </div>
        ) : (
          <div className="exhibition-status small soft">
            {sans.length ? `${sans[sans.length - 1]} played — ${whiteToMove ? board.white.name : board.black.name} to move` : 'The first move is coming up…'}
          </div>
        )}

        <div className="exhibition-score" data-testid="exhibition-score" aria-label="Move list">
          {rows.length === 0 && <span className="tiny muted">No moves yet.</span>}
          {rows.map((row) => (
            <div className="exhibition-score-row" key={row.number}>
              <span className="exhibition-score-number">{row.number}.</span>
              <span>{row.white}</span>
              <span>{row.black}</span>
            </div>
          ))}
        </div>
      </aside>
    </section>
  );
}
