import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Chess, type Square } from 'chess.js';
import { useQuery } from '@tanstack/react-query';
import type { PlatformStatus } from '@shared/contracts';
import { api } from '../lib/api';
import { summarizeMode } from '../lib/platformMode';
import { ChessBoard } from '../features/chess/ChessBoard';
import { Icon } from '../components/Icon';
import { CompetitionRules } from '../components/Competition';
import { ModeChoiceCards } from '../components/ModeChoiceCards';
import { LiveNowStrip } from '../components/LiveNowStrip';
import { PlayerDashboard } from '../components/PlayerDashboard';
import { useAuth } from '../app/AuthProvider';

const DEMO_FEN = 'r1bqkb1r/pppp1ppp/2n2n2/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4';

const FEATURES = [
  { icon: 'shield', title: 'Fair real-time chess', text: 'Clocks, moves and results are settled by UniChess, not by your opponent’s browser. Every game is rated consistently.' },
  { icon: 'spark', title: 'Free puzzles & engine review', text: 'Unlimited puzzles and an instant review of your finished games, with Stockfish pointing out the moments that mattered.' },
  { icon: 'trophy', title: 'Optional cash matches', text: 'Agree a stake, see the exact 5% fee and payout before you accept, and let the winner collect when the game ends.' },
  { icon: 'puzzle', title: 'Practice that adapts', text: 'A sparring partner at eight strengths plus lessons that build on the positions you keep getting wrong.' },
  { icon: 'user', title: 'Easy to use, anywhere', text: 'Keyboard moves, big touch targets, light and dark themes, and a layout that works on a 390px phone.' },
  { icon: 'lock', title: 'Play against real people', text: 'Real accounts, real ratings. Disputes are reviewed by a person, and every payout is recorded.' },
];

