import { BrandLogo } from './BrandLogo';

/**
 * The in-app twin of the pre-React splash: same mark, same wordmark, same
 * breathing room. Used by `Suspense` for lazy routes and by the auth check, so
 * the handoff from the HTML splash to React never looks like a second brand.
 */
export function AppLoading({ label = 'Loading UniChess…', compact = false }: { label?: string; compact?: boolean }) {
  return (
    <div className={`app-loading ${compact ? 'app-loading-compact' : ''}`} role="status" aria-live="polite">
      <BrandLogo size={compact ? 'md' : 'lg'} />
      <span className="app-loading-bar" aria-hidden="true"><span /></span>
      <span className="tiny muted">{label}</span>
    </div>
  );
}
