import { Link } from 'react-router-dom';
import { Icon } from '../components/Icon';

/**
 * About. Deliberately factual: every claim here is something the code enforces
 * (server authority, escrow, gates) rather than a marketing promise. Personal
 * contact details live only on the support page behind the ticket form.
 */
const PILLARS = [
  {
    icon: 'shield',
    title: 'The server owns the game',
    text: 'Moves, clocks, ratings and results are computed in PostgreSQL. The browser sends intentions; it never decides an outcome, and it never holds a balance.',
  },
  {
    icon: 'wallet',
    title: 'Money is double-entry or it is not',
    text: 'Stakes are reserved atomically against a USD-cent ledger with exactly-once settlement. A demo or test match runs the identical ledger path with credits that have no cash value.',
  },
  {
    icon: 'lock',
    title: 'Compliance is a server gate',
    text: 'Real-money play is refused by the API unless operating mode, licensing, age verification and payment approvals are all satisfied. No client flag can switch it on.',
  },
  {
    icon: 'analysis',
    title: 'No invented analysis',
    text: 'Evaluations come from a real Stockfish build. If the engine is unavailable we say so instead of printing a plausible number.',
  },
];

const TIMELINE = [
  { when: 'Now', title: 'Free chess, fully playable', text: 'Rated and casual games, puzzles, lessons, analysis, tournaments and one-tap friend invites — no stake required, ever.' },
  { when: 'In build', title: 'Automated age verification', text: 'Self-service identity checks through a licensed provider, with an audited operator fallback for edge cases. A self-declared date of birth never counts as verification.' },
  { when: 'Gated', title: 'Real-money competitions', text: 'Enabled only after legal authorisation, verified age band, and payment-rail approvals. Until then the mode stays visibly "free" across the app.' },
];

export function AboutPage() {
  return (
    <div className="container stack about-page">
      <section className="about-hero">
        <img className="about-mark" src="/app-icon.svg" alt="" width={72} height={72} />
        <div>
          <span className="eyebrow">About</span>
          <h1>Chess, accounted for.</h1>
          <p className="hero-lead">
            Rookstone Arena is an independent online chess arena built around one rule: what the screen
            shows must be what the server can prove. It is designed and built in Zimbabwe — in Bulawayo
            and Chegutu — and plays the same everywhere.
          </p>
          <div className="row" style={{ flexWrap: 'wrap', gap: '.5rem' }}>
            <Link className="btn btn-primary" to="/play"><Icon name="play" size={16} /> Play free</Link>
            <Link className="btn" to="/support"><Icon name="support" size={16} /> Get help</Link>
            <Link className="btn btn-ghost" to="/legal">Legal &amp; policies</Link>
          </div>
        </div>
      </section>

      <section className="card-grid grid-2">
        {PILLARS.map((pillar) => (
          <article className="card" key={pillar.title}>
            <div className="feature-head">
              <span className="feature-icon"><Icon name={pillar.icon} size={18} /></span>
              <h2 className="card-title">{pillar.title}</h2>
            </div>
            <p className="small soft" style={{ margin: 0 }}>{pillar.text}</p>
          </article>
        ))}
      </section>


      <section className="card about-founder">
        <div className="card-header"><h2 className="card-title">Who builds it</h2></div>
        <div className="about-founder-grid">
          <div>
            <p className="small soft" style={{ marginTop: 0 }}>
              Rookstone Arena is a product of <strong>BT Software Solutions</strong>, an independent
              Zimbabwean software studio founded by <strong>Bongani Tatenda Tshuma</strong> — known online
              as <span className="mono">bykimtann</span>. He plays board 1 for the Zimbabwe School of Mines
              chess team, which is where the product’s bias comes from: a chess app should feel like a
              tournament board, not a slot machine.
            </p>
            <p className="small soft">
              Everything from the ledger to the board rendering is written and maintained in-house. There is
              no white-label engine and no third-party game logic deciding who won.
            </p>
          </div>
          <dl className="about-facts">
            <div><dt>Studio</dt><dd>BT Software Solutions</dd></div>
            <div><dt>Founder</dt><dd>Bongani Tatenda Tshuma <span className="mono soft">(@bykimtann)</span></dd></div>
            <div><dt>Built in</dt><dd>Bulawayo &amp; Chegutu, Zimbabwe</dd></div>
            <div><dt>Chess</dt><dd>Board 1, Zimbabwe School of Mines</dd></div>
          </dl>
        </div>
      </section>

      <section className="card">
        <div className="card-header"><h2 className="card-title">Head-to-head staked matches</h2></div>
        <p className="small soft" style={{ marginTop: 0 }}>
          Two players agree a time control and a stake, the server locks both sides of the pot in escrow,
          and the winner is paid out of that pot. The platform keeps a flat <strong>5%</strong> of the pot —
          shown before either player accepts, computed on the server, and never taken from a game that
          was not completed. A $5 + $5 match makes a $10 pot: $0.50 fee, $9.50 to the winner.
        </p>
        <ul className="small soft tips">
          <li>Terms are hashed (time control, stake, colour, fee) and the hash is stored with the match.</li>
          <li>An invite link is a contract preview: stake, fee and payout are visible before signing in.</li>
          <li>Demo stakes run the identical escrow path with credits that cannot be withdrawn.</li>
          <li>Clocks and results are authoritative on the server; the browser can only propose moves.</li>
        </ul>
      </section>

      <section className="card">
        <div className="card-header"><h2 className="card-title">Built on real parts</h2></div>
        <ul className="small soft tips" style={{ marginBottom: 0 }}>
          <li>
            <strong>Stockfish 19</strong> compiled to WebAssembly, used for analysis and the practice bot.
            Stockfish is licensed under the{' '}
            <a href="https://www.gnu.org/licenses/gpl-3.0.html" target="_blank" rel="noreferrer">GNU GPL v3.0</a>;
            the unmodified engine build is served from this site and its source is available from the
            Stockfish project.
          </li>
          <li><strong>PostgreSQL</strong> for the ledger, match state and clocks; double-entry, exactly-once settlement.</li>
          <li>
            <strong>Compliance-first rails</strong>: licensed operators, age verification and payment providers
            are configured on the server and switched on only when approved. Until then the app runs in free
            mode and refuses real-money play rather than half-enabling it.
          </li>
        </ul>
      </section>

      <section className="card">
        <div className="card-header"><h2 className="card-title">Where the product is</h2></div>
        <ol className="timeline">
          {TIMELINE.map((item) => (
            <li key={item.title}>
              <span className="pill">{item.when}</span>
              <div>
                <strong>{item.title}</strong>
                <p className="small muted" style={{ margin: '.15rem 0 0' }}>{item.text}</p>
              </div>
            </li>
          ))}
        </ol>
      </section>

      <section className="card">
        <div className="card-header"><h2 className="card-title">How to reach a human</h2></div>
        <p className="small soft">
          Support runs through the in-app form so that every report arrives with the browser, route and
          connection details needed to reproduce it. You get a reference code immediately and a reply
          within 24 hours on working days.
        </p>
        <div className="row" style={{ flexWrap: 'wrap', gap: '.5rem' }}>
          <Link className="btn btn-primary" to="/support">Open support</Link>
          <Link className="btn" to="/help">Read the help centre</Link>
        </div>
        <p className="tiny muted" style={{ marginBottom: 0 }}>
          Fair-play and payment disputes are reviewed by a person; automated sanctions are never applied
          without an audit record.
        </p>
      </section>
    </div>
  );
}
