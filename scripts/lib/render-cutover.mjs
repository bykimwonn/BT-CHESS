/**
 * Two deployment shapes for the same app.
 *
 * A) Vercel serves the SPA and proxies every /api path to the single Express
 *    serverless function (api/index.ts). This is what ships today.
 * B) Vercel serves the SPA, keeps the function as the **mail edge**, and proxies
 *    everything else to Render:
 *
 *      /api/auth/(.*)        → Vercel function   (register, verify, reset, sign-in notice)
 *      /api/admin/email(.*)  → Vercel function   (mail diagnostics + test send)
 *      /api/(.*)             → https://<service>.onrender.com/api/$1
 *      /((?!api/).*)         → /index.html       (SPA fallback, always last)
 *
 * Why the split: Render's free instances cannot deliver SMTP mail reliably, and
 * email verification and password reset are load-bearing. Vercel has sent that
 * mail successfully all along, so it keeps the SMTP credentials and the paths
 * that send it. Render runs the database, sockets, clocks and engine with
 * EMAIL_PROVIDER=none, so it never half-sends a message. Both hosts share the
 * same DATABASE_URL and SESSION_SECRET, so a session created by either is valid
 * on the other.
 *
 * The cut-over is a pure transform so it can be unit tested and reverted without
 * anyone hand-editing JSON under deploy pressure.
 */

const API_FUNCTION = 'api/index.ts';

export const RENDER_HEALTH_PATH = '/api/health';

/**
 * Paths that must stay on Vercel because they send email. Order matters: these
 * are matched before the catch-all that points at Render.
 */
export const MAIL_EDGE_ROUTES = ['/api/auth/(.*)', '/api/admin/email(.*)'];

/**
 * The SPA fallback. It must never answer a request for build output: Vercel
 * applies a rewrite when no static file matches, so a missing hashed chunk used
 * to come back as index.html with a 200 text/html status. The browser then
 * refuses to execute it as a module and the app never boots — a splash that
 * hangs until someone clears their site data. Excluding the asset directories
 * makes a missing chunk a plain 404 instead.
 */
export const SPA_FALLBACK_SOURCE = '/((?!api/|assets/|pieces/|engine/).*)';

/** Validate a Render service URL and normalise it to an origin. */
export function normaliseRenderUrl(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') throw new Error('A Render service URL is required');
  let url;
  try { url = new URL(raw.trim()); } catch { throw new Error(`Not a valid URL: ${raw}`); }
  if (url.protocol !== 'https:') throw new Error('The Render service URL must use https');
  if (url.pathname !== '/' || url.search || url.hash) throw new Error('Use the bare origin, e.g. https://rookstone-api.onrender.com');
  return url.origin;
}

/** The SPA fallback carried over from the current config (or the canonical one). */
function spaFallback(config) {
  const spa = (config.rewrites ?? []).find((rule) => rule.destination === '/index.html') ?? {
    source: SPA_FALLBACK_SOURCE, destination: '/index.html',
  };
  return { ...spa, source: SPA_FALLBACK_SOURCE };
}

/**
 * Shape B: the Vercel function is kept for mail, everything else /api goes to
 * Render, SPA fallback last.
 * @param {Record<string, any>} config parsed vercel.json
 * @param {string} renderUrl e.g. https://rookstone-api.onrender.com
 */
export function toRenderConfig(config, renderUrl) {
  const origin = normaliseRenderUrl(renderUrl);
  const next = structuredClone(config);
  // The function stays deployed on purpose: it is the only host allowed to send
  // verification and reset mail. It never sees a non-mail route after this.
  next.functions = { ...(next.functions ?? {}), [API_FUNCTION]: { maxDuration: 60 } };
  next.rewrites = [
    ...MAIL_EDGE_ROUTES.map((source) => ({ source, destination: '/api' })),
    // Express must see the original path, so the whole suffix is forwarded.
    { source: '/api/(.*)', destination: `${origin}/api/$1` },
    spaFallback(next),
  ];
  return next;
}

/**
 * Shape A: the serverless function answers every /api path. Used for rollback
 * and for every preview deployment that has no Render service behind it.
 */
