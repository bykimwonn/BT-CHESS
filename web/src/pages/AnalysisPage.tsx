import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Chess, type Square } from 'chess.js';
import type { Arrow } from 'react-chessboard';
import { ChessBoard } from '../features/chess/ChessBoard';
import { EnginePanel, type EngineResultView } from '../features/engine/EnginePanel';
import { BOARD_THEMES, PIECE_THEMES, usePreferences } from '../app/ThemeProvider';
import { apiUrl, errorMessage } from '../lib/api';
import { playSound } from '../lib/sounds';
import { useToast } from '../app/ToastProvider';
import { BoardToolbar } from '../components/PageHeader';
import { Icon } from '../components/Icon';
import { ReportGame } from '../components/ReportGame';
import {
  buildGameReport, formatCounts, invertScore, isSacrifice, materialBalance, VERDICT_META,
  type AnalysedPly, type GameReport,
} from '@shared/analysis';

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const MISTAKE_VERDICTS = new Set(['inaccuracy', 'mistake', 'blunder']);
/**
 * Which verdicts earn a badge on the square the move landed on. The quiet middle
 * grades (excellent, good) deliberately earn none: a board covered in ticks is
 * noise, and the review list below already carries the full detail.
 */
const BADGE_VERDICTS = new Set(['brilliant', 'great', 'best', 'inaccuracy', 'mistake', 'blunder']);

interface HistoryEntry extends EngineResultView { at: string; ply: number }

type PanelTab = 'review' | 'engine' | 'io' | 'board';

/**
 * The positions the retry loop walks: rated inaccuracies, mistakes and blunders
 * by one side, in move order, each with the engine's actual best move. A move
 * without a recorded engine best can never be part of the loop.
 */
export function mistakeTargets(moves: GameReport['moves'], side: 'white' | 'black') {
  return moves.filter((move) => move.moverIsWhite === (side === 'white') && MISTAKE_VERDICTS.has(move.verdict) && move.bestMove);
}

const PANEL_TABS: Array<{ id: PanelTab; label: string }> = [
  { id: 'review', label: 'Review' },
  { id: 'engine', label: 'Engine' },
  { id: 'io', label: 'Import / Export' },
  { id: 'board', label: 'Board' },
];

function replay(baseFen: string, moves: string[], ply: number) {
  const chess = new Chess();
  try { if (baseFen !== START_FEN) chess.load(baseFen); } catch { /* caller validates */ }
  const sans: string[] = [];
  for (const uci of moves.slice(0, ply)) {
    const move = chess.move({ from: uci.slice(0, 2) as Square, to: uci.slice(2, 4) as Square, promotion: uci[4] });
    if (!move) break;
    sans.push(move.san);
  }
  return { chess, fen: chess.fen(), sans };
}

/**
 * Build the game report from the positions the engine has actually evaluated.
 * A move is only judged when there is a real score on both sides of it; the rest
 * stay unrated rather than being filled in with a guess.
 */
function reportFromHistory(
  history: HistoryEntry[],
  moves: string[],
  sans: string[],
  whiteStarts: boolean,
  balanceAt: (ply: number) => number,
): { report: GameReport; plies: AnalysedPly[] } {
  const byPly = new Map<number, HistoryEntry>();
  for (const entry of history) if (!byPly.has(entry.ply)) byPly.set(entry.ply, entry);
  const plies: AnalysedPly[] = [];
  for (let index = 0; index < sans.length; index += 1) {
    const before = byPly.get(index);
    const after = byPly.get(index + 1);
    if (!before || !after) continue;
    if (before.scoreCp === null && before.mate === null) continue;
    if (after.scoreCp === null && after.mate === null) continue;
    const moverIsWhite = index % 2 === 0 ? whiteStarts : !whiteStarts;
    const playedUci = moves[index] ?? '';
    const beforeWin = { cp: before.scoreCp, mate: before.mate };
    const afterWin = invertScore({ cp: after.scoreCp, mate: after.mate });
    const sacrifice = isSacrifice(balanceAt(index), balanceAt(index + 1), moverIsWhite);
    plies.push({
      ply: index + 1,
      san: sans[index] ?? playedUci,
      moverIsWhite,
      before: beforeWin,
      after: afterWin,
      playedBest: Boolean(before.bestMove && playedUci && before.bestMove === playedUci),
      sacrifice,
      bestMove: before.bestMove,
    });
  }
  return { report: buildGameReport(plies), plies };
}

