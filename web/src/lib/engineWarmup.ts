/**
 * Warm Stockfish in the background — but only when it is kind to the network.
 * The WASM engine is ~2 MB; downloading it on a metered connection to save a few
 * hundred milliseconds later is a bad trade, so we check the Network Information
 * API first and stay silent when it is absent or slow.
 */
const ENGINE_URL = '/engine/stockfish-19-lite-single.js';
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

export function warmEngine(): void {
  if (warmed || typeof window === 'undefined') return;
  if (!shouldWarmEngine()) return;
  warmed = true;
  try {
    const worker = new Worker(ENGINE_URL);
    const done = () => { worker.terminate(); };
    worker.onmessage = (event: MessageEvent<string>) => {
      if (String(event.data).includes('uciok')) done();
    };
    worker.onerror = done;
    worker.postMessage('uci');
    // A warm-up must never keep a worker alive longer than a few seconds.
    window.setTimeout(done, 8000);
  } catch { warmed = false; }
}

export function warmEngineWhenIdle(): void {
  if (typeof window === 'undefined') return;
  const schedule = (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
  if (typeof schedule === 'function') schedule(() => warmEngine(), { timeout: 5000 });
  else window.setTimeout(() => warmEngine(), 3000);
}
