import { Link } from 'react-router-dom';
import { Icon } from '../components/Icon';

/**
 * About. Human and player-facing: what the app is, why it is fair, and who builds
 * it. Infrastructure details belong in /legal and the wallet receipt, not here.
 */
const REASONS = [
  {
    icon: 'shield',
    title: 'Real opponents, real ratings',
    text: 'Play a friend or take an open challenge in seconds. Every rated game moves your Elo against another person — never a bot dressed up as one.',
  },
  {
    icon: 'puzzle',
    title: 'Practice & improve, free',
    text: 'Unlimited puzzles, an eight-level sparring partner and an instant review of your finished games. Free chess never needs a wallet.',
  },
  {
    icon: 'trophy',
    title: 'Optional staked matches',
    text: 'Agree a stake, see the exact 5% pot fee and your payout before you accept, and let the winner collect when the game ends. Draws refund both sides.',
  },
];

export function AboutPage() {
  return (
    <div className="container stack about-page">
      <section className="about-hero">
        <img className="about-mark" src="/brand-mark.png" alt="" width={72} height={72} />
        <div>
          <span className="eyebrow">About</span>
          <h1>Real chess. Fair play. Built in Zimbabwe.</h1>
          <p className="hero-lead">
            UniChess is online chess for people who care about the result. Play rated games in real time,
            sharpen your game with free puzzles and analysis, and opt into a cash match only if you want one.
          </p>
          <div className="row" style={{ flexWrap: 'wrap', gap: '.5rem' }}>
            <Link className="btn btn-primary" to="/play"><Icon name="play" size={16} /> Play now</Link>
            <Link className="btn" to="/puzzles"><Icon name="puzzle" size={16} /> Solve puzzles</Link>
          </div>
        </div>
      </section>

      <section aria-labelledby="about-why">
        <div className="section-head">
          <div><span className="eyebrow">Why players stay</span><h2 id="about-why">Why players choose UniChess</h2></div>
        </div>
        <div className="grid-3">
          {REASONS.map((reason) => (
            <article className="card feature-card" key={reason.title}>
              <div className="feature-icon"><Icon name={reason.icon} size={22} /></div>
              <h3>{reason.title}</h3>
              <p className="small soft">{reason.text}</p>
            </article>
          ))}
        </div>
      </section>

      <section className="card about-founder">
        <div className="card-header"><h2 className="card-title">Who builds it</h2></div>
        <div className="about-founder-grid">
          <div className="row" style={{ gap: '.75rem', alignItems: 'flex-start' }}>
            <span className="avatar" style={{ width: 56, height: 56, fontSize: '1.5rem' }} aria-hidden="true">B</span>
            <div>
              <strong style={{ fontSize: '1.05rem' }}>Bongani Tshuma</strong>
              <p className="small soft" style={{ margin: '.25rem 0 0' }}>
                Founder of <strong>BT Software Solutions</strong>, the studio behind UniChess. A
                competitive chess player based in Zimbabwe, he builds the board, the ratings and the
                wallet in-house — one product, not a white label.
              </p>
            </div>
          </div>
          <dl className="about-facts">
            <div><dt>Studio</dt><dd>BT Software Solutions</dd></div>
            <div><dt>Product</dt><dd>UniChess</dd></div>
            <div><dt>Founder</dt><dd>Bongani Tshuma</dd></div>
            <div><dt>Based in</dt><dd>Zimbabwe</dd></div>
            <div><dt>Plays</dt><dd>Competitive chess</dd></div>
          </dl>
        </div>
      </section>

      <section className="card" aria-labelledby="about-help">
        <div className="card-header"><h2 className="card-title" id="about-help">Need help?</h2></div>
        <p className="small soft" style={{ marginTop: 0 }}>
          Ask a question, report a game or read the rules. Support runs through the in-app form so every
          report arrives with the details needed to look into it, and a person replies.
        </p>
        <div className="row-wrap">
          <Link className="btn btn-primary" to="/support"><Icon name="support" size={16} /> Contact support</Link>
          <Link className="btn" to="/help"><Icon name="help" size={16} /> Help centre</Link>
          <Link className="btn btn-ghost" to="/legal">Policies &amp; terms</Link>
        </div>
      </section>
    </div>
  );
}
