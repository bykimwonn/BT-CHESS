import { useMemo } from 'react';
import { Chess } from 'chess.js';
import { Link } from 'react-router-dom';
import { ChessBoard } from '../features/chess/ChessBoard';
import { clockText, type LiveBoard } from '../features/bots/useExhibitions';

/**
 * One exhibition board.
 *
 * It is a board, not a video: no scrubber, no play button, nothing to seek. The
 * position comes from the server's schedule, the clocks tick locally from the
 * server's anchor, and the only control is "open this match".
 */

export function ExhibitionBoard({ board, compact = false }: { board: LiveBoard; compact?: boolean }) {
  const sanList = useMemo(() => {
    const chess = new Chess();
    const list: string[] = [];
    for (const move of board.moves) {
      try {
        const played = chess.move({
          from: move.uci.slice(0, 2),
          to: move.uci.slice(2, 4),
          promotion: move.uci.length > 4 ? move.uci[4] : undefined,
        });
        list.push(played.san);
      } catch { break; }
    }
    return list;
  }, [board.moves]);

  const whiteToMove = board.turn === 'white';
  const showingResult = board.phase === 'result';
  const resultText = board.result === 'draw'
    ? 'Draw'
    : board.result === 'white' ? `${board.white.name} won` : `${board.black.name} won`;

  return (
    <section className="card exhibition-card" data-testid={`exhibition-${board.timeControl}`}>
      <header className="exhibition-head">
        <span className="live-pill"><span className="live-dot" aria-hidden="true" /> {showingResult ? 'RESULT' : 'LIVE'}</span>
        <span className="pill">{board.label}</span>
        <span className="tiny muted">Bot exhibition</span>
      </header>

      <div className="exhibition-names">
        <span className="exhibition-name"><span aria-hidden="true">{board.white.avatar}</span> {board.white.name} <span className="tiny muted">L{board.white.level}</span></span>
        <span className={`clock ${whiteToMove && !showingResult ? 'clock-active' : ''}`}>{clockText(board.clockWhiteMs)}</span>
      </div>

      <div className={`exhibition-board ${compact ? 'is-compact' : ''}`}>
        <ChessBoard
          fen={board.fen}
          disabled
          lastMove={board.lastMove}
          allowArrows={false}
          showCaption={false}
          orientation="white"
        />
      </div>

      <div className="exhibition-names">
        <span className="exhibition-name"><span aria-hidden="true">{board.black.avatar}</span> {board.black.name} <span className="tiny muted">L{board.black.level}</span></span>
        <span className={`clock ${!whiteToMove && !showingResult ? 'clock-active' : ''}`}>{clockText(board.clockBlackMs)}</span>
      </div>

      {showingResult ? (
        <div className="exhibition-result" role="status">
          <strong>{resultText}</strong>
          <span className="tiny muted">{board.termination ?? 'finished'} · next match starts shortly</span>
        </div>
      ) : (
        <p className="exhibition-moves tiny muted">
          {sanList.length ? sanList.slice(-8).join(' ') : 'Waiting for the first move…'}
        </p>
      )}

      <Link className="btn btn-sm btn-ghost exhibition-open" to={`/exhibitions?board=${board.timeControl}`}>
        Watch this match
      </Link>
    </section>
  );
}
