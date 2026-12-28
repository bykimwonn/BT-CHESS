import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Chess, type Square } from 'chess.js';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../app/AuthProvider';
import { useToast } from '../app/ToastProvider';
import { ChessBoard } from '../features/chess/ChessBoard';
import { BoardToolbar, ErrorState } from '../components/PageHeader';
import { Icon } from '../components/Icon';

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
  const [feedback, setFeedback] = useState<{ correct: boolean; delta: number; solution?: string[] } | null>(null);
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
    try { return new Chess(fen).moves({ verbose: true }).map((m) => m.from + m.to + (m.promotion ?? '')); }
    catch { return []; }
  }, [fen]);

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

  const check = async () => {
    if (!active || !user) { toast.error('Sign in required', 'Create an account to persist puzzle ratings.'); return; }
    if (!moves.length) { toast.info('Make a move', 'Try a legal move before checking the solution.'); return; }
    setBusy(true);
    try {
      const result = await api<{ correct: boolean; ratingDelta: number; solution?: string[] }>(`/puzzles/${active.id}/attempt`, {
        method: 'POST', body: { moves },
      });
      setFeedback({ correct: result.correct, delta: result.ratingDelta, solution: result.solution });
      void profile.refetch();
      void puzzles.refetch();
    } catch (error) { toast.error('Could not check puzzle', errorMessage(error)); }
    finally { setBusy(false); }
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

  const heading = active ? `${THEME_LABEL[active.theme] ?? active.theme} · rated ${active.rating}` : null;

  return (
    <div className="container">
      <BoardToolbar title="Puzzles"
        description="Server-verified positions from the Lichess open puzzle set (CC0) plus original compositions. Puzzle ratings come from your persisted attempts."
        meta={<span className="pill pill-teal">Puzzle rating {profile.data?.user.puzzleRating ?? (user ? '—' : 'Sign in')}</span>}
        actions={active ? (
          <span className="pill" title={`Puzzle id ${active.id}`}>{heading}</span>
        ) : undefined} />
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
              <ChessBoard className="compact-board puzzle-board" fen={fen} legalMoves={legalMoves} onMove={(from, to, promotion) => void onMove(from, to, promotion)}
                onIllegal={(message) => toast.info('Illegal move', message)}
                disabled={!!feedback?.correct || lineComplete}
                lastMove={line.length ? { from: line[line.length - 1]!.slice(0, 2), to: line[line.length - 1]!.slice(2, 4) } : null} />
              {wrong && <p className="small" style={{ color: 'var(--danger, #b42318)', margin: '.6rem 0 0' }}>{wrong} Press Reset to try again.</p>}
              {lineComplete && !feedback && <p className="small soft" style={{ margin: '.6rem 0 0' }}>Line complete — check the solution to record the attempt.</p>}
            </div>
            <div className="card">
              <div className="row-wrap">
                <button className="btn btn-primary" onClick={() => void check()} disabled={busy || !user || !lineComplete}>
                  {busy ? <span className="loading" /> : <Icon name="check" size={16} />} Check solution
                </button>
                <button className="btn" onClick={reset}>Reset</button>
                <button className="btn" onClick={() => void advance()}>Next puzzle</button>
              </div>
              {feedback && <div className={`alert ${feedback.correct ? 'alert-success' : 'alert-danger'}`} style={{ marginTop: '.75rem' }}>
                <strong>{feedback.correct ? 'Correct.' : 'Not the solution.'}</strong>
                <div className="small">Puzzle rating change: {feedback.delta > 0 ? '+' : ''}{feedback.delta}. {feedback.solution && `Solution: ${feedback.solution.join(' ')}`}</div>
              </div>}
              {!user && <p className="small muted" style={{ marginBottom: 0, marginTop: '.75rem' }}>Sign in to record attempts and update your puzzle rating.</p>}
            </div>
          </>}
        </div>
        <div className="sidebar">
          <section className="card">
            <div className="card-header">
              <h2 className="card-title">{theme ? `${THEME_LABEL[theme] ?? theme} set` : 'Puzzle set'}</h2>
              <span className="pill">{puzzles.data?.items.length ?? 0} positions</span>
            </div>
            <div className="stack" style={{ gap: '.4rem' }}>
              {puzzles.data?.items.map((puzzle) => (
                <button className={`btn btn-sm ${puzzle.id === active?.id ? 'btn-primary' : ''}`} key={puzzle.id}
                  aria-current={puzzle.id === active?.id}
                  onClick={() => setActive(puzzle)}>
                  {THEME_LABEL[puzzle.theme] ?? puzzle.theme} · {puzzle.rating}
                </button>
              ))}
            </div>
          </section>
          <section className="card">
            <h2 className="card-title">How ratings work</h2>
            <p className="small soft">Every move is checked against the stored solution as you play it, and the board answers for the opponent. Mate puzzles also require the mate. A completed line adds 8 rating points.</p>
            <p className="tiny muted" style={{ marginBottom: 0 }}>
              Positions from the Lichess open puzzle database are CC0 (public domain) and may be redistributed. Original compositions ship with this application.
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}
