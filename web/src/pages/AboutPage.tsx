import { Link } from 'react-router-dom';
import { PageHeader } from '../components/PageHeader';

export function AboutPage() {
  return <div className="container">
    <PageHeader eyebrow="About Rookstone Arena" title="Chess built around trust" description="A Zimbabwe-built chess platform focused on direct competition, transparent rules and player-first safeguards." />
    <div className="split">
      <section className="card"><h2>Made in Zimbabwe</h2><p className="soft">Rookstone Arena is built in Bulawayo and Chegutu under BT Software Solutions by Bongani Tatenda Tshuma (<strong>bykimtann</strong>), Board 1 for the Zimbabwe School of Mines chess team.</p><p className="small muted">We do not publish private contact details or personal dates of birth on this page.</p></section>
      <section className="card"><h2>What we are building</h2><ul className="stack"><li>Head-to-head matches, with a clearly disclosed 5% pot fee where competitions are authorised.</li><li>Server-authoritative moves, clocks and results.</li><li>Stockfish 19 WASM analysis under GPL-3.0.</li><li>Compliance-first payment rails that remain disabled until approvals and eligibility checks allow them.</li></ul><Link className="btn btn-primary" to="/play">Explore the arena</Link></section>
    </div>
  </div>;
}
