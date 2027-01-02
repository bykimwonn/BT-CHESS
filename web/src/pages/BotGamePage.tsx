import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Color } from 'chess.js';
import { botById, botByLevel, type BotProfile, type LadderView } from '@shared/bots';
import { api, ApiError, errorMessage, transientReadRetry } from '../lib/api';
import { useAuth } from '../app/AuthProvider';
import { useToast } from '../app/ToastProvider';
import { ChessBoard } from '../features/chess/ChessBoard';
import { useBotGame, type BotOutcome } from '../features/bots/useBotGame';
import { useTouchInput } from '../lib/useTouchInput';
import { Icon } from '../components/Icon';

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
  source?: 'ladder' | 'quick_fallback' | 'practice';
}

interface FinishResponse {
  result: 'win' | 'draw' | 'loss';
  crownAwarded: boolean;
  alreadyFinished: boolean;
  ladder: LadderView;
  source?: 'ladder' | 'quick_fallback' | 'practice';
}

export function BotGamePage() {
  const { botId = '' } = useParams();
  const bot = botById(botId);
  const { user, loading } = useAuth();
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();
  // Two ways in besides the ladder:
  //   ?game=<id>  a game the lobby already started (the quick-match fallback)
  //   ?local=1    a guest game that never reaches the server at all
  const preCreatedGameId = searchParams.get('game');
  const guestLocal = searchParams.get('local') === '1';
  // `?control=5+0` only labels the offer: a guest game has no clock to enforce,
  // and honouring it changed nothing but confused the label on the board.
  const controlLabel = searchParams.get('control');

  const ladder = useQuery({ queryKey: ['bot-ladder', user?.id ?? 'guest'], queryFn: () => api<LadderView>('/bots'), ...transientReadRetry });
  const view = ladder.data?.bots.find((entry) => entry.id === botId);

  const [colour, setColour] = useState<'white' | 'black'>('white');
  // `gameId` is null for a guest game, which exists only in this tab.
  const [started, setStarted] = useState<(Omit<StartResponse, 'gameId'> & { gameId: string | null }) | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [finish, setFinish] = useState<FinishResponse | null>(null);
  const [finishError, setFinishError] = useState<string | null>(null);
  const starting = useRef(false);

  const locked = view?.state === 'locked';

  // A fallback game already exists; opening it must not create another one.
  const opened = useQuery({
    queryKey: ['bot-game', preCreatedGameId],
    queryFn: () => api<{ gameId: string; playerColor: 'white' | 'black'; source: string; status: string }>(
      `/bots/games/${preCreatedGameId}`,
    ),
    enabled: Boolean(user && preCreatedGameId),
    retry: false,
  });

  useEffect(() => {
    if (!preCreatedGameId || !opened.data) return;
    setStarted({
      gameId: opened.data.gameId,
      bot: { id: bot?.id ?? botId, name: bot?.name ?? 'Bot', level: bot?.level ?? 1, avatar: bot?.avatar ?? '🤖' },
      playerColor: opened.data.playerColor,
      source: 'quick_fallback',
    });
    setFinish(null);
    setFinishError(null);
  }, [preCreatedGameId, opened.data, bot, botId]);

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

  const onFinished = useCallback(async (moves: string[], outcome: BotOutcome) => {
    // A guest game has no server row, and must not try to create one.
    if (!started?.gameId) return;
    setFinishError(null);
    try {
      const result = await api<FinishResponse>(`/bots/games/${started.gameId}/finish`, {
        method: 'POST',
        // A resignation is not a finished chess position: tell the server who
        // resigned so it records the loss instead of refusing the finish.
        body: outcome.resigned ? { moves, resignedBy: 'player' as const } : { moves },
      });
      // Seed the ladder cache from the authoritative finish payload first, so
      // the result card's "Next" door and the ladder screen agree instantly —
      // no manual refresh, no stale "locked" bot. The refetch is a backstop.
      queryClient.setQueryData(['bot-ladder', user?.id ?? 'guest'], result.ladder);
      setFinish(result);
      void queryClient.invalidateQueries({ queryKey: ['bot-ladder'] });
    } catch (error) {
      // The board said the game ended; the server is the one that decides. If it
      // disagrees the player is told plainly, with no technical detail.
      setFinishError(error instanceof ApiError ? error.message : 'We could not save that game. Please try again.');
    }
  }, [queryClient, started, user]);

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

      {loading && <div className="card" role="status" data-testid="bot-loading"><span className="loading" /> Loading…</div>}

      {!loading && !user && !guestLocal && (
        <div className="card">
          <h1>{bot.avatar} {bot.name}</h1>
          <p className="soft">Sign in to play the ladder — crowns are saved to your account.</p>
          <div className="row" style={{ gap: '.5rem', flexWrap: 'wrap' }}>
            <Link className="btn btn-primary" to={`/auth?next=/bots/${bot.id}`}>Sign in to play</Link>
            {/* A guest may still play: nothing from this game is stored, ranked or counted. */}
            <Link className="btn" to={`/bots/${bot.id}?local=1`}>Play without an account</Link>
          </div>
        </div>
      )}

      {!user && guestLocal && !started && (
        <section className="card bot-intro">
          <div className="bot-avatar large" aria-hidden="true">{bot.avatar}</div>
          <h1>{bot.name} <span className="pill">Guest game</span>{controlLabel && <span className="pill accent">{controlLabel}</span>}</h1>
          <p className="soft">{bot.description}</p>
          <p className="tiny muted">
            Nothing in a guest game is saved, rated, ranked or counted — sign in if you want your wins to matter.
          </p>
          <button className="btn btn-primary btn-block" data-testid="start-guest-game" onClick={() => setStarted({ gameId: null, bot: { id: bot.id, name: bot.name, level: bot.level, avatar: bot.avatar }, playerColor: colour, source: 'practice' })}>
            Start a guest game
          </button>
        </section>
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
          key={started.gameId ?? 'guest'}
          profile={bot}
          gameId={started.gameId}
          playerColor={started.playerColor === 'black' ? 'b' : 'w'}
          onFinished={onFinished}
          finish={finish}
          finishError={finishError}
          onAgain={() => { setStarted(null); setFinish(null); }}
          source={started.source ?? 'ladder'}
        />
      )}
    </div>
  );
}

