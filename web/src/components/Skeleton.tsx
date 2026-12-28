/**
 * Shimmer placeholders. They exist so a slow route shows the shape of the page
 * instead of a spinner on an empty background, and so layout does not jump when
 * the data lands.
 */
export function SkeletonBlock({ height = 16, width = '100%', radius = 8 }: { height?: number | string; width?: string; radius?: number }) {
  return <span className="skeleton" style={{ height, width, borderRadius: radius }} aria-hidden="true" />;
}

export function SkeletonLine({ width = '100%' }: { width?: string }) {
  return <span className="skeleton skeleton-line" style={{ width }} aria-hidden="true" />;
}

/** A stack of cards, matching the lobby/leaderboard/list layouts. */
export function SkeletonCards({ count = 3, height = 96 }: { count?: number; height?: number }) {
  return (
    <div className="stack" role="status" aria-live="polite" aria-label="Loading">
      {Array.from({ length: count }, (_, index) => (
        <div className="card skeleton-card" key={index} style={{ minHeight: height }}>
          <SkeletonLine width="38%" />
          <SkeletonLine width="72%" />
          <SkeletonLine width="54%" />
        </div>
      ))}
    </div>
  );
}

/** Two-column page skeleton: list on the left, sidebar on the right. */
export function SkeletonSplit() {
  return (
    <div className="split" role="status" aria-live="polite" aria-label="Loading">
      <SkeletonCards count={3} />
      <div className="stack">
        <SkeletonCards count={2} height={140} />
      </div>
    </div>
  );
}

export function SkeletonProfile() {
  return (
    <div className="stack" role="status" aria-live="polite" aria-label="Loading profile">
      <div className="card skeleton-card" style={{ minHeight: 130 }}>
        <div className="row" style={{ alignItems: 'center' }}>
          <span className="skeleton skeleton-avatar" aria-hidden="true" />
          <div className="stack" style={{ gap: '.4rem', flex: 1 }}>
            <SkeletonLine width="30%" />
            <SkeletonLine width="55%" />
          </div>
        </div>
      </div>
      <div className="grid-3">
        <SkeletonCards count={1} height={90} />
        <SkeletonCards count={1} height={90} />
        <SkeletonCards count={1} height={90} />
      </div>
      <SkeletonCards count={2} height={120} />
    </div>
  );
}