function SideSummary({ label, side }: { label: string; side: GameReport['white'] }) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value" style={{ fontSize: '1.15rem' }}>{side.moves ? `${side.accuracy}%` : '—'}</div>
      <div className="stat-foot">
        accuracy · {side.moves ? `ACPL ${side.acpl}` : 'no rated moves'}
        {side.moves > 0 && ` · win ${side.winRate}%`}
        {side.performanceRating !== null && ` · est. ${side.performanceRating}`}
      </div>
    </div>
  );
}

interface GraphPoint { ply: number; score: number; label: string }

/**
 * The evaluation graph is one engine result per ply. Clicking a point (or
 * pressing Enter on it) jumps the board to that ply, which is why the points are
 * focusable buttons rather than decoration.
 */
function EvalGraph({ points, onJump, currentPly }: { points: GraphPoint[]; onJump: (ply: number) => void; currentPly: number }) {
  if (points.length < 2) return <div className="rating-chart" style={{ display: 'grid', placeItems: 'center', textAlign: 'center' }}><span className="small muted">Rate at least two positions to draw a real evaluation graph.</span></div>;
  const width = 600, height = 150;
  const coords = points.map((point, index) => {
    const clamped = Math.max(-1000, Math.min(1000, point.score));
    return `${(index / Math.max(1, points.length - 1)) * width},${height / 2 - (clamped / 1000) * (height / 2 - 10)}`;
  });
  return (
    <svg className="rating-chart" viewBox={`0 0 ${width} ${height}`} role="group" aria-label="Evaluation graph; activate a point to jump to that move">
      <line x1="0" y1={height / 2} x2={width} y2={height / 2} stroke="var(--border)" />
      <polyline points={coords.join(' ')} fill="none" stroke="var(--accent)" strokeWidth="3" strokeLinejoin="round" />
      {points.map((point, index) => {
        const [x, y] = coords[index].split(',');
        return <circle key={`${point.ply}-${index}`} cx={x} cy={y} r={point.ply === currentPly ? 5 : 3.5}
          fill={point.ply === currentPly ? 'var(--accent)' : 'var(--teal)'} stroke="var(--surface)" strokeWidth="1"
          role="button" tabIndex={0} style={{ cursor: 'pointer' }}
          aria-label={`Jump to ply ${point.ply}, ${point.label}`}
          onClick={() => onJump(point.ply)}
          onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onJump(point.ply); } }}
        ><title>Ply {point.ply} · {point.label}</title></circle>;
      })}
    </svg>
  );
}

