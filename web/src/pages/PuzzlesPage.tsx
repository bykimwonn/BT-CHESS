import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Chess, type Square } from 'chess.js';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../app/AuthProvider';
import { useToast } from '../app/ToastProvider';
import { ChessBoard } from '../features/chess/ChessBoard';
import { BoardToolbar, ErrorState } from '../components/PageHeader';
import { haptic, playSound } from '../lib/sounds';

/**
 * The trainer, modelled on how Lichess runs its puzzles.
 *
 * Three rules decide everything on this page, and each one is enforced by the
 * server rather than assumed here:
 *
 *  1. You continue where you stopped. The puzzle in front of you is stored
 *     against your account, so it comes back on any device until you attempt it.
 *  2. You never see a puzzle you have done. Attempted positions are excluded from
 *     the set, and only your *first* attempt at a puzzle is rated.
 *  3. Difficulty decides the points. A puzzle has its own rating, earned from
 *     everyone who tried it; solving one above your level pays more than solving
 *     an easy one, and missing an easy one costs more. One wrong move ends the
 *     attempt, as it does on Lichess.
 */
interface Difficulty { key: string; label: string; hint: string }

interface Puzzle {
  id: string;
  fen: string;
  theme: string;
  rating: number;
  source: string;
  plays?: number;
  solverMoves?: number;
  difficulty?: Difficulty;
  solveChance?: number;
}

interface NextPuzzle {
  item: Puzzle | null;
  targetRating: number;
  band: number | null;
  resumed: boolean;
  remaining: number;
  exhausted: boolean;
}

interface AttemptResult {
  correct: boolean;
  rated: boolean;
  firstAttempt: boolean;
  ratingDelta: number;
  ratingBefore: number | null;
  ratingAfter: number | null;
  provisional?: boolean;
  puzzleRating: number;
  difficulty: Difficulty;
  solverMoves: number;
  solution: string[];
}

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

/** "1 move" / "3 moves" — what the solver themselves has to find. */
function moveLabel(count: number | undefined): string {
  if (!count) return '';
  return `${count} move${count === 1 ? '' : 's'}`;
}