function BotBoard({
  profile, gameId, playerColor, onFinished, finish, finishError, onAgain, source,
}: {
  profile: BotProfile;
  gameId: string | null;
  playerColor: Color;
  onFinished: (moves: string[], outcome: BotOutcome) => void;
  finish: FinishResponse | null;
  finishError: string | null;
  onAgain: () => void;
  source: 'ladder' | 'quick_fallback' | 'practice';
}) {
  const toast = useToast();
  // Only a ladder game can earn a crown; the hook is told so explicitly.
  const game = useBotGame({ profile, gameId, playerColor, onFinished, crownGame: source === 'ladder' });
  const orientation = playerColor === 'w' ? 'white' : 'black';
  // Board controls live *below* the player's own row, not between the board and
  // it: on a phone that gap is where the thumb rests, and two buttons there also
  // pushed the "You" row off the first screen. Typing squares is a desktop
  // affordance, so a touch screen gets the flip and nothing else.
  const [flipped, setFlipped] = useState(false);
  const [keyboardMode, setKeyboardMode] = useState(false);
  const touchScreen = useTouchInput();

  const legalMoves = useMemo(() => {
    // The board handles legality itself; passing `undefined` keeps its own
    // highlighting, which already matches the rated game screen.
    return undefined;
  }, []);

  useEffect(() => {
    if (game.botError) toast.error('The bot stopped responding', 'You can retry — your game is still here.');
  }, [game.botError, toast]);

  // The door the finish payload just opened, straight from the server's own
  // ladder — not the page's possibly-stale copy. Guarded to a *higher* level
  // so crowning the final bot offers no (nonsensical) rematch-with-itself door.
  const nextCandidate = finish?.crownAwarded ? botByLevel(finish.ladder.unlockedThrough) : null;
  const nextBot = nextCandidate && nextCandidate.level > profile.level ? nextCandidate : null;

  return (
    <div className="bot-game-layout">
      <div className="bot-game-board">
        {source === 'quick_fallback' && (
          <div className="alert alert-info" role="status" data-testid="bot-fallback-note">
            <strong>[BOT] {profile.name}</strong> stood in because no player was free. Unrated: no rating change,
            no ladder crown, no effect on your balance.
          </div>
        )}
        <div className="player-strip">
          <span className="avatar" aria-hidden="true">{profile.avatar}</span>
          <div>
            <strong>{profile.name}</strong>
            <div className="tiny muted">Bot · Level {profile.level}</div>
          </div>
          {game.thinking && (
            <span className="pill accent" data-testid="bot-thinking" title={`Thinking for ${(game.thinkingMs / 1000).toFixed(1)}s`}>
              <span className="loading" /> Thinking… {(game.thinkingMs / 1000).toFixed(0)}s
            </span>
          )}
        </div>

        <ChessBoard
          fen={game.fen}
          orientation={flipped ? (orientation === 'white' ? 'black' : 'white') : orientation}
          disabled={!game.canMove}
          lastMove={game.lastMove}
          legalMoves={game.outcome ? [] : legalMoves}
          onMove={(from, to, promotion) => game.playPlayerMove(from, to, promotion)}
          showCaption={false}
          showControls={false}
          keyboardMode={keyboardMode}
          onKeyboardModeChange={setKeyboardMode}
        />

        <div className="player-strip">
          <span className="avatar" aria-hidden="true">🧑</span>
          <div>
            <strong>You</strong>
            <div className="tiny muted">{game.canMove ? 'Your move' : game.thinking ? `Thinking… ${(game.thinkingMs / 1000).toFixed(0)}s` : game.outcome ? 'Game over' : 'Waiting'}</div>
          </div>
          <span className="tiny muted">{game.moves.length} moves · {Math.floor(game.elapsedMs / 60_000)}m</span>
        </div>

        <div className="bot-controls" data-testid="bot-controls">
          <button type="button" className="btn btn-sm" aria-pressed={flipped}
            onClick={() => setFlipped((value) => !value)}>
            <Icon name="refresh" size={15} /> Flip board
          </button>
          {!touchScreen && (
            <button type="button" className="btn btn-sm bot-keyboard-toggle" aria-pressed={keyboardMode}
              onClick={() => setKeyboardMode((value) => !value)}>
              <Icon name="board" size={15} /> Keyboard mode
            </button>
          )}
          {!game.outcome && (
            <span className="tiny muted bot-controls-hint">
              {keyboardMode ? 'Arrow keys navigate · Enter selects' : 'Drag or tap to move'}
            </span>
          )}
        </div>

        {game.engineStatus === 'loading' && !game.botError && !game.thinking && (
          <div className="alert alert-info" role="status" data-testid="bot-engine-loading">
            <strong>Setting the bots up…</strong>
            <div className="small">{game.engineDetail}</div>
          </div>
        )}

        {game.engineStatus === 'error' && (
          <div className="alert alert-danger" role="status" data-testid="bot-engine-error">
            <strong>The chess engine did not start</strong>
            <div className="small">{game.engineDetail}</div>
            <div className="row" style={{ gap: '.5rem', marginTop: '.5rem', flexWrap: 'wrap' }}>
              <button className="btn btn-sm" onClick={game.retryEngine}>Retry the engine</button>
              <button className="btn btn-sm btn-ghost" onClick={game.retryBot}>Ask the bot anyway</button>
            </div>
          </div>
        )}

        {game.botError && (
          <div className="alert alert-danger" role="status" data-testid="bot-reply-error">
            <strong>The bot stopped responding</strong>
            <div className="small">{game.botError} Your position is still on the board — nothing has been lost.</div>
            <div className="row" style={{ gap: '.5rem', marginTop: '.5rem', flexWrap: 'wrap' }}>
              <button className="btn btn-sm" onClick={game.retryBot}>Retry</button>
              {game.engineStatus === 'error' && <button className="btn btn-sm btn-ghost" onClick={game.retryEngine}>Retry the engine</button>}
            </div>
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
                {finish.source && finish.source !== 'ladder'
                  ? 'Fallback game: no crown, no rating, and nothing added to your ladder.'
                  : finish.crownAwarded
                    ? `Crown earned. ${finish.ladder.defeated} of ${finish.ladder.total} bots defeated.`
                    : finish.alreadyFinished
                      ? 'This game was already scored — no second crown.'
                      : finish.result === 'win'
                        ? 'Crown already held for this bot.'
                        : 'No crown this time.'}
              </p>
            )}
            {!gameId && (
              <p className="small">Guest game: nothing was saved. Sign in to keep a result.</p>
            )}
            <div className="row" style={{ gap: '.5rem', flexWrap: 'wrap' }}>
              {finish?.crownAwarded && nextBot && (
                <Link className="btn btn-primary btn-sm" to={`/bots/${nextBot.id}`} data-testid="bot-next">Next: Challenge {nextBot.name} (Level {nextBot.level})</Link>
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
        {!game.outcome && (
          <button
            className="btn btn-sm btn-ghost"
            onClick={game.resign}
          >
            Resign
          </button>
        )}
        <p className="tiny muted">Bot games never change your rating or wallet.</p>
      </aside>
    </div>
  );
}
