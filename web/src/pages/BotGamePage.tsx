import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Color } from 'chess.js';
import { botById, type BotProfile, type LadderView } from '@shared/bots';
import { api, ApiError, errorMessage } from '../lib/api';
import { useAuth } from '../app/AuthProvider';
import { useToast } from '../app/ToastProvider';
import { ChessBoard } from '../features/chess/ChessBoard';
import { useBotGame, type BotOutcome } from '../features/bots/useBotGame';

/**
 * One ladder game.
 *
 * The board is the same component a rated game uses, the engine is the same
 * browser worker the analysis board uses, and the crown is decided by the server
 * replaying the finished move list. Nothing in this screen can touch money,
 * ratings, tournaments or prizes — by construction, not by promise.
 */

interface StartResponse {
  gameId: string;
  bot: { id: string; name: string; level: number; avatar: string };
  playerColor: 'white' | 'black';
}

interface FinishResponse {
  result: 'win' | 'draw' | 'loss';
  crownAwarded: boolean;
  alreadyFinished: boolean;
  ladder: LadderView;
}

export function BotGamePage() {
  const { botId = '' } = useParams();
  const bot = botById(botId);
  const { user, loading } = useAuth();
  const queryClient = useQueryClient();

  const ladder = useQuery({ queryKey: ['bot-ladder', user?.id ?? 'guest'], queryFn: () => api<LadderView>('/bots') });
  const view = ladder.data?.bots.find((entry) => entry.id === botId);

  const [colour, setColour] = useState<'white' | 'black'>('white');
  const [started, setStarted] = useState<StartResponse | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [finish, setFinish] = useState<FinishResponse | null>(null);
  const [finishError, setFinishError] = useState<string | null>(null);
  const starting = useRef(false);

  const locked = view?.state === 'locked';

  const start = useCallback(async () => {
    if (!user || !bot || starting.current) return;
    starting.current = true;
    setStartError(null);
    try {
      const response = await api<StartResponse>('/bots/games', { method: 'POST', body: { botId: bot.id, colour } });
      setStarted(response);
      setFinish(null);
      setFinishError(null);
    } catch (error) {
      setStartError(error instanceof ApiError ? error.message : errorMessage(error));
    } finally {
      starting.current = false;
    }
  }, [bot, colour, user]);

  const onFinished = useCallback(async (moves: string[], _outcome: BotOutcome) => {
    if (!started) return;
    setFinishError(null);
    try {
      const result = await api<FinishResponse>(`/bots/games/${started.gameId}/finish`, {
        method: 'POST',
        body: { moves },
      });
      setFinish(result);
      void queryClient.invalidateQueries({ queryKey: ['bot-ladder'] });
    } catch (error) {
      // The board said the game ended; the server is the one that decides. If it
      // disagrees the player is told plainly, with no technical detail.
      setFinishError(error instanceof ApiError ? error.message : 'We could not save that game. Please try again.');
    }
  }, [queryClient, started]);

  // Every hook above has run, so answering "no such bot" here cannot change the
  // number of hooks between renders.
  if (!bot) {
    return (
      <div className="container">
        <div className="card">
          <h1>That bot is not on the ladder</h1>
          <p className="soft">Pick one of the twenty from the ladder and try again.</p>
          <Link className="btn btn-primary" to="/bots">Back to the ladder</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="container bot-game-page">
      <div className="spread" style={{ marginBottom: '.75rem', flexWrap: 'wrap', gap: '.5rem' }}>
        <Link className="btn btn-sm btn-ghost" to="/bots">← Bot ladder</Link>
        {view && <span className={`pill ${view.state === 'crowned' ? 'gold' : 'accent'}`}>{view.state === 'crowned' ? 'Crowned' : `Level ${view.level}`}</span>}
      </div>

      {loading && <div className="card"><span className="loading" /> Loading…</div>}

      {!loading && !user && (
        <div className="card">
          <h1>{bot.avatar} {bot.name}</h1>
          <p className="soft">Sign in to play the ladder — crowns are saved to your account.</p>
          <Link className="btn btn-primary" to={`/auth?next=/bots/${bot.id}`}>Sign in to play</Link>
        </div>
      )}

      {!loading && user && locked && (
        <div className="card">
          <h1>Locked for now</h1>
          <p className="soft">Beat Level {(view?.level ?? bot.level) - 1} first. The ladder opens one door at a time.</p>
          <Link className="btn btn-primary" to="/bots">Back to the ladder</Link>
        </div>
      )}

      {!loading && user && !locked && !started && (
        <section className="card bot-intro">
          <div className="bot-avatar large" aria-hidden="true">{bot.avatar}</div>
          <h1>{bot.name} <span className="pill gold">Level {bot.level}</span></h1>
          <p className="soft">{bot.description}</p>
          <p className="tiny muted">Sees {view?.think ?? `${bot.style.toLowerCase()} play`} · plays entirely in your browser</p>
          <div className="segmented" role="group" aria-label="Choose your colour">
            <button type="button" aria-pressed={colour === 'white'} onClick={() => setColour('white')}>Play as White</button>
            <button type="button" aria-pressed={colour === 'black'} onClick={() => setColour('black')}>Play as Black</button>
          </div>
          {startError && <p className="alert alert-danger">{startError}</p>}
          <button className="btn btn-primary btn-block" onClick={() => void start()}>
            Start game
          </button>
          <p className="tiny muted" style={{ marginTop: '.6rem' }}>
            Crown games have no takebacks and no hints. A draw or a loss earns nothing.
          </p>
        </section>
      )}

      {started && (
        <BotBoard
          key={started.gameId}
          profile={bot}
          gameId={started.gameId}
          playerColor={started.playerColor === 'black' ? 'b' : 'w'}
          onFinished={onFinished}
          finish={finish}
          finishError={finishError}
          onAgain={() => { setStarted(null); setFinish(null); }}
          ladder={ladder.data ?? null}
        />
      )}
    </div>
  );
}

function BotBoard({
  profile, gameId, playerColor, onFinished, finish, finishError, onAgain, ladder,
}: {
  profile: BotProfile;
  gameId: string;
  playerColor: Color;
  onFinished: (moves: string[], outcome: BotOutcome) => void;
  finish: FinishResponse | null;
  finishError: string | null;
  onAgain: () => void;
  ladder: LadderView | null;
}) {
  const toast = useToast();
  const game = useBotGame({ profile, gameId, playerColor, onFinished, crownGame: true });
  const orientation = playerColor === 'w' ? 'white' : 'black';

  const legalMoves = useMemo(() => {
    // The board handles legality itself; passing `undefined` keeps its own
    // highlighting, which already matches the rated game screen.
    return undefined;
  }, []);

  useEffect(() => {
    if (game.botError) toast.error('The bot stopped responding', 'You can retry — your game is still here.');
  }, [game.botError, toast]);

  const nextBot = finish && ladder
    ? ladder.bots.find((entry) => entry.level === (finish.ladder.unlockedThrough))
    : null;

  return (
    <div className="bot-game-layout">
      <div className="bot-game-board">
        <div className="player-strip">
          <span className="avatar" aria-hidden="true">{profile.avatar}</span>
          <div>
            <strong>{profile.name}</strong>
            <div className="tiny muted">Bot · Level {profile.level}</div>
          </div>
          {game.thinking && <span className="pill accent"><span className="loading" /> Thinking…</span>}
        </div>

        <ChessBoard
          fen={game.fen}
          orientation={orientation}
          disabled={!game.canMove}
          lastMove={game.lastMove}
          legalMoves={legalMoves}
          onMove={(from, to, promotion) => game.playPlayerMove(from, to, promotion)}
          showCaption={false}
        />

        <div className="player-strip">
          <span className="avatar" aria-hidden="true">🧑</span>
          <div>
            <strong>You</strong>
            <div className="tiny muted">{game.canMove ? 'Your move' : game.thinking ? 'Waiting for the bot' : game.outcome ? 'Game over' : 'Waiting'}</div>
          </div>
          <span className="tiny muted">{game.moves.length} moves · {Math.floor(game.elapsedMs / 60_000)}m</span>
        </div>

        {(game.engineStatus === 'loading' || game.engineStatus === 'error' || game.botError) && (
          <div className={`alert ${game.engineStatus === 'error' ? 'alert-danger' : 'alert-info'}`} role="status">
            <strong>{game.engineStatus === 'error' ? 'The chess engine did not start' : 'Setting the bots up…'}</strong>
            <div className="small">
              {game.engineStatus === 'error'
                ? 'This device may be low on memory. Retry, or come back on a fresh tab.'
                : game.engineDetail}
            </div>
            <button className="btn btn-sm" style={{ marginTop: '.5rem' }} onClick={game.engineStatus === 'error' ? game.retryEngine : game.retryBot}>
              Try again
            </button>
          </div>
        )}

        {game.outcome && (
          <div className={`card result-card ${game.outcome.result === 'win' ? 'is-win' : game.outcome.result === 'loss' ? 'is-loss' : ''}`} role="status" data-testid="bot-result">
            <h2 style={{ margin: 0 }}>
              {game.outcome.result === 'win' ? '👑 You won' : game.outcome.result === 'draw' ? 'Draw' : 'The bot won'}
            </h2>
            <p className="small soft" style={{ margin: '.3rem 0' }}>{game.outcome.reason}</p>
            {finishError && <p className="alert alert-danger">{finishError}</p>}
            {finish && (
              <p className="small">
                {finish.crownAwarded
                  ? `Crown earned. ${finish.ladder.defeated} of ${finish.ladder.total} bots defeated.`
                  : finish.alreadyFinished
                    ? 'This game was already scored — no second crown.'
                    : finish.result === 'win'
                      ? 'Crown already held for this bot.'
                      : 'No crown this time.'}
              </p>
            )}
            <div className="row" style={{ gap: '.5rem', flexWrap: 'wrap' }}>
              {finish?.crownAwarded && nextBot && (
                <Link className="btn btn-primary btn-sm" to={`/bots/${nextBot.id}`}>Next: {nextBot.name}</Link>
              )}
              <button className="btn btn-sm" onClick={onAgain}>Play again</button>
              <Link className="btn btn-sm btn-ghost" to="/bots">Bot ladder</Link>
            </div>
          </div>
        )}
      </div>

      <aside className="bot-game-side">
        <section className="card">
          <div className="card-header"><h2 className="card-title">Moves</h2></div>
          <p className="small soft" style={{ margin: 0 }}>
            {game.moves.length ? game.moves.map((move) => move.san).join(' ') : 'No moves yet.'}
          </p>
          {game.bookNote === 'book' && <p className="tiny muted" style={{ marginTop: '.4rem' }}>{profile.name} studied this opening.</p>}
        </section>
        <button
          className="btn btn-sm btn-ghost"
          onClick={game.resign}
          disabled={Boolean(game.outcome)}
        >
          Resign
        </button>
        <p className="tiny muted">Bot games never change your rating or wallet.</p>
      </aside>
    </div>
  );
}