export function AnalysisPage() {
  const [params] = useSearchParams();
  const prefs = usePreferences();
  const toast = useToast();
  const initialFen = params.get('fen');
  const [baseFen, setBaseFen] = useState(() => {
    if (!initialFen) return START_FEN;
    try { new Chess(initialFen); return initialFen; } catch { return START_FEN; }
  });
  const [moves, setMoves] = useState<string[]>([]);
  const [replayPly, setReplayPly] = useState(0);
  const [fenInput, setFenInput] = useState(baseFen);
  const [pgnInput, setPgnInput] = useState('');
  const [importError, setImportError] = useState<string | null>(null);
  const [arrows, setArrows] = useState<Arrow[]>([]);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [scanning, setScanning] = useState(false);
  const [panel, setPanel] = useState<PanelTab>('review');
  const [flipped, setFlipped] = useState(false);
  const [retry, setRetry] = useState<{ side: 'white' | 'black'; index: number; feedback: string | null; done: boolean } | null>(null);

  const current = useMemo(() => replay(baseFen, moves, replayPly), [baseFen, moves, replayPly]);
  const full = useMemo(() => replay(baseFen, moves, moves.length), [baseFen, moves]);
  const legalMoves = useMemo(() => current.chess.moves({ verbose: true }).map((m) => m.from + m.to + (m.promotion ?? '')), [current.chess]);
  const pgn = useMemo(() => {
    const chess = replay(baseFen, moves, moves.length).chess;
    chess.setHeader('Event', 'UniChess analysis');
    chess.setHeader('Site', 'UniChess');
    return chess.pgn();
  }, [baseFen, moves]);

  const whiteStarts = useMemo(() => { try { return new Chess(baseFen).turn() === 'w'; } catch { return true; } }, [baseFen]);
  const balanceAt = useCallback((ply: number) => materialBalance(replay(baseFen, moves, ply).fen), [baseFen, moves]);
  const { report } = useMemo(
    () => reportFromHistory(history, moves, full.sans, whiteStarts, balanceAt),
    [history, moves, full.sans, whiteStarts, balanceAt],
  );
  const verdictByPly = useMemo(() => new Map(report.moves.map((move) => [move.ply, move])), [report.moves]);

  /**
   * The badge for the move being shown. Only one at a time, on the square the
   * piece actually landed on: stepping through a review should feel like reading
   * a game, not like looking at a decorated board.
   */
  const reviewedMove = replayPly > 0 ? verdictByPly.get(replayPly) : undefined;
  const badges = useMemo(() => {
    if (!reviewedMove || !BADGE_VERDICTS.has(reviewedMove.verdict)) return undefined;
    const uci = moves[replayPly - 1];
    if (!uci || uci.length < 4) return undefined;
    const meta = VERDICT_META[reviewedMove.verdict];
    return { [uci.slice(2, 4)]: { symbol: meta.symbol, tone: meta.tone, label: meta.label } };
  }, [reviewedMove, moves, replayPly]);

  // Two cues only: a bright one for a brilliant move, a low one for a blunder.
  // Every other grade is silent — a review you scroll through should not talk.
  const announcedPly = useRef(0);
  useEffect(() => {
    if (!reviewedMove || reviewedMove.ply === announcedPly.current) return;
    announcedPly.current = reviewedMove.ply;
    if (reviewedMove.verdict === 'brilliant') playSound('brilliant');
    else if (reviewedMove.verdict === 'blunder') playSound('thud');
  }, [reviewedMove]);

  /**
   * "Rate whole game" walks every position and lets the engine evaluate each one,
   * advancing only when the current ply really has a result. Positions already
   * analysed are skipped, and the button stops when the last ply is rated.
   */
  useEffect(() => {
    if (!scanning) return;
    if (!history.some((entry) => entry.ply === replayPly)) return; // still waiting for this ply
    if (replayPly >= moves.length) { setScanning(false); return; }
    const timer = window.setTimeout(() => setReplayPly((ply) => Math.min(moves.length, ply + 1)), 150);
    return () => window.clearTimeout(timer);
  }, [scanning, history, replayPly, moves.length]);

  const onResult = useCallback((result: EngineResultView) => {
    setHistory((list) => {
      const ply = replayPly;
      const duplicate = list.some((item) => item.fen === result.fen && item.depth === result.depth && item.bestMove === result.bestMove && item.ply === ply);
      if (duplicate) return list;
      return [...list.slice(-49), { ...result, ply, at: new Date().toISOString() }];
    });
  }, [replayPly]);

  const goToPly = useCallback((ply: number) => {
    setRetry(null);
    setReplayPly(Math.max(0, Math.min(moves.length, ply)));
  }, [moves.length]);

  const onMove = (from: string, to: string, promotion?: string) => {
    const chess = replay(baseFen, moves, replayPly).chess;
    const move = chess.move({ from: from as Square, to: to as Square, promotion });
    if (!move) { toast.error('Illegal move', 'That move is not legal in this position.'); return; }
    const uci = move.from + move.to + (move.promotion ?? '');
    setMoves((list) => [...list.slice(0, replayPly), uci]);
    setReplayPly(replayPly + 1);
  };

  const loadFen = () => {
    try { new Chess(fenInput); setBaseFen(fenInput); setMoves([]); setReplayPly(0); setImportError(null); }
    catch { setImportError('This FEN is not a valid legal chess position.'); }
  };

  /** Load a PGN from anywhere: the paste box, a profile game, or a URL. */
  const loadPgnText = useCallback((text: string, options: { announce?: boolean } = {}): boolean => {
    try {
      const chess = new Chess();
      chess.loadPgn(text);
      const headers = chess.getHeaders() as Record<string, string>;
      const importedBase = headers.SetUp === '1' && headers.FEN ? headers.FEN : START_FEN;
      const importedMoves = chess.history({ verbose: true }).map((m) => m.from + m.to + (m.promotion ?? ''));
      const check = replay(importedBase, importedMoves, importedMoves.length);
      if (importedMoves.length && check.sans.length !== importedMoves.length) throw new Error('Some PGN moves could not be replayed from the starting position.');
      setBaseFen(importedBase); setMoves(importedMoves); setReplayPly(importedMoves.length);
      setFenInput(importedBase); setImportError(null); setRetry(null);
      if (options.announce !== false) toast.success('PGN imported', `${importedMoves.length} moves loaded from the supplied notation.`);
      return true;
    } catch (error) {
      setImportError(error instanceof Error ? error.message : 'Could not import PGN');
      return false;
    }
  }, [toast]);

  const importPgn = () => { loadPgnText(pgnInput); };

  // Reviewing a stored game: /analysis?gameId=… loads the server's PGN, and
  // /analysis?pgn=… accepts shared notation. The server remains the source of the
  // moves, so a review always starts from what was actually played.
  const gameId = params.get('gameId');
  const sharedPgn = params.get('pgn');
  /**
   * One tap from the result card lands here with `autoRate=1`: the game loads and
   * Stockfish starts rating every move without a second click. It runs once, from
   * the top of the game, and never overrides a scan the player started by hand.
   */
  const autoRate = params.get('autoRate') === '1';
  const autoRateStarted = useRef(false);
  useEffect(() => {
    if (!autoRate || autoRateStarted.current || !moves.length) return;
    autoRateStarted.current = true;
    setReplayPly(0);
    setScanning(true);
    toast.info('Rating every move', 'Stockfish is walking the game; the retry loop opens as soon as marks land.');
  }, [autoRate, moves.length]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (sharedPgn) { loadPgnText(sharedPgn); return; }
    if (!gameId) return;
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch(apiUrl(`/games/${encodeURIComponent(gameId)}/pgn`), { credentials: 'include' });
        if (!response.ok) throw new Error(`That game could not be loaded (${response.status}).`);
        const text = await response.text();
        if (!cancelled && text.trim()) loadPgnText(text, { announce: false });
        if (!cancelled && text.trim() && !autoRate) toast.success('Game loaded', 'Press Rate whole game to analyse every move.');
      } catch (error) {
        if (!cancelled) setImportError(errorMessage(error));
      }
    })();
    return () => { cancelled = true; };
    // Load once per URL: re-running on every render would reset the board.
  }, [gameId, sharedPgn]); // eslint-disable-line react-hooks/exhaustive-deps

  const copy = async (value: string, label: string) => {
    try { await navigator.clipboard.writeText(value); toast.success(`${label} copied`); }
    catch { toast.error('Clipboard unavailable'); }
  };

  // Arrow keys step plies, Home/End jump the game, but never while the player is
  // typing in a field or the retry loop is asking for a move on the board.
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (retry) return;
      if (event.key === 'ArrowLeft') { event.preventDefault(); setReplayPly((ply) => Math.max(0, ply - 1)); }
      else if (event.key === 'ArrowRight') { event.preventDefault(); setReplayPly((ply) => Math.min(moves.length, ply + 1)); }
      else if (event.key === 'Home') { event.preventDefault(); setReplayPly(0); }
      else if (event.key === 'End') { event.preventDefault(); setReplayPly(moves.length); }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [moves.length, retry]);

  const lastMove = replayPly > 0 && moves[replayPly - 1]
    ? { from: moves[replayPly - 1].slice(0, 2), to: moves[replayPly - 1].slice(2, 4) } : null;

  // The graph is drawn from one real engine result per ply, oldest first.
  const graphPoints = useMemo(() => {
    const byPly = new Map<number, GraphPoint>();
    for (const entry of history) {
      if (entry.scoreCp === null && entry.mate === null) continue;
      const score = entry.mate !== null ? (entry.mate > 0 ? 1000 : -1000) : entry.scoreCp ?? 0;
      const label = entry.mate !== null ? `mate in ${Math.abs(entry.mate)}` : `${(score / 100).toFixed(2)}`;
      byPly.set(entry.ply, { ply: entry.ply, score, label });
    }
    return [...byPly.values()].sort((a, b) => a.ply - b.ply).slice(-80);
  }, [history]);

  const keyMoments = useMemo(() => [...report.moves].sort((a, b) => b.loss - a.loss).slice(0, 3), [report.moves]);

  const retrySide = retry?.side ?? 'white';
  const retryMistakes = useMemo(() => mistakeTargets(report.moves, retrySide), [report.moves, retrySide]);
  const retryTarget = retry && !retry.done ? retryMistakes[retry.index] ?? null : null;

  const startRetry = (side: 'white' | 'black') => {
    const mistakes = mistakeTargets(report.moves, side);
    if (!mistakes.length) {
      toast.info('No mistakes to retry', report.ratedPlies ? `No inaccuracies, mistakes or blunders were found for ${side}.` : 'Press Rate whole game first — the loop uses real engine verdicts.');
      return;
    }
    setPanel('review');
    setRetry({ side, index: 0, feedback: null, done: false });
    setReplayPly(Math.max(0, mistakes[0].ply - 1));
  };

  /** During the loop only the engine's move is accepted; nothing is committed. */
  const onRetryMove = (from: string, to: string, promotion?: string) => {
    if (!retry || !retryTarget) return;
    const chess = replay(baseFen, moves, replayPly).chess;
    const move = chess.move({ from: from as Square, to: to as Square, promotion });
    if (!move) { setRetry({ ...retry, feedback: 'That move is not legal here.' }); return; }
    const uci = move.from + move.to + (move.promotion ?? '');
    const target = retryTarget.bestMove ?? '';
    if (uci !== target) {
      setRetry({ ...retry, feedback: `${move.san} is not the engine's move. Try again, or reveal the best move.` });
      return;
    }
    const next = retry.index + 1;
    if (next < retryMistakes.length) {
      setRetry({ ...retry, index: next, feedback: `Correct — ${move.san} matches Stockfish. Next position.` });
      setReplayPly(Math.max(0, retryMistakes[next].ply - 1));
    } else {
      setRetry({ ...retry, done: true, feedback: 'That was the last mistake. Nicely played.' });
    }
  };

  return (
    <div className="container analysis-page">
      <BoardToolbar title="Analysis board"
        description="Analyze moves and review mistakes with Stockfish."
        actions={gameId ? <ReportGame gameId={gameId} /> : undefined}
        />

      <div className="analysis-shell">
        <div className="board-column analysis-board">
          <ChessBoard className="analysis-board-board" showCaption={false} fen={current.fen} legalMoves={legalMoves} lastMove={lastMove}
            orientation={flipped ? 'black' : 'white'} onMove={retry ? onRetryMove : onMove}
            onIllegal={(message) => (retry ? setRetry({ ...retry, feedback: message }) : toast.info('Illegal move', message))}
            arrows={arrows} allowArrows badges={badges} />
          <div className="analysis-controls" role="group" aria-label="Analysis replay controls">
            <button className="btn btn-icon btn-sm" onClick={() => goToPly(0)} aria-label="Start" title="Start"><Icon name="first" size={16} /></button>
            <button className="btn btn-icon btn-sm" onClick={() => goToPly(replayPly - 1)} aria-label="Previous" title="Previous (←)"><Icon name="arrowLeft" size={16} /></button>
            <button className="btn btn-icon btn-sm" onClick={() => goToPly(replayPly + 1)} aria-label="Next" title="Next (→)"><Icon name="arrowRight" size={16} /></button>
            <button className="btn btn-icon btn-sm" onClick={() => goToPly(moves.length)} aria-label="End" title="End (End)"><Icon name="last" size={16} /></button>
            <button className="btn btn-sm" onClick={() => setFlipped((value) => !value)}><Icon name="refresh" size={15} /> Flip</button>
            <span className="pill" data-testid="ply-indicator">Ply {replayPly} / {moves.length}</span>
            {retry && <button className="btn btn-sm btn-ghost" onClick={() => setRetry(null)}>Stop retry</button>}
          </div>
          {retry && <div className="alert analysis-retry-bar" role="status" data-testid="retry-bar">
            <div className="spread">
              <strong>Retry mistakes · {retrySide} · {retry.done ? retryMistakes.length : retry.index + 1} / {retryMistakes.length}</strong>
              <span className="tiny muted">{retry.done ? 'Finished' : 'Play the engine’s best move'}</span>
            </div>
            {!retry.done && retryTarget && <p className="small" style={{ margin: '.3rem 0 0' }}>
              Position after {retryTarget.ply - 1} ply. You played <span className="mono">{retryTarget.san}</span> ({VERDICT_META[retryTarget.verdict].label.toLowerCase()}), losing {retryTarget.loss.toFixed(1)} win points.
            </p>}
            {retry.feedback && <p className="small" style={{ margin: '.3rem 0 0' }}>{retry.feedback}</p>}
            {!retry.done && retryTarget && <button className="btn btn-sm btn-ghost" style={{ marginTop: '.35rem' }}
              onClick={() => setRetry({ ...retry, done: true, feedback: `The engine's move was ${retryTarget.bestMove}.` })}>Reveal best move</button>}
          </div>}
          {!retry && <p className="tiny muted analysis-hint" style={{ margin: 0 }}>← → step through moves · Home / End jump · click the graph to jump</p>}
        </div>

        <aside className="analysis-panel" aria-label="Analysis tools">
          <div className="tabs analysis-panel-tabs" role="tablist" aria-label="Analysis panels">
            {PANEL_TABS.map((entry) => (
              <button key={entry.id} className={`tab ${panel === entry.id ? 'active' : ''}`} role="tab" aria-selected={panel === entry.id}
                aria-controls={`analysis-panel-${entry.id}`} onClick={() => setPanel(entry.id)}>{entry.label}</button>
            ))}
          </div>

          <div className="analysis-panel-body">
            {panel === 'review' && <div id="analysis-panel-review" role="tabpanel" className="stack" style={{ gap: '.75rem' }}>
              <section className="card">
                <div className="card-header"><h2 className="card-title">Moves</h2><span className="pill">Ply {replayPly} / {moves.length}</span></div>
                <div className="move-list" style={{ maxHeight: 132 }}>
                  {moves.length === 0 && <p className="small muted">No moves yet. Play a move on the board or import a PGN.</p>}
                  {Array.from({ length: Math.ceil(full.sans.length / 2) }, (_, index) => (
                    <div className="move-row" key={index}>
                      <span className="move-number">{index + 1}.</span>
                      {[0, 1].map((offset) => {
                        const ply = index * 2 + offset + 1;
                        const verdict = verdictByPly.get(ply);
                        return full.sans[ply - 1]
                          ? <button key={ply} className={`move-cell ${replayPly === ply ? 'active' : ''}`} onClick={() => goToPly(ply)}>
                              {full.sans[ply - 1]}
                              {verdict && <span className="verdict-mark" title={`${VERDICT_META[verdict.verdict].label} · accuracy ${verdict.accuracy.toFixed(0)}% · −${verdict.loss.toFixed(1)} win pts`} style={{ color: VERDICT_META[verdict.verdict].tone }}>{VERDICT_META[verdict.verdict].symbol}</span>}
                            </button>
                          : <span className="move-cell" key={ply} />;
                      })}
                    </div>
                  ))}
                </div>
              </section>

              <section className="card" data-testid="game-report">
                <div className="card-header">
                  <div><h2 className="card-title">Game report</h2>
                    <p className="card-subtitle">Marks come from real Stockfish scores on both sides of each move. Nothing is inferred from the game result.</p></div>
                  <span className={`pill ${report.ratedPlies ? 'pill-success' : ''}`}>{report.ratedPlies}/{moves.length} rated</span>
                </div>
                <div className="stack" style={{ gap: '.7rem' }}>
                  <div className="row-wrap">
                    <button className="btn btn-primary btn-sm" onClick={() => { setScanning((value) => !value); if (!scanning) setReplayPly(Math.min(replayPly, moves.length)); }} disabled={!moves.length}>
                      <Icon name={scanning ? 'pause' : 'play'} size={15} /> {scanning ? 'Stop rating' : 'Rate whole game'}
                    </button>
                    {scanning && <span className="small muted"><span className="loading" /> Analysing {replayPly} of {moves.length}…</span>}
                  </div>
                  {report.ratedPlies === 0
                    ? <p className="small muted" style={{ margin: 0 }}>No move has been rated yet. Press <strong>Rate whole game</strong>; each rated move then appears with its verdict.</p>
                    : <>
                        <div className="grid-2"><SideSummary label="White" side={report.white} /><SideSummary label="Black" side={report.black} /></div>
                        <div className="row-wrap">
                          {(Object.keys(VERDICT_META) as Array<keyof typeof VERDICT_META>).filter((verdict) => report.counts[verdict] > 0).map((verdict) => (
                            <span className="pill" key={verdict} style={{ color: VERDICT_META[verdict].tone }}>{VERDICT_META[verdict].symbol} {VERDICT_META[verdict].label} {report.counts[verdict]}</span>
                          ))}
                        </div>
                        <p className="tiny muted" style={{ margin: 0 }} data-testid="game-report-summary">{formatCounts(report.counts)}</p>

                        <div>
                          <h3 className="small" style={{ marginBottom: '.35rem' }}>Key moments</h3>
                          <div className="stack" style={{ gap: '.35rem' }}>
                            {keyMoments.map((move) => <button key={move.ply} className="alert spread analysis-moment" onClick={() => goToPly(move.ply)}>
                              <span><strong>Ply {move.ply} · {move.san}</strong> <span style={{ color: VERDICT_META[move.verdict].tone }}>{VERDICT_META[move.verdict].symbol} {VERDICT_META[move.verdict].label}</span></span>
                              <span className="tiny muted">−{move.loss.toFixed(1)} · best {move.bestMove ?? '—'}</span>
                            </button>)}
                          </div>
                        </div>

                        <div>
                          <h3 className="small" style={{ marginBottom: '.35rem' }}>Retry mistakes</h3>
                          <div className="row-wrap">
                            <button className="btn btn-sm" onClick={() => startRetry('white')}>Retry White mistakes</button>
                            <button className="btn btn-sm" onClick={() => startRetry('black')}>Retry Black mistakes</button>
                          </div>
                          <p className="tiny muted" style={{ margin: '.35rem 0 0' }}>The loop uses rated inaccuracies, mistakes and blunders and asks for Stockfish's move in each position.</p>
                        </div>

                        <div className="table-wrap analysis-verdicts">
                          <table className="table"><thead><tr><th>Ply</th><th>Move</th><th>Verdict</th><th>Acc.</th><th>−Win</th><th>Best</th></tr></thead>
                            <tbody>{report.moves.map((move) => (
                              <tr key={`${move.ply}-${move.san}`} onClick={() => goToPly(move.ply)} style={{ cursor: 'pointer' }}>
                                <td>{move.ply}</td><td className="mono">{move.san}</td>
                                <td style={{ color: VERDICT_META[move.verdict].tone }}>{VERDICT_META[move.verdict].symbol} {VERDICT_META[move.verdict].label}</td>
                                <td>{move.accuracy.toFixed(0)}%</td><td>{move.loss.toFixed(1)}</td><td className="mono tiny">{move.bestMove ?? '—'}</td>
                              </tr>
                            ))}</tbody></table>
                        </div>
                        <p className="tiny muted" style={{ margin: 0 }}>Estimated performance is the FIDE conversion of the average winning chances against a 1500 baseline. It is an estimate from analysed moves, not a rating change.</p>
                      </>}
                </div>
              </section>

              <section className="card">
                <div className="card-header"><h2 className="card-title">Evaluation graph</h2><span className="pill">{graphPoints.length} real result{graphPoints.length === 1 ? '' : 's'}</span></div>
                <EvalGraph points={graphPoints} currentPly={replayPly} onJump={goToPly} />
                <p className="tiny muted" style={{ marginBottom: 0 }}>One point per analysed ply, drawn from Stockfish scores. Click a point to jump there.</p>
              </section>
            </div>}

            {/* The engine stays mounted on every tab: a running scan must not stop
                because the panel was switched. */}
            <div id="analysis-panel-engine" role="tabpanel" hidden={panel !== 'engine'}>
              <EnginePanel fen={current.fen} moves={moves.slice(0, replayPly)} autoAnalyse={scanning} onArrowsChange={setArrows} onResult={onResult} />
            </div>

            {panel === 'io' && <div id="analysis-panel-io" role="tabpanel" className="stack" style={{ gap: '.75rem' }}>
              <section className="card">
                <div className="card-header"><h2 className="card-title">Position</h2></div>
                <div className="stack">
                  <label className="field"><span className="field-label">FEN</span><textarea className="textarea pgn-box" value={fenInput} onChange={(e) => setFenInput(e.target.value)} aria-label="FEN position" /></label>
                  {importError && <div className="alert alert-danger small">{importError}</div>}
                  <div className="row-wrap">
                    <button className="btn btn-sm btn-primary" onClick={loadFen}>Load FEN</button>
                    <button className="btn btn-sm" onClick={() => { setBaseFen(START_FEN); setFenInput(START_FEN); setMoves([]); setReplayPly(0); setRetry(null); }}>Starting position</button>
                    <button className="btn btn-sm" onClick={() => { setFenInput(current.fen); setBaseFen(current.fen); setMoves([]); setReplayPly(0); }}>Analyse from here</button>
                  </div>
                </div>
              </section>
              <section className="card">
                <div className="card-header"><h2 className="card-title">PGN</h2></div>
                <div className="stack">
                  <label className="field"><span className="field-label">Import PGN</span><textarea className="textarea pgn-box" value={pgnInput} onChange={(e) => setPgnInput(e.target.value)} placeholder="1. e4 e5 2. Nf3 Nc6" /></label>
                  <button className="btn btn-sm" onClick={importPgn} disabled={!pgnInput.trim()}>Import PGN</button>
                  <div className="row-wrap">
                    <button className="btn btn-sm" onClick={() => void copy(pgn, 'PGN')}><Icon name="copy" size={15} /> Copy PGN</button>
                    <button className="btn btn-sm" onClick={() => void copy(current.fen, 'FEN')}>Copy FEN</button>
                  </div>
                  <details><summary className="small">Show current notation</summary>
                    <label className="field" style={{ marginTop: '.5rem' }}><span className="field-label">PGN</span><textarea className="textarea pgn-box" readOnly value={pgn} /></label>
                    <label className="field"><span className="field-label">FEN</span><input className="input mono small" readOnly value={current.fen} /></label>
                  </details>
                </div>
              </section>
            </div>}

            {panel === 'board' && <div id="analysis-panel-board" role="tabpanel" className="stack">
              <section className="card">
                <div className="card-header"><h2 className="card-title">Board settings</h2></div>
                <div className="stack" style={{ gap: '.6rem' }}>
                  <label className="checkbox"><input type="checkbox" checked={prefs.showCoordinates} onChange={(e) => prefs.set('showCoordinates', e.target.checked)} /> Show coordinates</label>
                  <label className="checkbox"><input type="checkbox" checked={prefs.showLegalMoves} onChange={(e) => prefs.set('showLegalMoves', e.target.checked)} /> Highlight legal moves</label>
                  <label className="checkbox"><input type="checkbox" checked={prefs.animations && !prefs.reducedMotion} disabled={prefs.reducedMotion} onChange={(e) => prefs.set('animations', e.target.checked)} /> Piece animations {prefs.reducedMotion && <span className="tiny muted">(reduced motion active)</span>}</label>
                  <label className="field"><span className="field-label">Board theme</span>
                    <select className="select" value={prefs.boardTheme} onChange={(e) => prefs.set('boardTheme', e.target.value as typeof prefs.boardTheme)}>
                      {BOARD_THEMES.map((theme) => <option key={theme.id} value={theme.id}>{theme.label}</option>)}
                    </select></label>
                  <label className="field"><span className="field-label">Piece theme</span>
                    <select className="select" value={prefs.pieceTheme} onChange={(e) => prefs.set('pieceTheme', e.target.value as typeof prefs.pieceTheme)}>
                      {PIECE_THEMES.map((theme) => <option key={theme.id} value={theme.id}>{theme.label}</option>)}
                    </select></label>
                  <p className="tiny muted" style={{ marginBottom: 0 }}>Saved in this browser only.</p>
                </div>
              </section>
            </div>}
          </div>
        </aside>
      </div>
    </div>
  );
}
