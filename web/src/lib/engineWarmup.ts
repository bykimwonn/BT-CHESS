/**
 * Warm the Stockfish assets — without starting an engine.
 *
 * The old version spun up a second worker on idle, which downloaded *and
 * compiled* the 1.8 MB WASM in parallel with the real analysis worker. On a
 * phone that doubled the memory pressure and could push the real worker past
 * its handshake window, which is exactly how "Unavailable" happened. Warming the
 * HTTP cache gives the same head start for a fraction of the cost.
 *
 * Only on an explicitly fast, unmetered connection.
 */
const ASSETS = [
  '/engine/stockfish-19-lite-single.js',
  '/engine/stockfish-19-lite-single.wasm',
];
let warmed = false;

interface ConnectionLike { effectiveType?: string; saveData?: boolean }

export function shouldWarmEngine(): boolean {
  if (typeof navigator === 'undefined') return false;
  const connection = (navigator as Navigator & { connection?: ConnectionLike }).connection;
  if (!connection) return false;
  if (connection.saveData) return false;
  // '4g' is the only label that reliably means "fast enough to spend 2 MB".
  return connection.effectiveType === '4g';
}

export async function warmEngine(): Promise<void> {
  if (warmed || typeof window === 'undefined') return;
  if (!shouldWarmEngine()) return;
  warmed = true;
  await Promise.all(ASSETS.map((url) => fetch(url, { cache: 'force-cache' }).catch(() => undefined)));
}

export function warmEngineWhenIdle(): void {
  if (typeof window === 'undefined') return;
  // Strictly bot/analysis routes: the WASM must never download on /, /play or
  // /auth, however fast the connection claims to be. Those boards boot their own
  // worker on mount; this only warms the HTTP cache ahead of the first move.
  const path = window.location.pathname;
  if (!path.startsWith('/bots') && !path.startsWith('/analysis') && !path.startsWith('/train')) return;
  const schedule = (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
  if (typeof schedule === 'function') schedule(() => { void warmEngine(); }, { timeout: 5000 });
  else window.setTimeout(() => { void warmEngine(); }, 3000);
}
