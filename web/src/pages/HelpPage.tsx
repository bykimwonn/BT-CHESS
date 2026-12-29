import { Link } from 'react-router-dom';
import { PageHeader } from '../components/PageHeader';
import { Icon } from '../components/Icon';

const FAQS = [
  { q: 'Are cash matches available?', a: 'Only where UniChess has completed the legal and payment checks it needs to run them. Until then free chess works exactly as it always does. A settings switch alone never turns cash play on.' },
  { q: 'How are games decided?', a: 'UniChess checks the legal moves and detects checkmate, stalemate, insufficient material, threefold repetition, the fifty-move rule, resignation, agreed draws, timeouts and abandonment. Your browser can never report a result, a clock or a rating.' },
  { q: 'What happens if I disconnect?', a: 'Come back and the game is exactly where you left it. If you stay away for 90 seconds while your opponent is online, they may claim the win. If neither player returns, the game is voided and any stake is refunded. During maintenance clocks pause instead of running down.' },
  { q: 'Can I claim a draw?', a: 'Yes \u2014 on threefold repetition or after fifty moves without a capture or pawn move. UniChess checks the real position before it accepts the claim.' },
  { q: 'How is the winner paid?', a: 'Both stakes are held from the moment the game starts. When someone wins, the pot is released to them minus the 5% fee; a draw or a void match returns both stakes in full with no fee. Every movement is recorded and can be reviewed.' },
  { q: 'Why does my deposit still say pending?', a: 'A browser redirect is not proof of payment. UniChess confirms the payment with the provider and checks the amount before crediting your wallet. Use “Verify status” on the Wallet page, or wait a moment for the automatic check.' },
  { q: 'Can I practise against the engine?', a: 'Yes. Open Practice and pick one of eight strengths. The engine runs inside your browser, so practice is instant and private: those games are never rated, never staked and never recorded against your account. Hint and Review last move always use full strength.' },
  { q: 'How do puzzles work?', a: 'Puzzles are served around your own puzzle rating, so they get harder as you improve. The puzzle you leave unfinished is the one you come back to, on any device, and a position you have already tried is never served again. One wrong move ends the attempt, and only your first try at a puzzle is rated.' },
  { q: 'Why did one puzzle change my rating so much?', a: 'Every puzzle has its own rating, earned from the people who try it. Solving a hard one pays more points than solving an easy one, and missing an easy one costs more than missing a hard one. A new account moves in bigger steps until the number settles. Training a single theme pays a little less than the mixed set, because the theme is a hint.' },
  { q: 'Is engine analysis used to ban players?', a: 'No. Using engine suggestions is never enough for a ban or a confiscation by itself \u2014 it can only flag a game for a person to review, and that person records the decision.' },
  { q: 'Which payment methods are supported?', a: 'EcoCash, InnBucks and card or mobile payments through Paynow are wired up, and each becomes available once that provider approves UniChess. The wallet always shows what is usable right now.' },
  { q: 'How do I reset my password?', a: 'Choose Forgot password on the sign-in page and follow the one-time link we email you. If the email does not arrive, open a support ticket and a person will help.' },
  { q: 'What do you keep about me?', a: 'Your account details, games, moves, ratings, wallet movements and support history, all so that results and payouts can be checked later. Game chat is not kept after the server restarts. The Privacy notice explains this in full.' },
];