export function LandingPage() {
  const { user } = useAuth();
  const [fen, setFen] = useState(DEMO_FEN);
  const [history, setHistory] = useState<string[]>([]);
  const [message, setMessage] = useState('Try a legal move on this position.');
  const status = useQuery({ queryKey: ['platform-status'], queryFn: () => api<PlatformStatus>('/status'), staleTime: 60_000 });
  const mode = summarizeMode(status.data);
  const legalMoves = useMemo(() => {
    try { return new Chess(fen).moves({ verbose: true }).map((m) => m.from + m.to + (m.promotion ?? '')); } catch { return []; }
  }, [fen]);

  const onMove = (from: string, to: string, promotion?: string) => {
    const chess = new Chess(fen);
    const move = chess.move({ from: from as Square, to: to as Square, promotion });
    if (!move) { setMessage('That move is not legal here.'); return; }
    setHistory((h) => [...h, move.lan]);
    setFen(chess.fen());
    setMessage(`${move.san} — legal move accepted by chess.js.`);
  };

  // Signed-in players land on their own board, not a sales page. Rendering the
  // dashboard here (rather than a redirect) keeps "/" instant and bookmarkable.
  if (user) {
    return (
      <div className="container">
        <PlayerDashboard />
      </div>
    );
  }

  return (
    <>
      <section className="container hero">
        <div className="hero-copy">
          <span className="eyebrow">Original competitive chess</span>
          <h1>Every move <span>accounted for.</span></h1>
          <p className="hero-lead">Real-time chess with real opponents, free puzzles and instant game review — plus optional cash matches whose stakes are held safely until the game ends.</p>
          <div className="hero-actions">
            {/* Staked matches are the differentiator; free chess is the guarantee.
                Both are one tap from here. */}
            <Link className="btn btn-primary btn-stakes" to="/play?mode=stakes" data-testid="play-stakes-hero">
              <Icon name="trophy" size={17} /> Play for stakes
            </Link>
            <Link className="btn btn-outline" to="/play" data-testid="play-free-hero-button">
              <Icon name="play" size={17} /> Play free
            </Link>
            <Link className="btn btn-ghost" to="/analysis">Analysis board</Link>
          </div>
          <p className="tiny muted" style={{ margin: '.5rem 0 0' }}>
            Cash matches carry a clear 5% pot fee, shown before you accept, and both stakes stay held until the
            game finishes. Free chess never needs a wallet.
          </p>
          <div className="hero-proof">
            <span><Icon name="check" size={15} /> Real players only</span>
            <span><Icon name="check" size={15} /> Free to play</span>
            <span><Icon name="check" size={15} /> Honest analysis</span>
          </div>
          <div className="alert" style={{ marginTop: '1.5rem' }}>
            <strong>Right now:</strong>{' '}
            {/* One sentence, one source: this reads the same server flag the
                staked card below reads, so the two can never disagree. */}
            {mode.realMoney
              ? 'Cash matches are open.'
              : mode.key === 'test' ? 'Practice mode — credits have no cash value.' : 'Free chess is open; cash matches are closed.'}{' '}
            <Link to="/legal#compliance">Details</Link>.
          </div>
        </div>
        <div className="hero-board">
          <ChessBoard fen={fen} legalMoves={legalMoves} onMove={onMove} onIllegal={setMessage}
            lastMove={history.length ? { from: history[history.length - 1].slice(0, 2), to: history[history.length - 1].slice(2, 4) } : null} />
          <p className="text-center tiny muted" style={{ marginTop: '.75rem' }}>{message} <button className="btn btn-sm btn-ghost" onClick={() => { setFen(DEMO_FEN); setHistory([]); setMessage('Position reset.'); }}>Reset</button></p>
        </div>
      </section>

      {/* Something is always being played here, and a visitor can watch it
          before signing up. The boards are the platform's own bot exhibitions. */}
      <section className="container section" aria-label="Live right now">
        <LiveNowStrip
          heading="Live right now"
          subtitle="Bots playing on the platform's own boards — no account needed to watch."
          testId="landing-live"
        />
      </section>

      <section className="container section" aria-label="Play mode selection">
        <div className="section-head">
          <div><span className="eyebrow">Your choice, every game</span><h2>Free chess or optional money matches</h2></div>
          <p>Free play never asks for a deposit. Money matches are separate, eligibility-checked and disabled until independently authorised.</p>
        </div>
        <ModeChoiceCards />
      </section>

      <section className="container section">
        <div className="section-head">
          <div><span className="eyebrow">Why players stay</span><h2>Built for fair play</h2></div>
          <p>Real opponents, honest ratings and a game that keeps running even if your connection blinks. No bots, no invented results.</p>
        </div>
        <div className="feature-grid">
          {FEATURES.map((feature) => (
            <article className="card feature-card" key={feature.title}>
              <div className="feature-icon"><Icon name={feature.icon} size={22} /></div>
              <h3>{feature.title}</h3>
              <p className="small soft">{feature.text}</p>
            </article>
          ))}
        </div>
      </section>

      <section className="container section">
        <div className="split">
          <div>
            <span className="eyebrow">From first move to payout</span>
            <h2>How a game runs</h2>
            <div className="timeline" style={{ marginTop: '1.25rem' }}>
              <div className="timeline-item"><strong>Create or accept a challenge</strong><p className="small soft">Post an open challenge, invite a friend with a link, or take one that is already waiting. Both players see identical terms before anything starts.</p></div>
              <div className="timeline-item"><strong>Play in real time</strong><p className="small soft">If your connection drops, come back and the game is exactly where you left it — clocks and moves continue on UniChess, not in your browser.</p></div>
              <div className="timeline-item"><strong>Finish on the board</strong><p className="small soft">Checkmate, a draw, resignation or a timeout ends the game. Cash matches pay the winner, or return both stakes if the game is void.</p></div>
              <div className="timeline-item"><strong>Review and export</strong><p className="small soft">Download the PGN, open the game in analysis, and see every wallet movement in your receipt history.</p></div>
            </div>
          </div>
          <CompetitionRules />
        </div>
      </section>

      <section className="container section">
        <div className="card" style={{ background: 'linear-gradient(135deg, rgba(216,180,106,.12), rgba(127,209,193,.08))' }}>
          <div className="spread" style={{ flexWrap: 'wrap' }}>
            <div><span className="eyebrow">Ready when you are</span><h2 style={{ marginBottom: '.35rem' }}>Free chess works without real money.</h2><p className="soft" style={{ margin: 0 }}>Create an account, challenge another signed-in player, or explore puzzles and analysis immediately.</p></div>
            <div className="row-wrap"><Link className="btn btn-primary" to="/auth?mode=register">Create your account</Link><Link className="btn" to="/help">Read the rules</Link></div>
          </div>
        </div>
      </section>
    </>
  );
}
