import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { ChessBoard } from '../features/chess/ChessBoard';
import { clockText, type LiveBoard } from '../features/bots/useExhibitions';

/**
 * One exhibition board.
 *
 * It is a board, not a video: no scrubber, no play button, nothing to seek. The
 * moves come from the server's timeline and are played locally at their own
 * timestamps, the clocks tick from the same timeline, and the only control is
 * "open this match".
 *
 * The board is a spectator surface, so it carries no editing controls — the
 * "Flip board" and "Keyboard mode" row used to sit between the board and the
 * player's clock, which read as a mistake on a phone.
 */

export function ExhibitionBoard({ board, compact = false }: { board: LiveBoard; compact?: boolean }) {
  // The SAN is part of the recording, so no replay is needed to name a move.
  const sanList = useMemo(
    () => board.timeline.slice(0, board.ply).map((move) => move.san).filter(Boolean),
    [board.timeline, board.ply],
  );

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
        {/* The label the brief asks for, in the place a viewer looks for it. */}
        <span className="tiny muted exhibition-tag">BOT EXHIBITION</span>
      </header>

      <div className="exhibition-names">
        <span className="exhibition-name"><span aria-hidden="true">{board.white.avatar}</span> {board.white.name} <span className="tiny muted">L{board.white.level}</span></span>
        <span className={`clock ${whiteToMove && !showingResult ? 'clock-active' : ''}`}>{clockText(board.clockWhiteMs)}</span>
      </div>

      <div className={`exhibition-board ${compact ? 'is-compact' : ''}`} data-ply={board.ply} data-game={board.gameId}>
        <ChessBoard
          fen={board.fen}
          disabled
          lastMove={board.lastMove}
          allowArrows={false}
          showCaption={false}
          showControls={false}
          animationMs={board.animationMs}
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
