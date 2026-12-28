import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Chess, type Square } from 'chess.js';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../app/AuthProvider';
import { useToast } from '../app/ToastProvider';
import { ChessBoard } from '../features/chess/ChessBoard';
import { BoardToolbar, ErrorState } from '../components/PageHeader';

interface Puzzle { id: string; fen: string; theme: string; rating: number; source: string }

/**
 * Theme strip. The keys are the server's stored theme names; the labels are what
 * a player recognises. An empty key means "no filter".
 */
const THEME_FILTERS = [
  { key: '', label: 'All' },
  { key: 'mateIn1', label: 'Mate in 1' },
  { key: 'mateIn2', label: 'Mate in 2' },
  { key: 'fork', label: 'Fork' },
  { key: 'pin', label: 'Pin' },
  { key: 'endgame', label: 'Endgame' },
] as const;

const THEME_LABEL: Record<string, string> = {
  mateIn1: 'Mate in 1', mateIn2: 'Mate in 2', mateIn3: 'Mate in 3',
  fork: 'Fork', pin: 'Pin', skewer: 'Skewer', hangingPiece: 'Hanging piece',
  discoveredAttack: 'Discovered attack', sacrifice: 'Sacrifice', endgame: 'Endgame', opening: 'Opening',
};

export function PuzzlesPage() {
  const { user } = useAuth();
  const toast = useToast();
  const [theme, setTheme] = useState<string>('');
  /**
   * ONE object drives everything on this page: the board FEN, the heading, the
   * rating pill, the move counter and the "Next" exclusion. The previous version
   * kept a `selected` index *and* a separate `serverPick`, so choosing "900" in
   * the list while a server pick of 1150 was active rendered a 900 heading above
   * a 1150 board.
   */
  const [active, setActive] = useState<Puzzle | null>(null);
  const [fen, setFen] = useState('');
  /** The solver's own moves — what the attempt endpoint verifies. */
  const [moves, setMoves] = useState<string[]>([]);
  /** Every move on the board, including the opponent's answers played by the server. */
  const [line, setLine] = useState<string[]>([]);
  const [feedback, setFeedback] = useState<{ correct: boolean; delta: number; solution?: string[]; note?: string } | null>(null);
  /** A move the server rejected. The board is rewound; the player tries again. */
  const [wrong, setWrong] = useState<string | null>(null);
  const [lineComplete, setLineComplete] = useState(false);
  const [busy, setBusy] = useState(false);

  const puzzles = useQuery({
    queryKey: ['puzzles', theme],
    queryFn: () => api<{ items: Puzzle[] }>(`/puzzles?limit=20${theme ? `&theme=${encodeURIComponent(theme)}` : ''}`),
  });
  const profile = useQuery({
    queryKey: ['puzzle-profile', user?.username],
    queryFn: () => api<{ user: { puzzleRating: number; gamesPlayed: number } }>(`/users/${encodeURIComponent(user!.username)}/profile`),
    enabled: !!user,
  });
  // Solved count and the current correct-answer streak, straight from persisted
  // puzzle_attempts. Nothing here is a client-side invention.
  const stats = useQuery({
    queryKey: ['puzzle-stats', user?.username],
    queryFn: () => api<{ solved: number; attempted: number; streak: number }>('/puzzles/me/stats'),
    enabled: !!user,
  });

  // Seed the first puzzle, and re-seed when the filter changes to something the
  // current puzzle is not part of.
  useEffect(() => {
    const items = puzzles.data?.items ?? [];
    if (!items.length) return;
    setActive((current) => {
      if (current && items.some((item) => item.id === current.id)) return current;
      return items[0]!;
    });
  }, [puzzles.data]);

  // The board always mirrors the active puzzle — never a stale position.
  useEffect(() => {
    if (!active) return;
    setFen(active.fen);
    setMoves([]);
    setLine([]);
    setWrong(null);
    setLineComplete(false);
    setFeedback(null);
  }, [active?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const legalMoves = useMemo(() => {
    try { return new Chess(fen || active?.fen || '').moves({ verbose: true }).map((m) => m.from + m.to + (m.promotion ?? '')); }
    catch { return []; }
  }, [fen, active?.fen]);

  /**
   * One move, one verdict.
   *
   * The player only ever moves their own pieces: the server checks the move
   * against the stored line and answers for the opponent. A rejected move puts
   * the board back exactly where it was, so a wrong try costs nothing but a
   * message.
   */
  const onMove = async (from: string, to: string, promotion?: string) => {
    if (!active || feedback?.correct || lineComplete || busy) return;
    const chess = new Chess(fen);
    const move = chess.move({ from: from as Square, to: to as Square, promotion });
    if (!move) return;
    const uci = move.from + move.to + (move.promotion ?? '');
    const before = fen;
    const attempted = [...moves, uci];
    setFen(chess.fen());
    setMoves(attempted);
    setLine((list) => [...list, uci]);
    setWrong(null);
    setFeedback(null);
    setBusy(true);
    try {
      const result = await api<{ correct: boolean; complete: boolean; reply: string | null; fen: string; reason?: string }>(
        `/puzzles/${active.id}/reply`, { method: 'POST', body: { moves: attempted } },
      );
      if (!result.correct) {
        setFen(before);
        setMoves(moves);
        setLine((list) => list.slice(0, -1));
        setWrong(result.reason ?? 'That is not the puzzle move.');
        return;
      }
      if (result.reply) {
        const answer = result.reply;
        setLine((list) => [...list, answer]);
        setFen(result.fen);
      } else {
        setLineComplete(true);
      }
    } catch (error) {
      // Offline or the server is asleep: keep the move and let "Check solution"
      // decide. A silent rewind would look like the board rejected a legal move.
      toast.error('Could not verify the move', errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const reset = () => {
    if (!active) return;
    setFen(active.fen);
    setMoves([]);
    setLine([]);
    setWrong(null);
    setLineComplete(false);
    setFeedback(null);
  };

  /**
   * Advance to a *different* puzzle. The server is asked to exclude the current
   * id, because "nearest to my rating" legitimately returns the same position
   * while it is both unsolved and closest — which is why the old button looked
   * broken. Offline or signed-out-with-no-server-pick, it walks the list and
   * never lands on the puzzle that is already on the board.
   */
  const advance = useCallback(async () => {
    const currentId = active?.id;
    try {
      const params = new URLSearchParams();
      if (currentId) params.set('exclude', currentId);
      if (theme) params.set('theme', theme);
      const result = await api<{ item: Puzzle | null }>(`/puzzles/next${params.size ? `?${params}` : ''}`);
      if (result.item && result.item.id !== currentId) { setActive(result.item); return; }
    } catch { /* fall through to the local list */ }

    const items = puzzles.data?.items ?? [];
    if (!items.length) return;
    const index = items.findIndex((item) => item.id === currentId);
    const following = items[(index + 1) % items.length];
    if (following && following.id !== currentId) { setActive(following); return; }
    toast.info('No other puzzle in this filter', 'Choose "All" or another theme to keep going.');
  }, [active?.id, puzzles.data, theme, toast]);

  /**
   * A solved puzzle records itself and moves on.
   *
   * There is no "check solution" step any more: every move was already verified
   * against the stored line as it was played, so a completed line cannot be
   * wrong. The attempt is posted for the rating change, the result is shown for a
   * moment in the card, and the next puzzle takes the board automatically.
   */
  const solvedMoves = useRef<string[]>([]);
  useEffect(() => { solvedMoves.current = moves; }, [moves]);

  useEffect(() => {
    if (!lineComplete || !active) return;
    let cancelled = false;
    let timer = 0;
    const finish = async () => {
      if (user) {
        try {
          const result = await api<{ correct: boolean; ratingDelta: number; solution?: string[] }>(
            `/puzzles/${active.id}/attempt`, { method: 'POST', body: { moves: solvedMoves.current } });
          if (cancelled) return;
          setFeedback({ correct: result.correct, delta: result.ratingDelta, solution: result.solution });
          void profile.refetch();
          void puzzles.refetch();
          void stats.refetch();
        } catch (error) {
          if (!cancelled) setFeedback({ correct: true, delta: 0, note: errorMessage(error) });
        }
      } else {
        setFeedback({ correct: true, delta: 0 });
      }
      if (cancelled) return;
      timer = window.setTimeout(() => { if (!cancelled) void advance(); }, 1200);
    };
    void finish();
    return () => { cancelled = true; window.clearTimeout(timer); };
    // `advance` is stable per puzzle id; re-running on moves would restart the timer.
  }, [lineComplete, active?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const heading = active ? `${THEME_LABEL[active.theme] ?? active.theme} · rated ${active.rating}` : null;

  return (
    <div className="container">
      <BoardToolbar title="Puzzles"
        description="Server-verified positions from the Lichess open puzzle set (CC0) plus original compositions. Puzzle ratings come from your persisted attempts."
        meta={user
          ? <span className="pill pill-teal">Puzzle rating {profile.data?.user.puzzleRating ?? '—'}</span>
          : <span className="pill pill-teal">Puzzle rating · <Link to="/auth">Sign in</Link></span>} />
      <div className="split">
        <div className="stack">
          <div className="chip-row" role="group" aria-label="Puzzle theme filter">
            {THEME_FILTERS.map((filter) => (
              <button key={filter.key || 'all'} type="button"
                className={`chip${theme === filter.key ? ' chip-on' : ''}`}
                aria-pressed={theme === filter.key}
                onClick={() => { setTheme(filter.key); setActive(null); }}>
                {filter.label}
              </button>
            ))}
          </div>
          {puzzles.isLoading && <div className="card"><span className="loading" /> Loading puzzles…</div>}
          {puzzles.error && <ErrorState message={errorMessage(puzzles.error)} retry={() => void puzzles.refetch()} />}
          {!puzzles.isLoading && !puzzles.error && !active && (
            <div className="card"><p className="soft" style={{ margin: 0 }}>No puzzles match this filter yet.</p></div>
          )}
          {active && <>
            <div className="card">
              <div className="card-header">
                <div>
                  <h2 className="card-title">{heading}</h2>
                  <p className="card-subtitle">Find the winning move{/^mateIn\d$/.test(active.theme) ? ' and force the mate' : ''}. Only your moves are yours to play — the board answers for the opponent.</p>
                </div>
                <span className="pill">{moves.length} of your move{moves.length === 1 ? '' : 's'} played</span>
              </div>
              <ChessBoard className="compact-board puzzle-board" fen={fen || active.fen} legalMoves={legalMoves}
                onMove={(from, to, promotion) => void onMove(from, to, promotion)}
                disabled={lineComplete}
                lastMove={line.length ? { from: line[line.length - 1]!.slice(0, 2), to: line[line.length - 1]!.slice(2, 4) } : null} />
              {wrong && <p className="puzzle-note" role="status">{wrong} Try another move.</p>}
              {lineComplete && <p className="puzzle-note ok" role="status">
                {feedback ? `${feedback.correct ? 'Solved' : 'Line complete'}${feedback.delta ? ` · ${feedback.delta > 0 ? '+' : ''}${feedback.delta}` : ''} — next puzzle loading…` : 'Solved — next puzzle loading…'}
              </p>}
            </div>
            <div className="card">
              <div className="row-wrap">
                <button className="btn" onClick={reset} disabled={busy}>Reset</button>
                <button className="btn btn-primary" onClick={() => void advance()}>Next puzzle</button>
                <span className="small muted">A solved puzzle moves on by itself.</span>
              </div>
              {!user && lineComplete && <p className="small muted" style={{ marginBottom: 0, marginTop: '.75rem' }}>Sign in to record attempts and update your puzzle rating.</p>}
            </div>
          </>}
        </div>
        <div className="sidebar">
          <section className="card" data-testid="puzzle-stats">
            <div className="card-header"><h2 className="card-title">Your practice</h2>{user && <span className="pill">Live from attempts</span>}</div>
            {user
              ? <div className="stat-grid">
                  <div className="stat"><div className="stat-label">Solved</div><div className="stat-value" style={{ fontSize: '1.3rem' }}>{stats.data ? stats.data.solved : '—'}</div></div>
                  <div className="stat"><div className="stat-label">Streak</div><div className="stat-value" style={{ fontSize: '1.3rem' }}>{stats.data ? stats.data.streak : '—'}</div></div>
                  <div className="stat"><div className="stat-label">Attempts</div><div className="stat-value" style={{ fontSize: '1.3rem' }}>{stats.data ? stats.data.attempted : '—'}</div></div>
                </div>
              : <p className="small muted" style={{ margin: 0 }}>Sign in to keep a solved count and a streak — attempts are stored against your account, never in the browser.</p>}
          </section>
          <section className="card">
            <h2 className="card-title">How ratings work</h2>
            <p className="small soft">Every move is checked against the stored solution as you play it, and the board answers for the opponent. Mate puzzles also require the mate. A completed line adds 8 rating points and the next puzzle follows automatically.</p>
            <p className="tiny muted" style={{ marginBottom: 0 }}>
              Positions from the Lichess open puzzle database are CC0 (public domain) and may be redistributed. Original compositions ship with this application.
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}