export function HelpPage() {
  return (
    <div className="container-narrow">
      <PageHeader eyebrow="Support" title="Help centre" description="Clear answers about games, ratings, money and fair play." />
      <div className="stack">
        <section className="card">
          <h2 className="card-title"><Icon name="help" size={18} /> Frequently asked questions</h2>
          <div className="stack">{FAQS.map((faq) => <details key={faq.q} style={{ borderBottom: '1px solid var(--border)', padding: '.6rem 0' }}>
            <summary style={{ cursor: 'pointer', fontWeight: 750 }}>{faq.q}</summary>
            <p className="small soft" style={{ margin: '.5rem 0 0' }}>{faq.a}</p>
          </details>)}</div>
        </section>

        <section className="card" id="rules">
          <h2 className="card-title">Published game rules</h2>
          <div className="grid-2">
            <div><h3>Practice</h3><ul className="small soft"><li>Practice games are offline and unrated; they never touch the wallet or the leaderboard.</li><li>Strength is an anchor for choosing an opponent, not a rating claim.</li><li>Takeback, Hint and Review last move are coaching tools, not part of a rated game.</li></ul>
              <h3>Clocks</h3><ul className="small soft"><li>Presets: bullet 1+1, blitz 3+2, rapid 10+5, classical 30+10.</li><li>Custom games allow 30 seconds to 120 minutes with 0–60 second increment.</li><li>Increment is added when the move is accepted by the server.</li></ul>
              <h3>Terminal results</h3><ul className="small soft"><li>Checkmate, stalemate and insufficient material are automatic.</li><li>Threefold repetition and the fifty-move rule require a claim.</li><li>Timeout gives the opponent a win unless they lack mating material.</li></ul></div>
            <div><h3>Ratings (FIDE rules)</h3><ul className="small soft">
                <li>Ratings use the FIDE Rating Regulations (Handbook B.02): K = 40 until 30 rated games, K = 20 under 2400, K = 10 once a published rating has reached 2400.</li>
                <li>Juniors keep K = 40 below 2300 until the end of the year of their 18th birthday, when a year of birth is on file.</li>
                <li>A gap over 400 points counts as 400 below 2650; from 2650 the true gap is used. K × games per month is capped at 700.</li>
                <li>Changes round to the nearest whole point (.5 away from zero). The lowest rating is 1400 and new accounts start at 1500.</li>
              </ul>
              <h3>Fair play</h3><ul className="small soft"><li>Every move is checked against the position on the board.</li><li>Out-of-turn, illegal and repeated moves are refused, so nobody can jump the queue.</li><li>Ratings and statistics only ever come from finished games.</li></ul>
              <h3>Disputes</h3><ul className="small soft"><li>Open a dispute from a game; the money waits until it is resolved.</li><li>A reviewer can reject the claim, keep it open, or void the game and refund both sides.</li><li>No player can declare their own winner or result.</li></ul></div>
          </div>
        </section>

        <section className="card" id="disputes">
          <h2 className="card-title">Dispute &amp; fair-play workflow</h2>
          <ol className="small soft"><li>Open a dispute with a reason and details from the game page.</li><li>The result and the payout wait while the dispute is open.</li><li>A person reviews the moves, clocks and payment records.</li><li>That person records the decision and the reasoning; sensitive actions need a second confirmation.</li><li>A payout is never quietly rewritten. If a paid game is later voided, the correction is recorded separately and shown to both players.</li></ol>
          <p className="small muted">Engine-analysis signals are advisory. No automatic ban, confiscation or rating penalty follows from engine similarity alone.</p>
        </section>

        <section className="card" id="accessibility">
          <h2 className="card-title">Accessibility &amp; keyboard controls</h2>
          <div className="grid-2">
            <div><h3>Board</h3><ul className="small soft"><li>Enable “Keyboard mode” below the board.</li><li>Use arrow keys to move between squares; Home/End jump to the first/last square.</li><li>Enter or Space selects a piece or destination.</li><li>Alternatively type from/to squares (for example e2 and e4) and press Move.</li></ul></div>
            <div><h3>Display</h3><ul className="small soft"><li>Dark and light themes with high-contrast focus outlines.</li><li>Coordinates, legal-move hints and piece animations can be toggled.</li><li><code>prefers-reduced-motion</code> disables animations automatically.</li><li>Layouts reflow to one column on small screens without horizontal overflow.</li></ul></div>
          </div>
        </section>

        <section className="card" id="limitations">
          <h2 className="card-title">Honest deployment limitations</h2>
          <ul className="small soft">
            <li>This repository contains no live provider credentials, legal authorisation or regulator approval. Real-money mode is intentionally disabled.</li>
            <li>SMTP must be configured to deliver password reset and verification emails. The server never claims an undelivered email was sent.</li>
            <li>OneMoney direct API integration is disabled until an official merchant API contract is supplied; use an approved aggregator instead.</li>
            <li>Provider sandbox transactions create clearly labelled test credits. They are not real deposits and cannot be withdrawn.</li>
            <li>Operator contact details, legal entity and jurisdiction must be supplied in the deployment configuration before public launch.</li>
          </ul>
          <div className="row-wrap"><Link className="btn btn-sm" to="/legal#compliance">Compliance policy</Link><Link className="btn btn-sm" to="/legal#licences">Third-party licences</Link><Link className="btn btn-sm" to="/settings">Security settings</Link><Link className="btn btn-sm" to="/support">Contact support</Link></div>
        </section>
      </div>
    </div>
  );
}