export function PuzzlesPage() {
  const { user } = useAuth();
  const toast = useToast();
  const [theme, setTheme] = useState<string>('');
  /** ONE object drives the board, the heading and the difficulty pill. */
  const [active, setActive] = useState<Puzzle | null>(null);
  const [fen, setFen] = useState('');
  /** The solver's own moves — what the attempt endpoint verifies. */
  const [moves, setMoves] = useState<string[]>([]);
  /** Every move on the board, including the opponent's answers played by the server. */
  const [line, setLine] = useState<string[]>([]);
  /** The finished attempt: the rating change, and the answer when it was missed. */
  const [attempt, setAttempt] = useState<AttemptResult | null>(null);
  /** A rejected move the server reported, shown until the board moves on. */
  const [wrong, setWrong] = useState<string | null>(null);
  /** Once a puzzle is over, the line is closed to input. */
  const [closed, setClosed] = useState(false);
  const [practice, setPractice] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [queue, setQueue] = useState<NextPuzzle | null>(null);
  /** The auto-advance timer and a guard so a request cannot land after unmount. */
  const advanceTimer = useRef<number | null>(null);
  const alive = useRef(true);
  useEffect(() => () => {
    alive.current = false;
    if (advanceTimer.current) window.clearTimeout(advanceTimer.current);
  }, []);

  const profile = useQuery({
    queryKey: ['puzzle-profile', user?.username],
    queryFn: () => api<{ user: { puzzleRating: number; gamesPlayed: number } }>(`/users/${encodeURIComponent(user!.username)}/profile`),
    enabled: !!user,
  });
  const stats = useQuery({
    queryKey: ['puzzle-stats', user?.username],
    queryFn: () => api<{ solved: number; attempted: number; streak: number; bestStreak?: number; remaining?: number; total?: number }>('/puzzles/me/stats'),
    enabled: !!user,
  });

  const clearBoard = (puzzle: Puzzle) => {
    setFen(puzzle.fen);
    setMoves([]);
    setLine([]);
    setWrong(null);
    setClosed(false);
    setAttempt(null);
    setPractice(false);
  };

  /**
   * Ask the server what comes next. Without `exclude` this resumes the puzzle the
   * player already has; with it, the current one is skipped and the server stores
   * the new position as the one to come back to.
   */
  const load = useCallback(async (nextTheme: string, exclude?: string) => {
    setLoading(true);
    setLoadError(null);
    try {
      const params = new URLSearchParams();
      if (nextTheme) params.set('theme', nextTheme);
      if (exclude) params.set('exclude', exclude);
      const result = await api<NextPuzzle>(`/puzzles/next${params.size ? `?${params}` : ''}`);
      if (!alive.current) return;
      setQueue(result);
      if (result.item) {
        setActive(result.item);
        clearBoard(result.item);
      } else {
        setActive(null);
      }
    } catch (error) {
      if (alive.current) setLoadError(errorMessage(error));
    } finally {
      if (alive.current) setLoading(false);
    }
  }, []);

  useEffect(() => { void load(theme); }, [theme, load]);

  const legalMoves = useMemo(() => {
    try { return new Chess(fen || active?.fen || '').moves({ verbose: true }).map((m) => m.from + m.to + (m.promotion ?? '')); }
    catch { return []; }
  }, [fen, active?.fen]);

  /**
   * Record the attempt and show what it was worth. A wrong move or "show me"
   * counts as a miss, exactly as Lichess scores it; only the first attempt at a
   * puzzle is rated, which the server enforces.
   */
  const finish = useCallback(async (kind: 'solved' | 'wrong' | 'gaveup', played: string[]) => {
    if (!active) return;
    setClosed(true);
    const result = await api<AttemptResult>(`/puzzles/${active.id}/attempt`, {
      method: 'POST',
      body: { moves: played, gaveUp: kind === 'gaveup' },
    });
    setAttempt(result);
    void profile.refetch();
    void stats.refetch();
    return result;
  }, [active, profile, stats]);

  /** One move, one verdict. */
  const onMove = async (from: string, to: string, promotion?: string) => {
    if (!active || closed || busy) return;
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
    setBusy(true);

    let verdict: { correct: boolean; complete: boolean; reply: string | null; fen: string; reason?: string };
    try {
      verdict = await api<typeof verdict>(
        `/puzzles/${active.id}/reply`, { method: 'POST', body: { moves: attempted } },
      );
    } catch (error) {
      // Offline or the server is asleep: put the board back so the player can try
      // again, rather than leaving an unverified move on it.
      toast.error('Could not verify the move', errorMessage(error));
      setFen(before);
      setMoves(moves);
      setLine((list) => list.slice(0, -1));
      setBusy(false);
      return;
    }

    try {
      if (!verdict.correct) {
        // A wrong move ends the puzzle, as it does on Lichess. The move stays on
        // the board and the answer is shown underneath.
        setWrong(verdict.reason ?? 'That is not the puzzle move.');
        if (!user || practice) { setClosed(true); return; }
        await finish('wrong', attempted);
        return;
      }
      if (verdict.reply) {
        const answer = verdict.reply;
        setLine((list) => [...list, answer]);
        setFen(verdict.fen);
        return;
      }
      // The line is complete: one bright chime, the reward for finding it.
      playSound('puzzleSuccess');
      haptic(12);
      if (!user || practice) {
        // Signed out, or a practice retry: nothing is recorded, the line just ends.
        setClosed(true);
        setAttempt((current) => current ?? {
          correct: true, rated: false, firstAttempt: false, ratingDelta: 0, ratingBefore: null,
          ratingAfter: null, puzzleRating: active.rating,
          difficulty: active.difficulty ?? { key: 'easy', label: 'Easy', hint: '' },
          solverMoves: active.solverMoves ?? 1, solution: [],
        });
        return;
      }
      await finish('solved', attempted);
      if (alive.current) {
        advanceTimer.current = window.setTimeout(() => { void load(theme, active.id); }, 1400);
      }
    } catch (error) {
      // The line itself is complete; only the rating could not be stored. Do not
      // rewind a solved board over a network hiccup.
      setClosed(true);
      toast.error('Solved, but the rating was not recorded', errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  /** Give up on this one: an honest miss, and the answer is shown. */
  const showSolution = async () => {
    if (!active || closed || busy) return;
    setBusy(true);
    try {
      if (!user) { setClosed(true); return; }
      await finish('gaveup', []);
    } catch (error) {
      toast.error('Could not record the attempt', errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  /** Try the same position again — never rated, because it has already been seen. */
  const retryUnrated = () => {
    if (!active) return;
    clearBoard(active);
    setPractice(true);
  };

  const heading = active ? `${THEME_LABEL[active.theme] ?? active.theme} · rated ${active.rating}` : null;
  const difficulty = attempt?.difficulty ?? active?.difficulty;
  const solverMoves = attempt?.solverMoves ?? active?.solverMoves;

  return (
    <div className="container">
      <BoardToolbar title="Puzzles"
        description="Puzzle training that continues where you stopped. Positions you have already tried never come back."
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
                onClick={() => { setTheme(filter.key); setQueue(null); }}>
                {filter.label}
              </button>
            ))}
          </div>
          {loading && <div className="card"><span className="loading" /> Loading puzzles…</div>}
          {loadError && <ErrorState message={loadError} retry={() => void load(theme)} />}
          {!loading && !loadError && queue?.exhausted && (
            <div className="card" data-testid="puzzle-exhausted">
              <h2 className="card-title">You have tried every puzzle here</h2>
              <p className="soft" style={{ marginBottom: '.75rem' }}>
                Nothing is repeated, so this set is finished. Pick another theme, or come back when more
                positions are published.
              </p>
              <div className="row-wrap">
                <button className="btn btn-primary btn-sm" type="button" onClick={() => setTheme('')}>Show all themes</button>
                <Link className="btn btn-sm" to="/history">Review your games</Link>
              </div>
            </div>
          )}
          {!loading && !loadError && !queue?.exhausted && !active && (
            <div className="card"><p className="soft" style={{ margin: 0 }}>No puzzles match this filter yet.</p></div>
          )}
          {active && <>
            {/* `data-puzzle-id` names the position on the board, so a repeated or
                resumed puzzle is visible to tests and to support tooling. */}
            <div className="card" data-testid="puzzle-card" data-puzzle-id={active.id}>
              <div className="card-header">
                <div>
                  <h2 className="card-title">{heading}</h2>
                  <p className="card-subtitle">
                    {/^mateIn\d+$/.test(active.theme) ? 'Find the winning move and force the mate. ' : 'Find the winning move. '}
                    Only your moves are yours to play — the board answers for the opponent.
                  </p>
                </div>
                <span className="pill">{moves.length} of your move{moves.length === 1 ? '' : 's'} played</span>
              </div>
              <div className="row-wrap" style={{ marginBottom: '.6rem' }}>
                {difficulty && <span className={`pill pill-${difficulty.key === 'beginner' || difficulty.key === 'easy' ? 'success' : difficulty.key === 'expert' ? 'danger' : 'accent'}`}>{difficulty.label}</span>}
                {solverMoves ? <span className="pill">{moveLabel(solverMoves)} to find</span> : null}
                {typeof active.solveChance === 'number' && <span className="pill pill-muted">{active.solveChance}% of players at your level solve it</span>}
                {queue?.resumed && <span className="pill pill-teal">Continuing where you stopped</span>}
              </div>
              <ChessBoard className="compact-board puzzle-board" fen={fen || active.fen} legalMoves={legalMoves}
                onMove={(from, to, promotion) => void onMove(from, to, promotion)}
                disabled={closed}
                lastMove={line.length ? { from: line[line.length - 1]!.slice(0, 2), to: line[line.length - 1]!.slice(2, 4) } : null} />
              {wrong && !attempt && <p className="puzzle-note" role="status">{wrong} Try another move.</p>}
              {attempt && <div className="puzzle-result" role="status">
                <strong className={attempt.correct ? 'positive' : 'negative'}>
                  {attempt.correct ? (practice ? 'Solved in practice — not rated' : 'Solved') : 'Not this time'}
                </strong>
                {attempt.rated && attempt.ratingDelta !== 0 && (
                  <span className="small muted">
                    {' '}· {attempt.ratingDelta > 0 ? '+' : ''}{attempt.ratingDelta} puzzle rating
                    {attempt.ratingAfter !== null ? ` (now ${attempt.ratingAfter})` : ''}
                  </span>
                )}
                {!attempt.rated && <span className="small muted"> · already attempted, so this one did not change your rating</span>}
                {!attempt.correct && attempt.solution.length > 0 && (
                  <div className="small" style={{ marginTop: '.35rem' }}>
                    The line was <strong className="mono">{attempt.solution.join(' ')}</strong> — every puzzle is scored on
                    your first attempt, so the answer is shown once.
                  </div>
                )}
              </div>}
            </div>
            <div className="card">
              <div className="row-wrap">
                {!attempt
                  ? <>
                      <button className="btn" onClick={() => clearBoard(active)} disabled={busy}>Reset</button>
                      <button className="btn btn-sm btn-ghost" onClick={() => void showSolution()} disabled={busy || !user}>Show me the solution</button>
                      <button className="btn btn-primary" onClick={() => void load(theme, active.id)} disabled={busy}>Skip</button>
                    </>
                  : <>
                      <button className="btn btn-primary" onClick={() => void load(theme, active.id)}>Next puzzle</button>
                      <button className="btn" onClick={retryUnrated} disabled={busy}>Try again (not rated)</button>
                    </>}
                <span className="small muted">
                  {attempt ? 'A solved puzzle moves on by itself.' : 'One wrong move ends the attempt, as on Lichess.'}
                </span>
              </div>
              {!user && attempt && <p className="small muted" style={{ marginBottom: 0, marginTop: '.75rem' }}>Sign in to record attempts and update your puzzle rating.</p>}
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
                  <div className="stat"><div className="stat-label">Not tried yet</div><div className="stat-value" style={{ fontSize: '1.3rem' }}>{stats.data?.remaining ?? queue?.remaining ?? '—'}</div></div>
                </div>
              : <p className="small muted" style={{ margin: 0 }}>Sign in to keep a solved count and a streak — attempts are stored against your account, never in the browser.</p>}
            {user && stats.data?.bestStreak ? <p className="tiny muted" style={{ margin: '.6rem 0 0' }}>Best run: {stats.data.bestStreak} in a row.</p> : null}
          </section>
          <section className="card">
            <h2 className="card-title">How ratings work</h2>
            <p className="small soft">
              Every puzzle has its own rating, earned from the people who try it: miss a position and its rating
              rises, solve it and the rating settles down. Your rating moves against it — a hard puzzle pays more
              than an easy one, and missing an easy one costs more than missing a hard one.
            </p>
            <p className="small soft">
              Only your first attempt at a puzzle counts, and a puzzle you have tried never comes back. Training a
              single theme pays less than the mixed set, because the theme is a hint.
            </p>
            <p className="tiny muted" style={{ marginBottom: 0 }}>
              Positions from the Lichess open puzzle database are CC0 (public domain) and may be redistributed.
              Original compositions ship with this application.
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}
