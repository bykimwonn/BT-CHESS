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
            shows must be what the server can prove. It is designed and built in Harare, Zimbabwe, and
            plays the same everywhere.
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
