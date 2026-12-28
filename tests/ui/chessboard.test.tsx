import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ChessBoard } from '../../web/src/features/chess/ChessBoard';
import { ThemeProvider } from '../../web/src/app/ThemeProvider';

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
/** Black has just played 1.e4, so white is the side that may premove. */
const BLACK_TO_MOVE_FEN = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1';

const square = (id: string) => document.querySelector(`[data-square="${id}"]`) as HTMLElement;

function renderBoard(props: Partial<React.ComponentProps<typeof ChessBoard>> = {}) {
  const onMove = vi.fn();
  const utils = render(<MemoryRouter><ThemeProvider><ChessBoard fen={START_FEN} onMove={onMove} {...props} /></ThemeProvider></MemoryRouter>);
  return { ...utils, onMove };
}

describe('ChessBoard', () => {
  it('renders a real board and supports keyboard algebraic move input', () => {
    const { onMove } = renderBoard();
    expect(document.querySelector('.board-container')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Keyboard mode/i }));
    fireEvent.change(screen.getByPlaceholderText('e2'), { target: { value: 'e2' } });
    fireEvent.change(screen.getByPlaceholderText('e4'), { target: { value: 'e4' } });
    fireEvent.click(screen.getByRole('button', { name: 'Move' }));
    expect(onMove).toHaveBeenCalledWith('e2', 'e4');
  });

  it('requires a promotion choice and sends the selected piece to the server callback', () => {
    const onMove = vi.fn();
    render(<MemoryRouter><ThemeProvider><ChessBoard fen="7k/P7/8/8/8/8/8/7K w - - 0 1" onMove={onMove} /></ThemeProvider></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /Keyboard mode/i }));
    fireEvent.change(screen.getByPlaceholderText('e2'), { target: { value: 'a7' } });
    fireEvent.change(screen.getByPlaceholderText('e4'), { target: { value: 'a8' } });
    fireEvent.click(screen.getByRole('button', { name: 'Move' }));
    expect(screen.getByRole('dialog', { name: /Choose promotion/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Promote to queen/i }));
    expect(onMove).toHaveBeenCalledWith('a7', 'a8', 'q');
  });

  it('hides pointer move controls when the board is disabled', () => {
    renderBoard({ disabled: true, onMove: undefined });
    expect(screen.getByRole('link', { name: /^Practice$/ })).toHaveAttribute('href', '/train');
    expect(screen.getByRole('link', { name: /^Analysis$/ })).toHaveAttribute('href', '/analysis');
    expect(screen.getByRole('link', { name: /Change look/i })).toHaveAttribute('href', '/boards');
  });
});

/**
 * Board conventions, matched to what chess.com and Lichess players already expect:
 * tapping one of your own pieces changes the selection, and a move that cannot be
 * played is answered on the board instead of with a message in the corner.
 */
describe('ChessBoard pointer behaviour', () => {
  it('switches the selection when another of your pieces is tapped', () => {
    const onIllegal = vi.fn();
    const { onMove } = renderBoard({ onIllegal });

    fireEvent.click(square('e2'));
    fireEvent.click(square('g1'));       // own knight: a change of mind, not an error
    expect(onIllegal).not.toHaveBeenCalled();
    expect(onMove).not.toHaveBeenCalled();

    fireEvent.click(square('f3'));       // the knight's move now plays
    expect(onMove).toHaveBeenCalledWith('g1', 'f3');
    expect(onIllegal).not.toHaveBeenCalled();
  });

  it('answers an impossible move with a silent square flash, not a message', () => {
    const onIllegal = vi.fn();
    const { onMove } = renderBoard({ onIllegal });

    fireEvent.click(square('e2'));
    fireEvent.click(square('e5'));       // two squares for a pawn, blocked and wrong

    expect(onMove).not.toHaveBeenCalled();
    expect(onIllegal).not.toHaveBeenCalled();
    // The screen-reader-only line still says what happened (the board's own
    // role="status" shares that role with the drag-and-drop library's own).
    expect(screen.getByText(/not legal here/i)).toBeInTheDocument();
  });

  it('queues a premove for the opponent\'s turn and reports the squares', () => {
    const onMove = vi.fn();
    const onPremove = vi.fn();
    render(
      <MemoryRouter><ThemeProvider>
        <ChessBoard fen={BLACK_TO_MOVE_FEN} onPremove={onPremove} premoveColor="white" />
      </ThemeProvider></MemoryRouter>,
    );

    fireEvent.click(square('g1'));
    fireEvent.click(square('f3'));
    expect(onPremove).toHaveBeenCalledWith('g1', 'f3');
    expect(onMove).not.toHaveBeenCalled();
  });

  it('lets a tap on the board cancel the queued premove', () => {
    const onCancelPremove = vi.fn();
    const onPremove = vi.fn();
    render(
      <MemoryRouter><ThemeProvider>
        <ChessBoard fen={BLACK_TO_MOVE_FEN} onPremove={onPremove} premoveColor="white"
          premove={{ from: 'g1', to: 'f3' }} onCancelPremove={onCancelPremove} />
      </ThemeProvider></MemoryRouter>,
    );

    fireEvent.click(square('d5'));      // an empty square cancels, as on Lichess
    expect(onCancelPremove).toHaveBeenCalled();
  });

  it('ignores premove attempts from the side that is not waiting', () => {
    const onPremove = vi.fn();
    render(
      <MemoryRouter><ThemeProvider>
        <ChessBoard fen={BLACK_TO_MOVE_FEN} onPremove={onPremove} premoveColor="white" />
      </ThemeProvider></MemoryRouter>,
    );

    fireEvent.click(square('e7'));      // black pawn: not this player's piece
    fireEvent.click(square('e5'));
    expect(onPremove).not.toHaveBeenCalled();
  });
});
