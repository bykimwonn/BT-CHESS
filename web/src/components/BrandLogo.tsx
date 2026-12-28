import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';

type BrandSize = 'sm' | 'md' | 'lg';

const SIZES: Record<BrandSize, { mark: number; className: string }> = {
  sm: { mark: 28, className: 'brand brand-sm' },
  md: { mark: 36, className: 'brand brand-md' },
  lg: { mark: 52, className: 'brand brand-lg' },
};

/**
 * The one UniChess lockup: the approved mark (knight inside the coloured grid)
 * plus the wordmark. It is the same artwork the player installs, so the header,
 * footer, auth card and loading fallback never drift from the home-screen icon.
 * The bitmap (not the SVG favicon) is used here because it is a third of the
 * bytes and every placement is under 60px.
 *
 * `to` renders it as the home link; omit it for decorative placements.
 */
export function BrandLogo({
  size = 'md', to, wordmark = true, tagline, className = '', children,
}: {
  size?: BrandSize;
  to?: string;
  wordmark?: boolean;
  tagline?: string;
  className?: string;
  children?: ReactNode;
}) {
  const preset = SIZES[size];
  const content = (
    <>
      <img
        className="brand-mark"
        src="/brand-mark.png"
        width={preset.mark}
        height={preset.mark}
        alt=""
        aria-hidden="true"
        // The wordmark carries the name; a decorative duplicate would be read twice.
        decoding="async"
      />
      {wordmark && (
        <span className="brand-text">
          <strong>UniChess</strong>
          {tagline ? <span>{tagline}</span> : null}
        </span>
      )}
      {children}
    </>
  );
  const combined = `${preset.className} ${className}`.trim();
  if (!to) return <span className={combined}>{content}</span>;
  return <Link to={to} className={combined} aria-label="UniChess home">{content}</Link>;
}
