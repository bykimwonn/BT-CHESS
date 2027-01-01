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
/**
 * Code-split routes are fetched on hover/focus, so the chunk is already in the
 * browser cache when the click happens. These match the lazy() imports in App.
 */
const ROUTE_CHUNKS: Record<string, () => Promise<unknown>> = {
  '/analysis': () => import('../pages/AnalysisPage'),
  '/train': () => import('../pages/TrainPage'),
  '/boards': () => import('../pages/BoardsPage'),
  '/wallet': () => import('../pages/WalletPage'),
  '/admin': () => import('../pages/AdminPage'),
  '/agent': () => import('../pages/AgentPage'),
  '/exhibitions': () => import('../pages/ExhibitionsPage'),
  '/settings': () => import('../pages/SettingsPage'),
  // A bot link always carries the bot id segment, so match it by prefix below.
  '/bots/': () => import('../pages/BotGamePage'),
};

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
  // Chunk first (network), then the data (cache) — both are best effort.
  void (ROUTE_CHUNKS[path]?.() ?? (path.startsWith('/bots/') ? ROUTE_CHUNKS['/bots/']?.() : undefined))
    ?.catch(() => undefined);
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
