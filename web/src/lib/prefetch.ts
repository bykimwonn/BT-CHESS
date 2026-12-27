import type { QueryClient } from '@tanstack/react-query';
import { api } from './api';

/**
 * Warm the data a navigation will need while the player is still deciding.
 *
 * These are deliberately the same queryKeys the pages use, so a hover or an
 * idle moment turns into a page that paints with content instead of a spinner.
 * Everything here is a public GET with a shared server cache; nothing private is
 * fetched before the user asks for it.
 */
const ROUTE_QUERIES: Record<string, Array<{ key: unknown[]; url: string }>> = {
  // Key must match PlayPage exactly (it derives the string from its filters), or
  // the prefetched entry would sit unused next to a fresh fetch.
  '/play': [{ key: ['challenges', 'sort=newest'], url: '/challenges?sort=newest' }],
  '/competitions': [{ key: ['platform-status'], url: '/status' }],
  '/puzzles': [{ key: ['puzzles'], url: '/puzzles' }],
  '/leaderboard': [{ key: ['leaderboard'], url: '/leaderboard?limit=100' }],
};

function warm(queryClient: QueryClient, url: string, key: unknown[]): void {
  if (queryClient.getQueryData(key)) return;
  void queryClient.prefetchQuery({
    queryKey: key,
    queryFn: () => api(url),
    staleTime: 30_000,
  }).catch(() => undefined);
}

export function prefetchRoute(to: string, queryClient: QueryClient): void {
  const path = to.split('?')[0];
  for (const entry of ROUTE_QUERIES[path] ?? []) warm(queryClient, entry.url, entry.key);
}

/** Called once after the first paint so the shell is never competing for the network. */
export function prefetchIdle(queryClient: QueryClient): void {
  const run = () => {
    warm(queryClient, '/status', ['platform-status']);
    prefetchRoute('/play', queryClient);
    prefetchRoute('/puzzles', queryClient);
  };
  const schedule = (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void }).requestIdleCallback;
  if (typeof schedule === 'function') schedule(run, { timeout: 2500 });
  else window.setTimeout(run, 1200);
}
