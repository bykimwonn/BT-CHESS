import { Link } from 'react-router-dom';
import { ExhibitionBoard } from './ExhibitionBoard';
import { useExhibitions } from '../features/bots/useExhibitions';
import { useMediaQuery } from '../lib/useMediaQuery';

/**
 * "Live now" — the bot exhibition boards, in one place.
 *
 * The lobby, the signed-in dashboard and the public landing page all show the
 * same thing, so they share one component: a heading with the LIVE pill, the
 * boards themselves (one on a phone, all three on a wide screen) and an honest
 * empty state with a retry button. It is a board, never a video: the position
 * comes from the server's schedule and it advances without any controls.
 */
export function LiveNowStrip({
  heading = 'Live now',
  subtitle,
  bare = false,
  className = '',
  testId = 'live-now',
}: {
  heading?: string;
  subtitle?: string;
  /** Render without the card shell, for pages that own their own grid area. */
  bare?: boolean;
  className?: string;
  testId?: string;
}) {
  const isMobile = useMediaQuery('(max-width: 767px)');
  const exhibitions = useExhibitions(true);
  const boards = isMobile ? exhibitions.boards.slice(0, 1) : exhibitions.boards;

  const shell = [bare ? 'watch-live' : 'card live-now', className].filter(Boolean).join(' ');

  return (
    <section className={shell} aria-label="Watch live" data-testid={testId}>
      {bare ? (
        // One line at 390px: the heading, the red LIVE dot and the way to the
        // full hall. Three items, never wrapped — the old heading row dropped
        // "All boards" onto its own line and cost the live card 30px.
        <div className="section-head section-head-one-line">
          <h2>{heading}</h2>
          <span className="live-pill"><span className="live-dot" aria-hidden="true" /> LIVE</span>
          <Link className="section-head-link" to="/exhibitions">All boards <span aria-hidden="true">→</span></Link>
        </div>
      ) : (
        <div className="card-header">
          <div>
            <h2 className="card-title">{heading}</h2>
            {subtitle && <p className="card-subtitle">{subtitle}</p>}
          </div>
          <div className="live-now-actions">
            <span className="live-pill"><span className="live-dot" aria-hidden="true" /> LIVE</span>
            <Link className="btn btn-sm btn-pill" to="/exhibitions">All boards</Link>
          </div>
        </div>
      )}

      {boards.length ? (
        <div className={`watch-grid ${boards.length > 1 ? 'many' : ''}`}>
          {boards.map((board) => <ExhibitionBoard key={board.timeControl} board={board} />)}
        </div>
      ) : (
        <div className={bare ? 'card watch-empty' : 'watch-empty'}>
          <strong>{exhibitions.error ? 'The live boards could not load.' : 'No live games right now.'}</strong>
          <p className="tiny muted" style={{ margin: '.2rem 0 .5rem' }}>
            {exhibitions.error
              ? 'Check your connection, then try again — the boards carry on either way.'
              : 'The boards start themselves every few seconds — try again in a moment.'}
          </p>
          <button className="btn btn-sm" onClick={exhibitions.refresh} disabled={exhibitions.loading}>
            {exhibitions.loading ? 'Loading…' : 'Refresh'}
          </button>
        </div>
      )}
    </section>
  );
}
