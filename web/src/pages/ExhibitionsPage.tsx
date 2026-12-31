import { useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Chess } from 'chess.js';
import { EXHIBITION_CONTROLS, type ExhibitionTimeControl } from '@shared/exhibitions';
import { PageHeader } from '../components/PageHeader';
import { ChessBoard } from '../features/chess/ChessBoard';
import { ExhibitionBoard } from '../components/ExhibitionBoard';
import { clockText, useExhibitions, type LiveBoard } from '../features/bots/useExhibitions';

/**
 * The exhibition hall: three bot matches, running on the server's schedule.
 *
 * There is deliberately nothing to press. No play, no pause, no seek bar — the
 * board shows what has happened so far, the clocks tick from the server's anchor
 * time, and when a match ends the result is shown briefly and the next one takes
 * the board. Everyone watching sees the same thing.
 */

export function ExhibitionsPage() {
  const [params, setParams] = useSearchParams();
  const requested = params.get('board') as ExhibitionTimeControl | null;
  const focus: ExhibitionTimeControl = requested && EXHIBITION_CONTROLS.includes(requested) ? requested : 'blitz';
  const { boards, pool, loading, error, refresh } = useExhibitions(true);

  const board = boards.find((entry) => entry.timeControl === focus) ?? boards[0] ?? null;

  return (
    <div className="container">
      <PageHeader
        eyebrow="Live now"
        title="Bot exhibitions"
        description="Three bot matches, running all day. Every board is a bot exhibition — not a human game — and everyone watching sees the same position and the same clocks."
      />

      <div className="segmented exhibition-tabs" role="group" aria-label="Choose a board">
        {EXHIBITION_CONTROLS.map((control) => (
          <button
            key={control}
            type="button"
            aria-pressed={focus === control}
            onClick={() => setParams({ board: control }, { replace: true })}
          >
            {control === 'bullet' ? 'Bullet 1+0' : control === 'blitz' ? 'Blitz 3+2' : 'Rapid 10+0'}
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

      <div className="exhibition-grid">
        {boards.map((entry) => <ExhibitionBoard key={entry.timeControl} board={entry} compact />)}
      </div>

      <p className="tiny muted">
        Games are pre-played by developer tooling and replayed here on a shared schedule
        {Object.keys(pool).length ? ` (${Object.values(pool).reduce((sum, value) => sum + value, 0)} games in the pool)` : ''}.
        A game cannot repeat until every game in its pool has been shown.
      </p>
    </div>
  );
}

function FocusedBoard({ board }: { board: LiveBoard }) {
  const sans = useMemo(() => {
    const chess = new Chess();
    const list: string[] = [];
    for (const move of board.moves) {
      try {
        list.push(chess.move({
          from: move.uci.slice(0, 2),
          to: move.uci.slice(2, 4),
          promotion: move.uci.length > 4 ? move.uci[4] : undefined,
        }).san);
      } catch { break; }
    }
    return list;
  }, [board.moves]);

  const whiteToMove = board.turn === 'white';
  const showingResult = board.phase === 'result';
  const remainingMs = Math.max(0, board.nextStartsAt - board.serverNow);
  const resultText = board.result === 'draw'
    ? 'Draw'
    : board.result === 'white' ? `${board.white.name} wins` : `${board.black.name} wins`;

  return (
    <section className="card exhibition-focus" data-testid="exhibition-focus">
      <div className="spread" style={{ flexWrap: 'wrap', gap: '.5rem' }}>
        <div className="row" style={{ gap: '.5rem' }}>
          <span className="live-pill"><span className="live-dot" /> LIVE</span>
          <span className="pill">{board.label}</span>
          <span className="tiny muted">Bot exhibition · {board.opening ?? 'Irregular'}</span>
        </div>
        <span className="tiny muted">Game {board.cyclePosition + 1} of {board.cycleSize} this cycle</span>
      </div>

      <div className="exhibition-players">
        <div className="exhibition-player">
          <span className="avatar" aria-hidden="true">{board.white.avatar}</span>
          <div><strong>{board.white.name}</strong><div className="tiny muted">Level {board.white.level} bot</div></div>
          <span className={`clock clock-lg ${whiteToMove && !showingResult ? 'clock-active' : ''}`}>{clockText(board.clockWhiteMs)}</span>
        </div>
        <div className="exhibition-player">
          <span className="avatar" aria-hidden="true">{board.black.avatar}</span>
          <div><strong>{board.black.name}</strong><div className="tiny muted">Level {board.black.level} bot</div></div>
          <span className={`clock clock-lg ${!whiteToMove && !showingResult ? 'clock-active' : ''}`}>{clockText(board.clockBlackMs)}</span>
        </div>
      </div>

      <div className="exhibition-focus-board">
        <ChessBoard fen={board.fen} disabled lastMove={board.lastMove} allowArrows={false} showCaption={false} />
      </div>

      {showingResult ? (
        <div className="exhibition-result big" role="status">
          <strong>{resultText}</strong>
          <span className="small soft">{board.termination ?? 'finished'} · next match in {Math.ceil(remainingMs / 1000)}s</span>
        </div>
      ) : (
        <p className="exhibition-moves small soft">
          {sans.length ? sans.slice(-12).join(' ') : 'The first move is coming up…'}
        </p>
      )}
    </section>
  );
}
