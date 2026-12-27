/**
 * Two deployment shapes for the same app.
 *
 * A) Vercel serves the SPA and proxies every /api path to the single Express
 *    serverless function (api/index.ts). This is what ships today.
 * B) Vercel serves the SPA and proxies every /api path to Render. Express runs
 *    on Render with the same DATABASE_URL and SESSION_SECRET; the function is
 *    removed so nothing can silently answer from a second, stale backend.
 *
 * The cut-over is a pure transform so it can be unit tested and reverted without
 * anyone hand-editing JSON under deploy pressure.
 */

const API_FUNCTION = 'api/index.ts';

export const RENDER_HEALTH_PATH = '/api/health';

/** Validate a Render service URL and normalise it to an origin. */
export function normaliseRenderUrl(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') throw new Error('A Render service URL is required');
  let url;
  try { url = new URL(raw.trim()); } catch { throw new Error(`Not a valid URL: ${raw}`); }
  if (url.protocol !== 'https:') throw new Error('The Render service URL must use https');
  if (url.pathname !== '/' || url.search || url.hash) throw new Error('Use the bare origin, e.g. https://rookstone-api.onrender.com');
  return url.origin;
}

function withoutApiRules(config) {
  const rewrites = (config.rewrites ?? []).filter((rule) => !/^\/api(\/|$)/.test(rule.source ?? ''));
  return rewrites;
}

/**
 * Shape B: no serverless function, /api rewritten to Render, SPA fallback last.
 * @param {Record<string, any>} config parsed vercel.json
 * @param {string} renderUrl e.g. https://rookstone-api.onrender.com
 */
export function toRenderConfig(config, renderUrl) {
  const origin = normaliseRenderUrl(renderUrl);
  const next = structuredClone(config);
  delete next.functions;
  const spa = (next.rewrites ?? []).find((rule) => rule.destination === '/index.html') ?? {
    source: '/((?!api/).*)', destination: '/index.html',
  };
  // Express must see the original path, so the whole suffix is forwarded.
  next.rewrites = [
    { source: '/api/(.*)', destination: `${origin}/api/$1` },
    { ...spa, source: '/((?!api/).*)' },
  ];
  return next;
}

/**
 * Shape A: the serverless function answers /api. Used for rollback and for every
 * preview deployment that has no Render service behind it.
 */
export function toLocalConfig(config) {
  const next = structuredClone(config);
  next.functions = { ...(next.functions ?? {}), [API_FUNCTION]: { maxDuration: 60 } };
  const spa = (next.rewrites ?? []).find((rule) => rule.destination === '/index.html') ?? {
    source: '/((?!api/).*)', destination: '/index.html',
  };
  next.rewrites = [
    { source: '/api/(.*)', destination: '/api' },
    { ...spa, source: '/((?!api/).*)' },
  ];
  return next;
}

/** Which shape a config is in, for docs, scripts and the deploy test. */
export function apiMode(config) {
  const rule = (config.rewrites ?? []).find((entry) => /^\/api/.test(entry.source ?? ''));
  if (rule && /^https:\/\//.test(rule.destination ?? '')) return 'render';
  if (rule && rule.destination === '/api') return 'function';
  return 'none';
}

/** Every invariant both shapes must keep, asserted by the deploy test. */
export function validateConfig(config) {
  const problems = [];
  const mode = apiMode(config);
  if (mode === 'none') problems.push('an /api rewrite must exist');
  const rewrites = config.rewrites ?? [];
  if (rewrites.at(-1)?.destination !== '/index.html') problems.push('the SPA fallback must be last');
  if (!String(rewrites.at(-1)?.source ?? '').includes('(?!api')) problems.push('the SPA fallback must exclude /api');
  if (mode === 'render') {
    if (config.functions && Object.keys(config.functions).length) problems.push('a Render cut-over must remove the serverless function');
    const rule = rewrites.find((entry) => /^\/api/.test(entry.source ?? ''));
    if (!rule?.destination?.endsWith('/api/$1')) problems.push('the Render rewrite must forward the path suffix');
  }
  if (mode === 'function') {
    if (!config.functions?.[API_FUNCTION]) problems.push('the function shape must declare api/index.ts');
    if (rewrites[0]?.destination !== '/api') problems.push('the function shape must route /api to the function first');
  }
  return { mode, problems };
}
