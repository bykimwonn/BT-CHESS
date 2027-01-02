import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Chess, type Square } from 'chess.js';
import {
  Chessboard, defaultArrowOptions, defaultPieces,
  type Arrow, type PieceRenderObject, type PieceDropHandlerArgs, type SquareHandlerArgs,
} from 'react-chessboard';
import { BOARD_THEMES, PIECE_THEMES, pieceSrc, usePreferences, type BoardTheme } from '../../app/ThemeProvider';
import { Icon } from '../../components/Icon';

const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
const RANKS = ['1', '2', '3', '4', '5', '6', '7', '8'];
const PIECE_KEYS = ['wP', 'wN', 'wB', 'wR', 'wQ', 'wK', 'bP', 'bN', 'bB', 'bR', 'bQ', 'bK'];

/** Square palettes live with the preference definitions so Settings and the
 * board studio can never drift from what the board draws. */
const BOARD_COLORS: Record<BoardTheme, { light: string; dark: string }> = Object.fromEntries(
  BOARD_THEMES.map((theme) => [theme.id, { light: theme.light, dark: theme.dark }]),
) as Record<BoardTheme, { light: string; dark: string }>;

/** Relative luminance of a `#rrggbb` colour, 0 (black) to 1 (white). */
function luminance(hex: string): number {
  const value = hex.replace('#', '');
  const channels = [0, 2, 4].map((offset) => parseInt(value.slice(offset, offset + 2), 16) / 255);
  const linear = channels.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

/**
 * Corner notation has to be readable on both square colours without ever sitting
 * on top of a piece base. The text is the *opposite* tone at 10px with a soft
 * shadow, and a palette is judged rather than listed, so a new board theme can
 * never ship with an unreadable label.
 */
function notationStyle(background: string): CSSProperties {
  const dark = luminance(background) < 0.45;
  return {
    color: dark ? 'rgba(255,255,255,.62)' : 'rgba(18,26,22,.52)',
    fontSize: 10,
    fontWeight: 600,
    letterSpacing: '.04em',
    textShadow: dark ? '0 1px 1px rgba(0,0,0,.45)' : '0 1px 1px rgba(255,255,255,.6)',
  };
}

/** A post-game move badge drawn in the corner of the square a move landed on. */
export interface MoveBadge {
  symbol: string;
  tone: string;
  /** Accessible description, e.g. "Blunder". */
  label: string;
}

const HIGHLIGHT = 'rgba(255, 240, 120, .62)';
const SELECTED = 'rgba(255, 240, 120, .82)';
const MOVE_DOT = 'radial-gradient(circle, rgba(20, 60, 30, .33) 0 17%, transparent 19%)';
const CAPTURE_RING = 'radial-gradient(circle, transparent 0 61%, rgba(20, 60, 30, .3) 63% 73%, transparent 75%)';
/** A queued premove, drawn the way Lichess draws it: a quiet tint plus a rim. */
const PREMOVE_TINT = 'rgba(120, 132, 255, .34)';
const PREMOVE_RIM = 'inset 0 0 0 3px rgba(120, 132, 255, .8)';
/** A refused move gets one short flash on the square, never a modal or a toast. */
const REJECT_RIM = 'inset 0 0 0 4px rgba(210, 66, 66, .92)';
/** The king in check: a thin ring plus a short outer glow, never a red flood. */
const CHECK_RING = 'inset 0 0 0 3px rgba(255, 92, 92, .9), 0 0 16px rgba(255, 60, 60, .35)';

function pieceName(piece: string | undefined, square: string): string {
  if (!piece) return square;
  const names: Record<string, string> = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
  const colour = piece === piece.toUpperCase() ? 'White' : 'Black';
  return `${square} ${colour} ${names[piece.toLowerCase()] ?? 'piece'}`;
}

const colourOf = (piece: string | undefined): 'white' | 'black' | null =>
  !piece ? null : (piece === piece.toUpperCase() ? 'white' : 'black');

/** chess.js writes `{ type: 'p', color: 'w' }`; react-chessboard writes `'wP'`. */
const colourOfType = (pieceType: string | undefined): 'white' | 'black' | null =>
  !pieceType ? null : (pieceType[0] === 'w' ? 'white' : 'black');

/**
 * Is `from -> to` a move this piece *could* ever make, ignoring every other piece
 * on the board?
 *
 * This is the premove rule chess.com and Lichess both use: a premove is placed
 * against the piece's own geometry, because the opponent's next move is what
 * decides whether it is legal. Any attempt to judge it against the current
 * position would reject the most common premove of all — the recapture of a piece
 * that is not attacked yet.
 */
function premoveShapeOk(piece: string, from: string, to: string, board: Chess): boolean {
  const fromFile = from.charCodeAt(0) - 97;
  const fromRank = Number(from[1]) - 1;
  const toFile = to.charCodeAt(0) - 97;
  const toRank = Number(to[1]) - 1;
  const fileDelta = toFile - fromFile;
  const rankDelta = toRank - fromRank;
  const absFile = Math.abs(fileDelta);
  const absRank = Math.abs(rankDelta);
  const white = piece === piece.toUpperCase();
  switch (piece.toLowerCase()) {
    case 'p': {
      const forward = white ? rankDelta : -rankDelta;
      if (fileDelta === 0) return forward === 1 || forward === 2;
      return absFile === 1 && forward === 1;
    }
    case 'n': return (absFile === 2 && absRank === 1) || (absFile === 1 && absRank === 2);
    case 'b': return absFile === absRank && absFile > 0;
    case 'r': return (fileDelta === 0) !== (rankDelta === 0);
    case 'q': return (fileDelta === 0) !== (rankDelta === 0) || (absFile === absRank && absFile > 0);
    case 'k': {
      // Castling premoves are allowed when the rook is still on its home square,
      // which is what Lichess requires; the castling rights themselves can change
      // with the opponent's move, so they are checked at execution time.
      if (absFile === 2 && rankDelta === 0) {
        const rookSquare = `${fileDelta > 0 ? 'h' : 'a'}${from[1]}`;
        const rook = board.get(rookSquare as Square);
        return rook?.type === 'r' && colourOf(rook.color === 'w' ? 'R' : 'r') === colourOf(piece);
      }
      return absFile <= 1 && absRank <= 1 && (absFile + absRank) > 0;
    }
    default: return false;
  }
}

export interface ChessBoardProps {
  fen: string;
  orientation?: 'white' | 'black';
  onMove?: (from: string, to: string, promotion?: string) => void | Promise<void>;
  /**
   * Only keyboard/manual entry calls this now. Pointer mistakes — a tap on the
   * wrong square, a drop that would be illegal — are answered on the board itself
   * with a short square flash, because a toast for every fumbled tap is noise
   * (chess.com and Lichess both stay silent).
   */
  onIllegal?: (reason: string) => void;
  disabled?: boolean;
  lastMove?: { from: string; to: string } | null;
  legalMoves?: string[];
  arrows?: Arrow[];
  allowArrows?: boolean;
  className?: string;
  /** Hide the line of links under the board (used by the board studio, which has its own). */
  showCaption?: boolean;
  /**
   * Hide the "Flip board" / "Keyboard mode" row. Spectator boards — the bot
   * exhibitions — have nothing to edit, and the controls sat between the board
   * and the player's clock on a phone.
   */
  showControls?: boolean;
  /**
   * Drop the a–h / 1–8 labels. A 104px exhibition board has 13px squares, so a
   * 9px letter in the corner of one is a smudge over a piece; the spectator reads
   * the move list, and the full-size board is one tap away.
   */
  hideCoordinates?: boolean;
  /**
   * Piece animation for this board, in milliseconds. Undefined keeps the
   * player's preference; 0 draws the position with no transition, which is what a
   * catch-up jump wants.
   */
  animationMs?: number;
  /** A move queued for the opponent's turn. Drawn as a tint, never played locally. */
  premove?: { from: string; to: string } | null;
  /** Which colour may premove. Required for premoves to be offered at all. */
  premoveColor?: 'white' | 'black';
  onPremove?: (from: string, to: string, promotion?: string) => void;
  onCancelPremove?: () => void;
  /** True when the move in `lastMove` took a piece: adds the capture pop. */
  lastMoveCaptured?: boolean;
  /**
   * Controlled keyboard mode. A phone hides the control row entirely (typing
   * squares is a desktop affordance), so the page owns the switch and passes it
   * in; left undefined the board keeps its own toggle.
   */
  keyboardMode?: boolean;
  onKeyboardModeChange?: (value: boolean) => void;
  /**
   * Post-game review only. Square → verdict badge (!!, ?, ??) drawn small in the
   * corner, so the board itself explains the review without a second board.
   */
  badges?: Record<string, MoveBadge>;
}

export function ChessBoard({
  fen, orientation = 'white', onMove, onIllegal, disabled = false,
  lastMove, legalMoves, arrows = [], allowArrows = true, className = '', showCaption = true,
  showControls = true, animationMs, hideCoordinates = false,
  premove = null, premoveColor, onPremove, onCancelPremove,
  lastMoveCaptured = false, badges, keyboardMode: keyboardModeProp, onKeyboardModeChange,
}: ChessBoardProps) {
  const prefs = usePreferences();
  const location = useLocation();
  // One id per mounted board. `useId` is stable for the life of the component and
  // unique across boards rendered on the same page (see `boardOptions.id`).
  const boardId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const [selected, setSelected] = useState<string | null>(null);
  const [boardOrientation, setBoardOrientation] = useState<'white' | 'black'>(orientation);
  const [pendingPromotion, setPendingPromotion] = useState<{ from: string; to: string; premove: boolean } | null>(null);
  const [keyboardModeLocal, setKeyboardModeLocal] = useState(false);
  const keyboardMode = keyboardModeProp ?? keyboardModeLocal;
  const setKeyboardMode = (next: boolean | ((value: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(keyboardMode) : next;
    if (keyboardModeProp === undefined) setKeyboardModeLocal(resolved);
    onKeyboardModeChange?.(resolved);
  };
  /** The square of a refused move; cleared after a beat so the flash is momentary. */
  const [rejected, setRejected] = useState<string | null>(null);
  /** Screen-reader-only status line: the accessible counterpart of the flash. */
  const [notice, setNotice] = useState('');
  const rejectTimer = useRef(0);
  // Piece SVGs are warmed here, only on routes that actually draw a board.
  // Preloading all twelve in index.html cost every other page a console warning.
  useEffect(() => {
    if (prefs.pieceTheme === 'staunton') return;
    const warm = PIECE_KEYS.map((key) => {
      const image = new Image();
      image.src = pieceSrc(prefs.pieceTheme, key);
      return image;
    });
    return () => { warm.length = 0; };
  }, [prefs.pieceTheme]);
  const [manualFrom, setManualFrom] = useState('');
  const [manualTo, setManualTo] = useState('');
  const [focusSquare, setFocusSquare] = useState('e2');
  const focusRefs = useRef(new Map<string, HTMLButtonElement>());
  const promotionRef = useRef<HTMLButtonElement>(null);

  // An empty or malformed FEN is a board that has not loaded yet, not a request
  // for an empty board: react-chessboard draws nothing for `position: ''`, which
  // showed up as a blank frame for a frame. Fall back to the starting position.
  const safeFen = fen.includes('/') ? fen : 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const chess = useMemo(() => {
    try { return new Chess(safeFen); } catch { return new Chess(); }
  }, [safeFen]);
  /**
   * The position the board is *drawn* at.
   *
   * react-chessboard animates a position change with a timeout, and it cancels
   * that timeout the moment another position arrives (`useEffect` cleanup). A
   * cancelled animation never commits its final position, so the piece that was
   * captured on the destination square stays drawn underneath the piece that took
   * it — the "two pieces on d4" that was reproduced live on the exhibition board
   * while the playhead skipped.
   *
   * So this component owns a one-position-deep queue: a new FEN waits for the
   * animation already in flight to finish and is then shown. Positions that
   * arrive while one is waiting collapse into the newest, which is exactly what a
   * catch-up should look like — the board lands on the current position instead of
   * flickering through every ply it missed.
   */
  const [shownFen, setShownFen] = useState(safeFen);
  const animationEndsAt = useRef(0);
  /** How long the board takes to animate the move it is currently showing. */
  /** Coordinates in the gutter: on, unless the board is a 104px thumbnail. */
  const showCoords = prefs.showCoordinates && !hideCoordinates;
  const animationMsForBoard = prefs.reducedMotion ? 0
    : animationMs !== undefined ? Math.max(0, animationMs) : (prefs.animations ? 140 : 0);
  useEffect(() => {
    if (safeFen === shownFen) return undefined;
    // Wait out the animation already running, then apply the newest position.
    const wait = Math.max(0, animationEndsAt.current - Date.now()) + 24;
    const timer = window.setTimeout(() => {
      animationEndsAt.current = Date.now() + animationMsForBoard;
      setShownFen(safeFen);
    }, wait);
    return () => window.clearTimeout(timer);
  }, [safeFen, shownFen, animationMsForBoard]);
  const turn = chess.turn();

  const turnColor: 'white' | 'black' = turn === 'w' ? 'white' : 'black';
  const localLegal = useMemo(() => chess.moves({ verbose: true }).map((m) => m.from + m.to + (m.promotion ?? '')), [chess]);
  const allowed = legalMoves?.length ? legalMoves : localLegal;
  const colors = BOARD_COLORS[prefs.boardTheme];
  const premovesEnabled = !!onPremove && !!premoveColor && !disabled;
  /** Whose pieces may be picked up: the side to move, plus the premove side. */
  const pickupColors = useMemo(() => {
    const set = new Set<'white' | 'black'>();
    if (onMove) set.add(turnColor);
    if (premovesEnabled && premoveColor) set.add(premoveColor);
    return set;
  }, [onMove, turnColor, premovesEnabled, premoveColor]);

  // Warm the selected piece set as soon as the board mounts/theme changes so
  // the first board position does not pop in while SVGs are fetched.
  useEffect(() => {
    if (prefs.pieceTheme === 'staunton') return;
    for (const key of PIECE_KEYS) {
      const image = new Image();
      image.src = pieceSrc(prefs.pieceTheme, key);
    }
  }, [prefs.pieceTheme]);

  useEffect(() => { setSelected(null); setPendingPromotion(null); }, [safeFen]);
  // When the board locks — game over, or the side to move is thinking — any
  // selected square and its legal-move dots must go with it. A resign does not
  // change the position, so the fen effect above never fires; without this the
  // dots would outlive the game they belong to.
  useEffect(() => { if (disabled) { setSelected(null); setPendingPromotion(null); } }, [disabled]);
  useEffect(() => setBoardOrientation(orientation), [orientation]);
  useEffect(() => { if (pendingPromotion) promotionRef.current?.focus(); }, [pendingPromotion]);
  useEffect(() => () => window.clearTimeout(rejectTimer.current), []);

  const flashReject = (square: string, reason: string) => {
    setRejected(square);
    setNotice(reason);
    window.clearTimeout(rejectTimer.current);
    rejectTimer.current = window.setTimeout(() => setRejected(null), 420);
  };

  const pieces: PieceRenderObject = useMemo(() => {
    if (prefs.pieceTheme === 'staunton') return defaultPieces;
    return Object.fromEntries(PIECE_KEYS.map((key) => [
      key,
      () => <img className={`piece-image ${prefs.pieceTheme}`} src={pieceSrc(prefs.pieceTheme, key)} alt="" draggable={false} />,
    ])) as PieceRenderObject;
  }, [prefs.pieceTheme]);

  const squareStyles = useMemo(() => {
    const styles: Record<string, CSSProperties> = {};
    if (lastMove) {
      styles[lastMove.from] = { backgroundColor: HIGHLIGHT };
      styles[lastMove.to] = { backgroundColor: HIGHLIGHT };
      // A capture lands with a short pop on the square that received the piece.
      if (lastMoveCaptured && !prefs.reducedMotion && !chess.isCheckmate()) {
        styles[lastMove.to] = { ...styles[lastMove.to], animation: 'capture-pop 210ms ease-out 1 both' };
      }
    }
    if (prefs.showLegalMoves && selected) {
      for (const move of allowed) {
        if (move.startsWith(selected) && move.length >= 4) {
          const target = move.slice(2, 4);
          // A ring marks a capture, a dot marks a quiet move - the convention
          // every chess.com and Lichess player already knows.
          styles[target] = {
            ...(styles[target] ?? {}),
            background: chess.get(target as Square) ? CAPTURE_RING : MOVE_DOT,
          };
        }
      }
    }
    if (selected) styles[selected] = { ...(styles[selected] ?? {}), backgroundColor: SELECTED };
    if (premove) {
      styles[premove.from] = { ...(styles[premove.from] ?? {}), backgroundColor: PREMOVE_TINT };
      styles[premove.to] = { ...(styles[premove.to] ?? {}), backgroundColor: PREMOVE_TINT, boxShadow: PREMOVE_RIM };
    }
    if (rejected) styles[rejected] = { ...(styles[rejected] ?? {}), boxShadow: REJECT_RIM };
    if (chess.isCheck()) {
      const king = chess.board().flat().find((p) => p?.type === 'k' && p.color === chess.turn());
      if (king) {
        // A ring rather than a red wash: the square still reads as a square, and
        // the glow stays subtle enough to live on the board during a whole game.
        styles[king.square] = {
          ...(styles[king.square] ?? {}),
          background: 'radial-gradient(circle, rgba(255, 66, 66, .55) 0 24%, rgba(255, 40, 40, .28) 44%, transparent 76%)',
          boxShadow: CHECK_RING,
          // Two soft pulses and then still: a permanent animation next to the
          // clock is exactly the thing that makes a phone battery cry.
          animation: prefs.reducedMotion ? undefined : 'check-pulse 1.6s ease-out 2 both',
        };
      }
    }
    // Checkmate: for one beat the mating move and the trapped king glow, so the
    // final position explains itself before the result card is read.
    if (chess.isCheckmate()) {
      const king = chess.board().flat().find((p) => p?.type === 'k' && p.color === chess.turn());
      if (king && !prefs.reducedMotion) {
        styles[king.square] = { ...(styles[king.square] ?? {}), animation: 'mate-king-glow 1.5s ease-out 1 both' };
      }
      if (lastMove && !prefs.reducedMotion) {
        styles[lastMove.to] = {
          ...(styles[lastMove.to] ?? {}),
          animation: 'mate-square-glow 1.5s ease-out 1 both',
        };
      }
    }
    return styles;
  }, [lastMove, lastMoveCaptured, selected, allowed, chess, prefs.showLegalMoves, premove, rejected, prefs.reducedMotion]);

  const isLegalPair = (from: string, to: string): boolean =>
    allowed.some((move) => move.startsWith(`${from}${to}`)) ||
    chess.moves({ square: from as Square, verbose: true }).some((m) => m.to === to);

  const needsPromotion = (from: string, to: string): boolean =>
    chess.get(from as Square)?.type === 'p' && (to.endsWith('8') || to.endsWith('1'));

  const attemptMove = (from: string, to: string): boolean => {
    if (disabled || !onMove) return false;
    if (!isLegalPair(from, to)) {
      flashReject(to, 'That move is not legal here.');
      return false;
    }
    if (needsPromotion(from, to)) {
      setPendingPromotion({ from, to, premove: false });
      return true;
    }
    setSelected(null);
    void onMove(from, to);
    return true;
  };

  /** Queue a premove for the opponent's turn, or refuse the shape outright. */
  const attemptPremove = (from: string, to: string): boolean => {
    if (!premovesEnabled || !onPremove || !premoveColor) return false;
    const piece = chess.get(from as Square);
    if (!piece || (piece.color === 'w' ? 'white' : 'black') !== premoveColor) return false;
    if (!premoveShapeOk(piece.color === 'w' ? piece.type.toUpperCase() : piece.type, from, to, chess)) {
      flashReject(to, 'That piece cannot reach that square.');
      return false;
    }
    if (piece.type === 'p' && (to.endsWith('8') || to.endsWith('1'))) {
      setPendingPromotion({ from, to, premove: true });
      setSelected(null);
      return true;
    }
    setSelected(null);
    onPremove(from, to);
    return true;
  };

  const finishPromotion = (promotion: string) => {
    if (!pendingPromotion) return;
    if (pendingPromotion.premove) onPremove?.(pendingPromotion.from, pendingPromotion.to, promotion);
    else void onMove?.(pendingPromotion.from, pendingPromotion.to, promotion);
    setPendingPromotion(null);
    setSelected(null);
  };

  const onSquareClick = ({ square, piece }: SquareHandlerArgs) => {
    if (disabled || keyboardMode) return;
    if (!onMove && !premovesEnabled) return;

    // A tap anywhere cancels a queued premove, exactly as Lichess behaves; the
    // tap that starts a new premove replaces it instead.
    if (premove && onCancelPremove && (!piece || square === premove.from)) {
      onCancelPremove();
      setSelected(null);
      return;
    }

    const clicked = colourOfType(piece?.pieceType);

    if (!selected) {
      if (clicked && pickupColors.has(clicked)) { setSelected(square); setNotice(pieceName(piece?.pieceType?.slice(1), square)); }
      return;
    }
    if (selected === square) { setSelected(null); return; }

    const held = chess.get(selected as Square);
    // Tapping one of your own pieces switches the selection. It is never an
    // error: chess.com and Lichess both treat it as "I changed my mind".
    if (clicked && held && (held.color === 'w' ? 'white' : 'black') === clicked) {
      setSelected(square);
      return;
    }

    const heldColor: 'white' | 'black' | null = held ? (held.color === 'w' ? 'white' : 'black') : null;
    if (heldColor && heldColor === turnColor && onMove) {
      if (!attemptMove(selected, square)) setSelected(null);
      return;
    }
    if (heldColor && heldColor === premoveColor) {
      if (!attemptPremove(selected, square)) setSelected(null);
      return;
    }
    setSelected(null);
  };

  const boardOptions = useMemo(() => ({
    // react-chessboard finds its own squares with `document.getElementById`. Two
    // boards on one page — the lobby's live card beside a hero board, three
    // exhibition boards on the wide screen — must not share an id, or a piece can
    // be dropped into the wrong board's square.
    id: `unichess-${boardId}`,
    position: shownFen,
    boardOrientation,
    pieces,
    boardStyle: { borderRadius: '4px', boxShadow: '0 18px 40px rgba(0,0,0,.28)', overflow: 'hidden' },
    darkSquareStyle: { backgroundColor: colors.dark },
    lightSquareStyle: { backgroundColor: colors.light },
    dropSquareStyle: { boxShadow: 'inset 0 0 0 5px rgba(255,255,255,.72)' },
    squareStyles,
    // Coordinates are drawn by this component in a gutter outside the squares,
    // not inside them: see `showCoords` below.
    showNotation: false,
    darkSquareNotationStyle: notationStyle(colors.dark),
    lightSquareNotationStyle: notationStyle(colors.light),
    // The file letters sit in the bottom-right corner of every square, which is
    // exactly where a white pawn's or rook's base is on rank 1. Nine pixels, tucked
    // two pixels in from the edge and pushed to the corner, keeps the label clear of
    // the piece base (the pieces themselves are inset by 4% in `app.css`).
    alphaNotationStyle: { fontSize: 9, fontWeight: 800, lineHeight: 1, right: 3, bottom: 2, letterSpacing: '.02em' },
    numericNotationStyle: { fontSize: 9, fontWeight: 800, lineHeight: 1, left: 3, top: 2 },
    arrowOptions: {
      ...defaultArrowOptions,
      colors: { ...defaultArrowOptions.colors, default: '#f2b134', shift: '#7fd1c1', ctrl: '#e8834a', alt: '#9b8cf0', meta: '#7fd1c1' },
      color: '#f2b134',
      arrowWidthDenominator: 11,
      arrowLengthReducerDenominator: 9,
      opacity: 0.86,
    },
    // A board that plays itself supplies its own duration (shortened when the
    // next move is close, 0 when it is catching up after a stall).
    showAnimations: prefs.reducedMotion ? false : animationMs !== undefined ? animationMs > 0 : prefs.animations,
    // 140 ms reads as "instant but physical"; 180 ms started to feel like lag on
    // a fast blitz game.
    animationDurationInMs: prefs.reducedMotion ? 0 : (animationMs ?? 140),
    allowDragging: !disabled && !keyboardMode && (!!onMove || premovesEnabled),
    allowDragOffBoard: false,
    allowDrawingArrows: allowArrows && !disabled,
    arrows,
    clearArrowsOnClick: false,
    clearArrowsOnPositionChange: true,
    canDragPiece: ({ piece }: { piece: { pieceType?: string } }) => {
      if (disabled || !piece.pieceType) return false;
      const colour = colourOfType(piece.pieceType);
      return !!colour && pickupColors.has(colour);
    },
    onSquareClick,
    onPieceDrop: ({ sourceSquare, targetSquare }: PieceDropHandlerArgs) => {
      if (!targetSquare || disabled) return false;
      const piece = chess.get(sourceSquare as Square);
      const colour: 'white' | 'black' | null = piece ? (piece.color === 'w' ? 'white' : 'black') : null;
      if (colour && colour === turnColor && onMove) return attemptMove(sourceSquare, targetSquare);
      if (colour && colour === premoveColor) return attemptPremove(sourceSquare, targetSquare);
      return false;
    },
  }), [shownFen, boardId, boardOrientation, pieces, colors, squareStyles, prefs.showCoordinates, hideCoordinates, prefs.animations, prefs.reducedMotion, prefs.boardTheme,
    disabled, keyboardMode, onMove, arrows, allowArrows, selected, turn, pickupColors, premoveColor, premovesEnabled, premove, onPremove, onCancelPremove, animationMs]); // eslint-disable-line react-hooks/exhaustive-deps

  const orderedSquares = useMemo(() => {
    const files = boardOrientation === 'white' ? FILES : [...FILES].reverse();
    const ranks = boardOrientation === 'white' ? [...RANKS].reverse() : RANKS;
    return ranks.flatMap((rank) => files.map((file) => `${file}${rank}`));
  }, [boardOrientation]);

  const onKeyboardSquare = (event: KeyboardEvent<HTMLButtonElement>, square: string) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (!selected) { setSelected(square); setManualFrom(square); }
      else if (selected === square) setSelected(null);
      else { setManualTo(square); attemptMove(selected, square); }
      return;
    }
    const index = orderedSquares.indexOf(square);
    let next = index;
    if (event.key === 'ArrowRight') next = Math.min(index + 1, orderedSquares.length - 1);
    else if (event.key === 'ArrowLeft') next = Math.max(index - 1, 0);
    else if (event.key === 'ArrowDown') next = Math.min(index + 8, orderedSquares.length - 1);
    else if (event.key === 'ArrowUp') next = Math.max(index - 8, 0);
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = orderedSquares.length - 1;
    else return;
    event.preventDefault();
    const target = orderedSquares[next];
    setFocusSquare(target);
    focusRefs.current.get(target)?.focus();
  };

  const submitManualMove = () => {
    const from = manualFrom.trim().toLowerCase();
    const to = manualTo.trim().toLowerCase();
    if (!/^[a-h][1-8]$/.test(from) || !/^[a-h][1-8]$/.test(to)) {
      // Typed input is the one case that still asks for an explicit message:
      // there is no square to flash.
      onIllegal?.('Enter squares such as e2 and e4.');
      setNotice('Enter squares such as e2 and e4.');
      return;
    }
    attemptMove(from, to);
    setManualTo('');
  };

  return (
    <div className={`board-shell ${className}`}>
      <div className={`board-frame ${badges && Object.keys(badges).length ? 'has-badges' : ''} ${showCoords ? 'with-coords' : ''}`}>
        <div className="board-container">
          <Chessboard options={boardOptions} />
        </div>
        {showCoords && (
          <>
            {/* The labels live *outside* the squares, in a 13px gutter, so a piece
                never sits on top of one. react-chessboard draws them inside the
                square corner, where the base of a rook on rank 1 covers them. */}
            <div className="board-coords ranks" aria-hidden="true">
              {/* White at the bottom: rank 8 on the top row, rank 1 on the bottom. */}
              {(boardOrientation === 'white' ? [...RANKS].reverse() : RANKS).map((rank) => <span key={rank}>{rank}</span>)}
            </div>
            <div className="board-coords files" aria-hidden="true">
              {(boardOrientation === 'white' ? FILES : [...FILES].reverse()).map((file) => <span key={file}>{file}</span>)}
            </div>
          </>
        )}
        {badges && Object.keys(badges).length > 0 && (
          <div className="board-badges" aria-hidden="true">
            {Object.entries(badges).map(([square, badge]) => {
              const files = boardOrientation === 'white' ? FILES : [...FILES].reverse();
              const ranks = boardOrientation === 'white' ? [...RANKS].reverse() : RANKS;
              const file = files.indexOf(square[0]);
              const rank = ranks.indexOf(square[1]);
              if (file < 0 || rank < 0) return null;
              return (
                <span key={square} className="board-badge" data-tone={badge.symbol} title={badge.label}
                  style={{
                    left: `${(file + 1) * 12.5}%`, top: `${rank * 12.5}%`,
                    color: badge.tone, borderColor: badge.tone,
                  }}>{badge.symbol}</span>
              );
            })}
          </div>
        )}
        {pendingPromotion && (
          <div className="promotion-overlay" role="presentation">
            <div className="promotion-dialog" role="dialog" aria-modal="true" aria-labelledby="promotion-title">
              <strong id="promotion-title">{pendingPromotion.premove ? 'Promote the premove' : 'Choose promotion'}</strong>
              <div className="promotion-options">
                {(['q', 'r', 'b', 'n'] as const).map((piece, index) => (
                  <button key={piece} ref={index === 0 ? promotionRef : undefined}
                    className={`promotion-option ${index % 2 === 0 ? 'light' : 'dark'}`}
                    onClick={() => finishPromotion(piece)}
                    aria-label={`Promote to ${({ q: 'queen', r: 'rook', b: 'bishop', n: 'knight' })[piece]}`}>
                    {prefs.pieceTheme === 'staunton'
                      ? <span className="promotion-vector" aria-hidden="true">{({ q: '♕', r: '♖', b: '♗', n: '♘' })[piece]}</span>
                      : <img className={`piece-image ${prefs.pieceTheme}`} src={pieceSrc(prefs.pieceTheme, `${turn === 'w' ? 'w' : 'b'}${piece.toUpperCase()}`)} alt="" draggable={false} />}
                  </button>
                ))}
              </div>
              <button className="btn btn-ghost btn-sm" style={{ marginTop: '.6rem' }} onClick={() => setPendingPromotion(null)}>Cancel</button>
            </div>
          </div>
        )}
      </div>

      {/* Sighted players get a square flash; this line carries the same news to
          screen readers without putting a toast in front of the board. */}
      <p className="sr-only" role="status" aria-live="polite">{notice}</p>

      {showControls && <div className="board-actions" aria-label="Board controls">
        <button className="btn btn-sm" onClick={() => setBoardOrientation((v) => v === 'white' ? 'black' : 'white')}>
          <Icon name="board" size={16} /> Flip board
        </button>
        <button className="btn btn-sm" aria-pressed={keyboardMode} onClick={() => setKeyboardMode((v) => !v)}>
          <Icon name="board" size={16} /> Keyboard mode
        </button>
        {keyboardMode && <span className="pill pill-teal">Arrow keys navigate · Enter selects</span>}
      </div>}

      {keyboardMode && (
        <div className="row-wrap board-keyboard keyboard-move-entry" role="group" aria-label="Keyboard move entry" style={{ marginTop: '.75rem' }}>
          <label className="sr-only" htmlFor="move-from">From square</label>
          <input id="move-from" className="input" style={{ width: 90 }} placeholder="e2" value={manualFrom}
            onChange={(e) => setManualFrom(e.target.value)} maxLength={2} autoComplete="off" />
          <span aria-hidden="true">→</span>
          <label className="sr-only" htmlFor="move-to">To square</label>
          <input id="move-to" className="input" style={{ width: 90 }} placeholder="e4" value={manualTo}
            onChange={(e) => setManualTo(e.target.value)} maxLength={2} autoComplete="off"
            onKeyDown={(e) => { if (e.key === 'Enter') submitManualMove(); }} />
          <button className="btn btn-sm" onClick={submitManualMove} disabled={disabled || !onMove}>Move</button>
          <span className="small muted">Type from/to squares; the main board remains the only board.</span>
        </div>
      )}

      {showCaption && <div className="board-caption">
        <span>{prefs.showCoordinates ? 'Coordinates visible' : 'Coordinates hidden'} · {(PIECE_THEMES.find((theme) => theme.id === prefs.pieceTheme) ?? PIECE_THEMES[0]).label} pieces</span>
        <span><Link to="/train">Practice</Link> · {location.pathname !== '/analysis' && <><Link to="/analysis">Analysis</Link> · </>}<Link to="/boards">Change look</Link></span>
      </div>}
    </div>
  );
}