export function toLocalConfig(config) {
  const next = structuredClone(config);
  next.functions = { ...(next.functions ?? {}), [API_FUNCTION]: { maxDuration: 60 } };
  next.rewrites = [
    { source: '/api/(.*)', destination: '/api' },
    spaFallback(next),
  ];
  return next;
}

/** Which shape a config is in, for docs, scripts and the deploy test. */
export function apiMode(config) {
  const rewrites = config.rewrites ?? [];
  if (rewrites.some((rule) => /^https:\/\//.test(rule.destination ?? ''))) return 'render';
  if (rewrites.some((rule) => /^\/api/.test(rule.source ?? '') && rule.destination === '/api')) return 'function';
  return 'none';
}

/** The mail routes currently answered by the Vercel function. */
export function mailEdgeRules(config) {
  return (config.rewrites ?? []).filter((rule) => MAIL_EDGE_ROUTES.includes(rule.source));
}

/** The rule that sends the non-mail part of /api somewhere. */
export function apiCatchAll(config) {
  return (config.rewrites ?? []).find((rule) => /^\/api/.test(rule.source ?? '') && !MAIL_EDGE_ROUTES.includes(rule.source));
}

/** Every invariant both shapes must keep, asserted by the deploy test. */
export function validateConfig(config) {
  const problems = [];
  const mode = apiMode(config);
  if (mode === 'none') problems.push('an /api rewrite must exist');
  const rewrites = config.rewrites ?? [];

  if (rewrites.at(-1)?.destination !== '/index.html') problems.push('the SPA fallback must be last');
  if (!String(rewrites.at(-1)?.source ?? '').includes('(?!api')) problems.push('the SPA fallback must exclude /api');
  // Build output must 404 when it is missing, never come back as the SPA's HTML.
  if (!String(rewrites.at(-1)?.source ?? '').includes('assets/')) problems.push('the SPA fallback must exclude build output (/assets)');

  if (mode === 'function') {
    if (!config.functions?.[API_FUNCTION]) problems.push('the function shape must declare api/index.ts');
    if (rewrites[0]?.destination !== '/api') problems.push('the function shape must route /api to the function first');
    return { mode, problems };
  }

  // ---------------------------------------------------------------- render
  // The mail edge is the whole reason the function survives the cut-over.
  if (!config.functions?.[API_FUNCTION]) {
    problems.push('a Render cut-over must keep api/index.ts as the mail edge (Render cannot send SMTP mail)');
  }
  const mailRules = mailEdgeRules(config);
  for (const source of MAIL_EDGE_ROUTES) {
    const rule = mailRules.find((entry) => entry.source === source);
    if (!rule) problems.push(`mail route ${source} must stay on the Vercel function`);
    else if (rule.destination !== '/api') problems.push(`mail route ${source} must route to the Vercel function, not ${rule.destination}`);
  }
  const catchAllIndex = rewrites.findIndex((rule) => /^https:\/\//.test(rule.destination ?? ''));
  // Anything matched after the Render catch-all would never be reached. Vercel
  // evaluates rewrites in order, so the mail edge must come first.
  const catchAll = rewrites[catchAllIndex];
  if (!catchAll?.destination?.endsWith('/api/$1')) {
    problems.push('the Render rewrite must forward the path suffix');
  } else if (catchAll.source !== '/api/(.*)') {
    problems.push(`the Render catch-all must be /api/(.*), not ${catchAll.source}`);
  }
  const lastMailIndex = Math.max(-1, ...mailRules.map((rule) => rewrites.indexOf(rule)));
  if (catchAllIndex !== -1 && lastMailIndex > catchAllIndex) {
    problems.push('mail routes must be matched before the Render catch-all');
  }
  const apiRuleCount = rewrites.filter((rule) => /^\/api/.test(rule.source ?? '')).length;
  if (apiRuleCount !== MAIL_EDGE_ROUTES.length + 1) {
    problems.push(`expected ${MAIL_EDGE_ROUTES.length} mail routes plus one Render catch-all, found ${apiRuleCount} /api rules`);
  }
  return { mode, problems };
}
