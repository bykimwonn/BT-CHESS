/**
 * How good the connection is, measured — never guessed and never polled for.
 *
 * Every request the app already makes (`api()` in `lib/api.ts`) reports how long
 * it took, and the realtime layer reports its own ping. This module keeps the
 * last few dozen samples and reduces them to one of four states. There is no
 * `/health` loop: a page that is already talking to the server does not need to
 * ask it whether it is there.
 *
 * The rule that matters most: a *recent failed request* outranks a fast average,
 * because the player's next tap is the thing that will fail. One success clears
 * it, so the bars do not stay red after a blip.
 */

export type ConnectionQuality = 'good' | 'slow' | 'weak' | 'offline';

export interface ConnectionState {
  quality: ConnectionQuality;
  /** Bars to draw: 4 good, 3 good, 2 slow, 1 weak, 0 offline. */
  bars: number;
  /** Median round trip of recent successful requests, or null before the first. */
  latencyMs: number | null;
  /** The sentence the popover shows. Plain English, never an error string. */
  label: string;
  /** Detail line: what the number means. */
  detail: string;
  /** True when the browser itself says it is offline. */
  offline: boolean;
  /** Increments on every change, so a component can animate a transition. */
  version: number;
}

const SAMPLE_LIMIT = 24;
/** A failure older than this stops colouring the indicator. */
const FAILURE_MEMORY_MS = 20_000;

const samples: number[] = [];
let failedAt: number | null = null;
/**
 * When a request last came back. `navigator.onLine` is a guess made by the
 * browser about a network interface, and it is wrong often enough to matter: a
 * laptop behind a captive portal, a phone that has signal but no route, and —
 * the case this build was fixing — an embedded browser that reports `false` while
 * happily talking to the server. A response that actually arrived is evidence;
 * `onLine` is a rumour. The rumour only colours the indicator when it agrees with
 * what we are seeing (nothing coming back).
 */
let lastSuccessAt: number | null = null;
/** How recently a success keeps the indicator out of the offline state. */
const SUCCESS_PROOF_MS = 60_000;
let version = 0;
const listeners = new Set<() => void>();

function browserOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

/** True only when the browser says so *and* nothing has come back recently. */
function confidentOffline(): boolean {
  if (!browserOffline()) return false;
  return lastSuccessAt === null || Date.now() - lastSuccessAt > SUCCESS_PROOF_MS;
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

function state(): ConnectionState {
  const offline = confidentOffline();
  const latencyMs = median(samples);
  const recentlyFailed = failedAt !== null && Date.now() - failedAt < FAILURE_MEMORY_MS;
  let quality: ConnectionQuality;
  if (offline) quality = 'offline';
  else if (recentlyFailed) quality = 'weak';
  else if (latencyMs === null) quality = 'good';
  else if (latencyMs < 250) quality = 'good';
  else if (latencyMs <= 700) quality = 'slow';
  else quality = 'weak';
  const bars = quality === 'offline' ? 0
    : quality === 'weak' ? 1
      : quality === 'slow' ? 2
        : latencyMs !== null && latencyMs < 150 ? 4 : 3;
  const label = quality === 'offline' ? 'You are offline'
    : quality === 'weak' ? 'Weak connection'
      : quality === 'slow' ? 'Slow connection'
        : 'Good connection';
  const detail = quality === 'offline'
    ? 'Anything you send will queue until you are back.'
    : latencyMs === null
      ? 'Waiting for the first reply from the server.'
      : quality === 'weak'
        ? recentlyFailed
          ? 'The last request did not get through. We are retrying quietly.'
          : `About ${formatMs(latencyMs)} round trip.`
        : `~${formatMs(latencyMs)} round trip to the server.`;
  return { quality, bars, latencyMs, label, detail, offline, version };
}

/** `0.14s` and `1.2s` read better than `140ms` and `1234ms` in a popover. */
export function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
}

function emit(): void {
  version += 1;
  snapshot = state();
  for (const listener of listeners) listener();
}

/** Report a successful round trip, in milliseconds. Ignored when nonsensical. */
export function recordLatency(ms: number): void {
  if (!Number.isFinite(ms) || ms < 0 || ms > 120_000) return;
  // A reply arrived, whatever the browser's `onLine` flag believes.
  lastSuccessAt = Date.now();
  samples.push(Math.round(ms));
  if (samples.length > SAMPLE_LIMIT) samples.shift();
  failedAt = null;
  emit();
}

/** Report a request that never reached the server. */
export function recordFailure(): void {
  failedAt = Date.now();
  emit();
}

/** Clear the failure colour without a successful sample (e.g. after a retry). */
export function clearFailure(): void {
  if (failedAt === null) return;
  failedAt = null;
  emit();
}

/**
 * The current state, with a stable identity between changes so it can be handed
 * straight to `useSyncExternalStore` without re-rendering forever.
 */
let snapshot: ConnectionState = state();

export function connectionState(): ConnectionState {
  return snapshot;
}

export function subscribeConnection(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Test and diagnostics helper: forget every sample. */
export function resetConnection(): void {
  samples.length = 0;
  failedAt = null;
  lastSuccessAt = null;
  emit();
}

// Paint the first snapshot with whatever the browser already knows.
emit();
snapshot = state();

if (typeof window !== 'undefined') {
  // The browser's own online/offline events are the only ones we listen for, and
  // they cost nothing.
  window.addEventListener('online', () => emit());
  window.addEventListener('offline', () => emit());
}
