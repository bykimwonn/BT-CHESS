import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { ChessBoard } from '../features/chess/ChessBoard';
import { clockText, type LiveBoard } from '../features/bots/useExhibitions';

/**
 * One exhibition board, as a horizontal strip.
 *
 * It is a board, not a video: no scrubber, no play button, nothing to seek. The
 * moves come from the server's timeline and are played locally at their own
 * timestamps, the clocks tick from the same timeline, and the only control is
 * "open this match" — which is the whole card, because on a 390px screen a
 * separate "Watch this match" button is 40px of chrome for the same tap.
 *
 * The board is a spectator surface, so it carries no editing controls: "Flip
 * board" and "Keyboard mode" belong to the player's own board, not this one.
 **/
export function ExhibitionBoard({ board }: { board: LiveBoard }) {
  // SAN is part of the recording, so no replay is needed to name a move.
  const sanList = useMemo(
    () => board.timeline.slice(0, board.ply).map((move) => move.san).filter(Boolean),
    [board.timeline, board.ply],
  );

  const whiteToMove = board.turn === 'white';
  const showingResult = board.phase === 'result';
  const resultText = board.result === 'draw'
    ? 'Draw'
    : board.result === 'white' ? `${board.white.name} won` : `${board.black.name} won`;

  const nameRow = (seat: LiveBoard['white'], clockMs: number, active: boolean) => (
    <div className="exhibition-names">
      <span className="exhibition-name">
        <span aria-hidden="true">{seat.avatar}</span> {seat.name} <span className="tiny muted">L{seat.level}</span>
      </span>
      <span className={`clock ${active && !showingResult ? 'clock-active' : ''}`}>{clockText(clockMs)}</span>
    </div>
  );

  return (
    <Link
      className="exhibition-card exhibition-strip"
      to={`/exhibitions?board=${board.timeControl}`}
      aria-label={`Watch ${board.white.name} versus ${board.black.name}, bot exhibition ${board.label}`}
      data-testid={`exhibition-${board.timeControl}`}
    >
      <div className="exhibition-board is-compact" data-ply={board.ply} data-game={board.gameId} data-phase={board.phase}>
        <ChessBoard
          fen={board.fen}
          disabled
          lastMove={board.lastMove}
          allowArrows={false}
          showCaption={false}
          showControls={false}
          hideCoordinates
          animationMs={board.animationMs}
          orientation="white"
        />
      </div>
      <div className="exhibition-strip-body">
        <div className="exhibition-strip-head">
          <span className="live-pill"><span className="live-dot" aria-hidden="true" /> {showingResult ? 'RESULT' : 'LIVE'}</span>
          <span className="exhibition-strip-label">Bot exhibition · {board.label}</span>
        </div>
        {nameRow(board.white, board.clockWhiteMs, whiteToMove)}
        {nameRow(board.black, board.clockBlackMs, !whiteToMove)}
        <p className="exhibition-moves tiny muted">
          {showingResult
            ? `${resultText} · next match shortly`
            : sanList.length ? sanList.slice(-4).join(' ') : 'Waiting for the first move…'}
        </p>
      </div>
    </Link>
  );
}
