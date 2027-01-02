import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse, type AuthenticationResponseJSON, type RegistrationResponseJSON } from '@simplewebauthn/server';
import { randomToken, sha256 } from '../services/ids.js';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { Chess, type Square } from 'chess.js';
import { formatCents, formatMoney, quoteTerms, LEDGER_BASE_CURRENCY, type PlatformStatus } from '../../shared/contracts.js';
import {
  challengeAcceptSchema, challengeCreateSchema, conversionQuoteSchema, depositSchema, eligibilityVerificationSchema,
  emailSchema, exchangeRateSchema, internationalProfileSchema, jurisdictionPolicySchema,
  matchmakingSchema, moveSchema, quoteSchema, registerSchema, resetSchema,
  tournamentCreateSchema, withdrawalSchema, passwordSchema, nationalIdSchema,
  sponsorFundSchema, prizeDecisionSchema, nationalIdDecisionSchema, fraudDecisionSchema, prizeAllocationSchema,
  usernameSchema, timeControlSchema,
} from '../../shared/validation.js';
import { env } from '../config/env.js';
import type { AppContext } from '../services/context.js';
import type { Row } from '../db/client.js';
import { audit } from '../services/audit.js';
import { notifyAdminEmail, adminAlertQueueStatus, drainAdminAlerts } from '../services/admin-alerts.js';
import { AppError, badRequest, conflict, forbidden, isUniqueViolation, notFound, unauthorized } from '../services/errors.js';
import { uuid } from '../services/ids.js';
import { CSRF_COOKIE, attachSession, findSession, parseCookies, requireAdmin, requireAgent, requireAuth, requireCsrf, type AuthedRequest } from '../auth/session.js';
import { validFen } from '../games/rules.js';
import { checkSolverMoves, solverMoveCount, verifySolution } from '../puzzles/service.js';
import { pickNextPuzzle } from '../puzzles/queue.js';
import { PROVISIONAL_DEVIATION, difficultyOf, rateAttempt, solveChance, type Glicko } from '../puzzles/rating.js';
import type { GameEvents } from '../games/service.js';
import { ProviderError } from '../payments/types.js';
import { createLogger } from '../services/logger.js';
import { verificationEmail } from '../services/email-templates.js';
const errorLog = createLogger();
import type { ProviderId } from '../payments/types.js';

/**
 * Game ids in URLs are public. A malformed id means "no such game", so the
 * public replay routes answer 404 instead of leaking a UUID validation error.
 */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type AsyncHandler = (req: AuthedRequest, res: Response, next: NextFunction) => Promise<unknown> | unknown;
const wrap = (fn: AsyncHandler) => (req: Request, res: Response, next: NextFunction) => {
  Promise.resolve(fn(req as AuthedRequest, res, next)).catch(next);
};
const user = (req: AuthedRequest) => {
  if (!req.auth) throw unauthorized();
  return req.auth;
};
const intParam = (value: unknown, fallback: number, max = 200): number => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), 0), max) : fallback;
};

const updateProfileSchema = z.object({
  displayName: z.string().trim().min(1).max(48).optional(),
  bio: z.string().trim().max(500).optional(),
  avatarUrl: z.string().trim().url().max(300).nullable().optional(),
  /** Optional year of birth; only used for FIDE's junior K = 40 rule. */
  birthYear: z.number().int().min(1900).max(new Date().getUTCFullYear()).nullable().optional(),
});
const notificationReadSchema = z.object({ id: z.string().uuid() });
const gameChatSchema = z.object({ text: z.string().trim().min(1).max(300) });
const fairPlayTelemetrySchema = z.object({
  events: z.array(z.object({
    type: z.enum([
      'visibility_hidden', 'visibility_visible', 'window_blur', 'window_focus',
      'viewport_resize', 'copy_attempt', 'contextmenu',
    ]),
    at: z.string().datetime().optional(),
    // The ply the event happened on. Bounded here; the service additionally
    // refuses a value beyond the game's own move count.
    atPly: z.number().int().min(0).max(10_000).optional(),
    durationMs: z.number().int().min(0).max(6 * 3_600_000).optional(),
    detail: z.object({
      significant: z.boolean().optional(),
      hasFocusedInput: z.boolean().optional(),
      width: z.number().int().min(0).max(20_000).optional(),
      height: z.number().int().min(0).max(20_000).optional(),
    }).partial().optional(),
  })).max(40),
});
const gameReportSchema = z.object({
  reason: z.enum(['engine-use', 'abuse', 'other']),
  note: z.string().trim().max(500).optional(),
});
const disputeSchema = z.object({ reason: z.string().trim().min(8).max(200), detail: z.string().trim().max(2000).default('') });
const analysisSchema = z.object({
  fen: z.string().trim().min(20).max(120),
  moves: z.array(z.string().regex(/^[a-h][1-8][a-h][1-8][qrbn]?$/)).max(200).default([]),
  depth: z.number().int().min(1).max(18).default(12),
  timeMs: z.number().int().min(50).max(5000).default(env.engineMaxTimeMs),
  multipv: z.number().int().min(1).max(5).default(1),
});
const testCreditSchema = z.object({ amountCents: z.number().int().min(50).max(10_000) });
const selfExcludeSchema = z.object({ confirm: z.literal(true), reason: z.string().trim().min(8).max(300) });
const adminActionSchema = z.object({
  confirm: z.literal(true), reason: z.string().trim().min(8).max(500),
});
// ------------------------------------------------------- cash-agent vouchers
const voucherIssueSchema = z.object({
  amountCents: z.number().int().min(100).max(10_000_000),
  playerUsername: z.string().trim().min(1).max(200).optional(),
  reference: z.string().trim().max(120).optional(),
  expiresMinutes: z.number().int().min(5).max(1440).optional(),
});
const voucherCodeSchema = z.object({
  code: z.string().trim().min(4).max(24),
  reference: z.string().trim().max(120).optional(),
});
const cashPayoutSchema = z.object({
  amountCents: z.number().int().min(500).max(10_000_000),
  agentCode: z.string().trim().min(3).max(12),
});
const cashAgentCreateSchema = adminActionSchema.extend({
  usernameOrEmail: z.string().trim().min(3).max(200),
  code: z.string().trim().min(3).max(12),
  name: z.string().trim().min(2).max(120),
  location: z.string().trim().max(160).optional(),
  voucherLimitCents: z.number().int().min(100).max(100_000_000).optional(),
  dailyDepositLimitCents: z.number().int().min(100).max(100_000_000).optional(),
  dailyPayoutLimitCents: z.number().int().min(100).max(100_000_000).optional(),
});
const cashAgentStatusSchema = adminActionSchema.extend({ status: z.enum(['active', 'suspended', 'closed']) });
const cashRemitSchema = adminActionSchema.extend({
  amountCents: z.number().int().min(1).max(100_000_000),
  reference: z.string().trim().min(2).max(120),
});
const cashCancelSchema = adminActionSchema.extend({ reason: z.string().trim().min(8).max(500) }).omit({ confirm: true });
const mobileMoneyProfileSchema = z.object({
  legalName: z.string().trim().min(2).max(120),
  mobileMoneyNumber: z.string().trim().regex(/^\+2637[0-9]{8}$/, 'Use +2637XXXXXXXX format.'),
  provider: z.enum(['ecocash','innbucks']),
});
const manualDepositSchema = mobileMoneyProfileSchema.extend({
  amountCents: z.number().int().min(100).max(10_000_000),
  approvalCode: z.string().trim().min(3).max(80),
});
const manualWithdrawalSchema = mobileMoneyProfileSchema.extend({
  amountCents: z.number().int().min(100).max(10_000_000),
  // The player must have seen the server-computed payout summary before the hold is placed.
  confirmed: z.literal(true),
});
const manualReviewSchema = z.object({ confirm: z.literal(true), reason: z.string().trim().min(8).max(500) });
const operatorProfileSchema = z.object({
  operatorName: z.string().trim().min(2).max(120),
  operatorNumber: z.string().regex(/^\+2637\d{8}$/),
});
// `providers` is optional so older admin clients that only send the single
// EcoCash pair keep working; the server then reuses the stored InnBucks pair.
const operatorSettingsSchema = z.object({
  operatorName: z.string().trim().min(2).max(120),
  operatorNumber: z.string().regex(/^\+2637\d{8}$/),
  supportPhone: z.string().trim().min(7).max(30),
  supportEmail: z.string().email().max(254),
  depositNotice: z.string().trim().min(5).max(160),
  withdrawalNotice: z.string().trim().min(5).max(160),
  providers: z.object({ ecocash: operatorProfileSchema, innbucks: operatorProfileSchema }).optional(),
});
const payoutFeeRuleSchema = z.object({
  providerFeeBps: z.number().int().min(0).max(10_000),
  imttBps: z.number().int().min(0).max(10_000),
  bufferCents: z.number().int().min(0).max(100_000),
});

/**
 * A puzzle row, plus the two things a player needs to judge it: how hard it is
 * and how likely *they* are to find it. Both come from the rating the puzzle has
 * earned from real attempts, never from a label typed next to it.
 */
function describePuzzle(
  item: { id: string; fen: string; theme: string; rating: number; source: string; plays?: number; solution_len?: number; deviation?: number },
  solverRating: number,
) {
  const solverMoves = Math.max(1, Math.ceil(Number(item.solution_len ?? 2) / 2));
  return {
    id: item.id,
    fen: item.fen,
    theme: item.theme,
    rating: Number(item.rating),
    source: item.source,
    plays: Number(item.plays ?? 0),
    deviation: Number(item.deviation ?? 0),
    solverMoves,
    difficulty: difficultyOf(Number(item.rating), solverMoves),
    solveChance: solveChance(solverRating, Number(item.rating)),
  };
}

/** One cookie out of a raw `Cookie` header, without pulling in cookie-parser. */
function cookieValue(header: string | undefined, name: string): string {
  if (!header) return '';
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(index + 1).trim()); } catch { return part.slice(index + 1).trim(); }
  }
  return '';
}

export function createApiRouter(ctx: AppContext): Router {
  const router = Router();
  const db = ctx.db;

  const globalLimiter = rateLimit({
    windowMs: 15 * 60_000, limit: 600, standardHeaders: 'draft-7', legacyHeaders: false,
    message: { error: { code: 'rate_limited', message: 'Too many requests' } },
  });
  const authLimiter = rateLimit({
    windowMs: 15 * 60_000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false,
    message: { error: { code: 'rate_limited', message: 'Too many authentication attempts' } },
  });
  const financialLimiter = rateLimit({
    windowMs: 15 * 60_000, limit: 60, standardHeaders: 'draft-7', legacyHeaders: false,
  });
  const analysisLimiter = rateLimit({
    windowMs: 60_000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false,
  });
  // Player search is the one endpoint that can enumerate accounts, so the
  // allowance is per minute and small: enough to type a name, not enough to walk
  // the alphabet for the whole user list.
  const searchLimiter = rateLimit({
    windowMs: 60_000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false,
    message: { error: { code: 'rate_limited', message: 'Too many searches. Wait a moment.' } },
  });
  // Telemetry is batched by the browser (a few events per batch), so this only
  // bounds a client that is behaving badly.
  const fairPlayTelemetryLimiter = rateLimit({
    windowMs: 60_000, limit: 90, standardHeaders: 'draft-7', legacyHeaders: false,
    message: { error: { code: 'rate_limited', message: 'Too many telemetry batches' } },
  });
  // A compromised administrator session must not be able to use the platform as
  // a bulk mail sender.
  const emailTestLimiter = rateLimit({
    windowMs: 15 * 60_000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false,
    message: { error: { code: 'rate_limited', message: 'Too many test emails requested' } },
  });
  router.use(globalLimiter);

  const authMiddleware = (req: Request, res: Response, next: NextFunction) => requireAuth(db, req, res, (error?: unknown) => {
    if (error) return next(error);
    const auth = (req as AuthedRequest).auth;
    const path = req.path;
    const protectedMutation = ['POST','PUT','PATCH','DELETE'].includes(req.method) && (/^\/(wallet|games|matches|competitions|tournaments|challenges|puzzles|matchmaking|blocks)/.test(path));
    if (auth?.mustChangePassword && protectedMutation) return next(new AppError(403, 'MUST_CHANGE_PASSWORD', 'Change your temporary password before using wallet or game actions.'));
    // A Google sign-up lands here before it has a name. Naming the player is the
    // first thing the page asks for, and the server says the same: play and money
    // wait until the account has an identity other players can see.
    if (auth?.needsUsername && protectedMutation) {
      return next(new AppError(403, 'USERNAME_REQUIRED', 'Choose your player name before playing or moving money. It takes one step.'));
    }
    next();
  });
  const csrfMiddleware = (req: Request, res: Response, next: NextFunction) => requireCsrf(db, req, res, next);
  /** Session when there is one, anonymous otherwise — never a 401. */
  const optionalAuth = (req: Request, res: Response, next: NextFunction) =>
    attachSession(db, req as AuthedRequest, res, next);
  const adminMiddleware = (req: Request, res: Response, next: NextFunction) => requireAdmin(db, req, res, (error?: unknown) => {
    if (error) return next(error);
    if ((req as AuthedRequest).auth?.mustChangePassword) return next(new AppError(403, 'MUST_CHANGE_PASSWORD', 'Change your temporary password before using administrator controls.'));
    next();
  });
  const agentMiddleware = (req: Request, res: Response, next: NextFunction) => requireAgent(db, req, res, next);
  const privileged = (req: Request, _res: Response, next: NextFunction) => {
    void (async () => {
      if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) || req.path.startsWith('/admin/passkeys/')) { next(); return; }
      // Non-production integration/dev environments do not have hardware
      // authenticators. Real deployments fail closed and require WebAuthn UV.
      if (!env.isProduction) { next(); return; }
      const actor = user(req as AuthedRequest);
      // A freshly bootstrapped administrator has a temporary password and no
      // device yet, so the step-up cannot be satisfied by definition. Rotating
      // that temporary password is the one action allowed without a passkey;
      // everything else, and any later rotation, still needs one.
      if (req.path === '/auth/change-password' && (req as AuthedRequest).auth?.mustChangePassword) {
        const owned = await db.query('SELECT 1 FROM admin_passkeys WHERE user_id=$1 LIMIT 1', [actor.id]);
        if (!owned.rows.length) { next(); return; }
      }
      const token = String(req.headers['x-admin-approval'] ?? '');
      if (!token) throw unauthorized('Approve this admin action with your registered passkey');
      const intent = `${req.method}:${req.path}:${sha256(JSON.stringify(req.body ?? {}))}`;
      const consumed = await db.query(
        `DELETE FROM admin_passkey_approvals WHERE token_hash=$1 AND user_id=$2 AND intent=$3 AND expires_at>now() RETURNING token_hash`,
        [sha256(token), actor.id, intent],
      );
      if (!consumed.rows.length) throw unauthorized('Passkey approval is missing, expired, or does not match this action');
      next();
    })().catch(next);
  };
  const adminPasswordStepUp = (req: Request, res: Response, next: NextFunction) => {
    if ((req as AuthedRequest).auth?.role !== 'admin') { next(); return; }
    privileged(req, res, next);
  };
  const protectedRoute = [authMiddleware, csrfMiddleware];
  const adminRoute = [adminMiddleware, csrfMiddleware, privileged];
  const agentRoute = [agentMiddleware, csrfMiddleware];

  // ---------------------------------------------------------------- health
  router.get('/health', wrap(async (_req, res) => {
    const result = await db.query('SELECT now() AS time');
    // `schema` is deliberately part of health: a database left behind the code
    // is a real outage for the features that touch the new columns, and it is
    // invisible from a plain "SELECT now()".
    res.json({
      status: 'ok',
      database: db.driver,
      time: result.rows[0]?.time,
      ...(ctx.schema ? { schema: ctx.schema } : {}),
    });
  }));

  // /api/status is hit by the landing page, the lobby and every mode switch,
  // and its body is entirely global (no per-request data). It now has three
  // layers: a 30s in-instance single-flight cache, a hard deadline on the DB
  // flags read (defaults on a cold/hung pool instead of a 500), and a short
  // edge cache — so the common case never invokes a function at all. The
  // engine probe is raced the same way: a status page must never hang 10s on
  // a Stockfish spawn (the live bug: 10.48s then HTTP 500 on Vercel).
  let statusCache: { at: number; body: PlatformStatus } | null = null;
  let statusInflight: Promise<PlatformStatus> | null = null;
  const STATUS_CACHE_MS = 30_000;
  const STATUS_FLAGS_TIMEOUT_MS = 2_000;
  const loadPlatformStatus = (): Promise<PlatformStatus> => {
    if (statusCache && Date.now() - statusCache.at < STATUS_CACHE_MS) return Promise.resolve(statusCache.body);
    if (!statusInflight) {
      statusInflight = (async (): Promise<PlatformStatus> => {
        let timer: NodeJS.Timeout | null = null;
        const flagsDeadline = new Promise<{ feeBps: number; freePlayEnabled: boolean }>((resolve) => {
          timer = setTimeout(() => resolve({ feeBps: 500, freePlayEnabled: true }), STATUS_FLAGS_TIMEOUT_MS);
        });
        let flags: { feeBps: number; freePlayEnabled: boolean };
        try {
          flags = await Promise.race([ctx.config.statusFlags(), flagsDeadline]);
        } finally {
          if (timer) clearTimeout(timer);
        }
        const engine = await ctx.engine.healthFast(1_500);
        const kyc = ctx.kyc.settings();
        return {
          mode: ctx.compliance.testMode ? 'test' : ctx.compliance.realMoneyEnabled ? 'real' : 'free',
          freeChessEnabled: true,
          competitionsEnabled: ctx.compliance.competitionsEnabled,
          realMoneyEnabled: ctx.compliance.realMoneyEnabled,
          realMoneyBlockers: ctx.compliance.blockers,
          feeBps: flags.feeBps,
          testFundsEnabled: env.testFundsEnabled && ctx.compliance.testMode,
          providerHealth: ctx.payments.health(),
          engine: { available: engine.available, name: engine.name, version: engine.version, license: engine.license },
          legalNotice: ctx.compliance.notice,
          ledgerBaseCurrency: LEDGER_BASE_CURRENCY,
          freePlayGlobal: flags.freePlayEnabled,
          // One server-side truth for every screen: the age/identity provider is
          // either configured and usable, or the whole KYC surface stays hidden.
          kycEnabled: kyc.configured,
          kycProvider: kyc.provider,
        };
      })()
        .then((body) => {
          statusCache = { at: Date.now(), body };
          return body;
        })
        .finally(() => { statusInflight = null; });
    }
    return statusInflight;
  };

  router.get('/status', wrap(async (_req, res) => {
    res.setHeader('cache-control', 'public, max-age=15, s-maxage=45, stale-while-revalidate=60');
    res.json(await loadPlatformStatus());
  }));

  router.get('/payments/providers', wrap(async (_req, res) => {
    res.json({ providers: ctx.payments.health(), docs: ctx.payments.docs() });
  }));
  router.get('/payments/manual-mobile-money/config', wrap(async (_req, res) => res.json(await ctx.manualMoney.publicConfig())));
  // Payout pricing is public (it is a published tariff), but the free-tier
  // allowance is per player, so a signed-in caller gets their own remaining count.
  router.get('/payments/manual-mobile-money/payout-quote', wrap(async (req, res) => {
    const provider = z.enum(['ecocash', 'innbucks']).parse(String(req.query.provider ?? 'ecocash'));
    const amountCents = intParam(req.query.amountCents, 0, 10_000_000);
    const session = await findSession(db, req.headers).catch(() => null);
    res.setHeader('cache-control', 'no-store');
    res.json(await ctx.manualMoney.payoutQuote(provider, amountCents, { userId: session?.id }));
  }));

  router.get('/leaderboard', wrap(async (req, res) => {
    const rows = await ctx.games.leaderboard(intParam(req.query.limit, 50, 100));
    res.json({ items: rows.map((r) => ({
      rank: Number(r.rank), userId: String(r.user_id), username: String(r.username),
      displayName: String(r.display_name), rating: Number(r.rating),
      gamesPlayed: Number(r.games_played), wins: Number(r.wins), losses: Number(r.losses), draws: Number(r.draws),
    })) });
  }));

  // ------------------------------------------------------- raw provider hooks
  // Mounted before express.json by the server so the exact raw bytes remain
  // available for hash / HMAC verification.
  router.post('/payments/webhook/:provider', wrap(async (req, res) => {
    const provider = z.enum(['paynow', 'ecocash', 'onemoney', 'pesepay']).parse(req.params.provider) as ProviderId;
    const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {});
    const outcome = await ctx.payments.handleCallback(provider, raw, req.headers as Record<string, string | string[] | undefined>);
    res.status(200).json({ received: true, ...outcome });
  }));

  // ------------------------------------------------------------- auth flows
  router.post('/auth/register', authLimiter, wrap(async (req, res) => {
    const result = await ctx.auth.register(registerSchema.parse(req.body), req, res);
    res.status(201).json(result);
  }));
  router.post('/auth/login', authLimiter, wrap(async (req, res) => {
    res.json(await ctx.auth.login(req.body, req, res));
  }));
  // The client id is public by design (it identifies the site, not the user), and
  // the sign-in button only appears when it is set.
  router.get('/auth/google/config', wrap(async (_req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.json({
      clientId: env.googleClientId || null,
      enabled: Boolean(env.googleClientId),
      // Where Google's *redirect* mode posts the credential. A phone cannot
      // always hand a popup its answer back, so the button falls back to a real
      // navigation; this is the address it must be allowed to return to.
      redirectUri: `${env.publicOrigin.replace(/\/+$/, '')}/api/auth/google/redirect`,
      redirectPath: '/api/auth/google/redirect',
    });
  }));
  /**
   * Google Identity Services, redirect mode.
   *
   * The popup flow depends on `postMessage` reaching the window that opened it.
   * On Android Chrome, in a WebView, and in an in-app browser (WhatsApp,
   * Instagram, Facebook) that message is often dropped after the account picker
   * closes, and the player is left looking at a spinner forever. Redirect mode
   * replaces it with a plain form POST — the same credential, the same
   * verification, no second window to lose.
   *
   * It answers with a 303 back into the app and a short reason code, never with
   * an error string: the page only needs to know whether to continue or to offer
   * the password form.
   */
  // The parser is attached to this route rather than the app, because the route
  // is the only place that accepts a form body — and because that keeps it
  // working in any host, including the test harness.
  router.post('/auth/google/redirect', authLimiter, express.urlencoded({ extended: false, limit: '32kb' }), async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const credential = typeof body.credential === 'string' ? body.credential : '';
    // Double-submit check when Google's cookie is present (it is, in a real
    // browser). A missing cookie is not grounds for refusing a token that still
    // has to pass a signature and audience check.
    const formToken = typeof body.g_csrf_token === 'string' ? body.g_csrf_token : '';
    const cookieToken = cookieValue(req.headers.cookie, 'g_csrf_token');
    const failure = (reason: string) => res.redirect(303, `/auth?google=${reason}`);
    if (cookieToken && formToken && cookieToken !== formToken) return failure('failed');
    if (!credential) return failure('failed');
    try {
      const result = await ctx.auth.googleSignIn(credential, req, res);
      const target = result.needsUsername ? '/choose-username?google=1' : '/auth?google=1';
      return res.redirect(303, target);
    } catch (error) {
      if (process.env.DEBUG_GOOGLE_REDIRECT) console.error('google redirect failure', error);
      // A bad token, a suspended account or a Google outage all look the same to
      // the player and are all answered the same way: back to the form, with the
      // password route still open.
      return failure('failed');
    }
  });
  router.post('/auth/google', authLimiter, wrap(async (req, res) => {
    const { credential } = z.object({ credential: z.string().min(20).max(8192) }).parse(req.body);
    res.json(await ctx.auth.googleSignIn(credential, req, res));
  }));
  // Live availability for the name picker. It answers one question and reveals
  // nothing else: whether a name is free.
  router.get('/auth/username-available', wrap(async (req, res) => {
    const username = String(req.query.username ?? '').trim();
    const parsed = usernameSchema.safeParse(username);
    if (!parsed.success) {
      res.json({ username, available: false, reason: parsed.error.issues[0]?.message ?? 'Choose another name.' });
      return;
    }
    const taken = await db.query(
      'SELECT 1 FROM users WHERE lower(username) = lower($1) LIMIT 1', [parsed.data],
    );
    res.setHeader('cache-control', 'no-store');
    res.json({
      username: parsed.data,
      available: taken.rows.length === 0,
      reason: taken.rows.length ? 'That player name is already taken.' : null,
    });
  }));
  router.post('/auth/choose-username', protectedRoute, wrap(async (req, res) => {
    const updated = await ctx.auth.chooseUsername(user(req).id, req.body);
    res.json({ user: updated, csrfToken: parseCookies(req.headers.cookie)[CSRF_COOKIE] ?? '' });
  }));
  router.post('/auth/mfa/recovery/request', authLimiter, wrap(async (req, res) => {
    const { email, password } = z.object({ email: emailSchema, password: z.string().min(1).max(256) }).parse(req.body);
    await ctx.auth.requestMfaRecovery(email, password);
    res.json({ ok: true, message: 'If the account, password and verified email qualify, a one-time authenticator reset link will be sent.' });
  }));
  router.post('/auth/mfa/recovery/consume', authLimiter, wrap(async (req, res) => {
    const token = z.string().min(20).max(256).parse((req.body as { token?: unknown } | null)?.token);
    await ctx.auth.consumeMfaRecovery(token);
    res.json({ ok: true });
  }));
  router.post('/auth/logout', protectedRoute, wrap(async (req, res) => {
    await ctx.auth.logout(req, res);
    res.json({ ok: true });
  }));
  router.get('/auth/session', wrap(async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    // Being signed out is a normal state, not an error. Answering 200 with a
    // null user keeps every logged-out page load free of a spurious 401 that
    // surfaced as a red console error in the browser.
    const current = await findSession(db, req.headers);
    if (!current) {
      res.json({ user: null, csrfToken: parseCookies(req.headers.cookie)[CSRF_COOKIE] ?? '', mfaEnabled: false });
      return;
    }
    res.json({
      user: await ctx.auth.publicUser(current.id),
      csrfToken: parseCookies(req.headers.cookie)[CSRF_COOKIE] ?? '',
      mfaEnabled: current.mfaEnabled,
    });
  }));
  // Support tickets need a reply address; never expose it on the public session.
  router.get('/auth/contact-email', protectedRoute, wrap(async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.json({ email: await ctx.auth.contactEmail(req.auth!.id) });
  }));
  router.post('/auth/forgot', authLimiter, wrap(async (req, res) => {
    const { email } = z.object({ email: emailSchema }).parse(req.body);
    res.json(await ctx.auth.forgotPassword(email));
  }));
  router.post('/auth/reset', authLimiter, wrap(async (req, res) => {
    const { token, password } = resetSchema.parse(req.body);
    await ctx.auth.consumeOneTimeToken(token, 'password_reset', password);
    res.json({ ok: true });
  }));
  router.post('/auth/verify-email', authLimiter, wrap(async (req, res) => {
    const raw = (req.body as { token?: unknown } | null)?.token;
    const token = typeof raw === 'string' ? raw.trim() : '';
    // Mail clients wrap and truncate long links, so a short token is the common
    // case, not a programming error. Answering with raw schema text ("String must
    // contain at least 20 character(s)") told the player nothing.
    if (token.length < 20) throw badRequest('This link is invalid or has expired');
    await ctx.auth.consumeOneTimeToken(token, 'email_verify');
    res.json({ ok: true });
  }));
  router.post('/auth/change-password', [...protectedRoute, adminPasswordStepUp], wrap(async (req, res) => {
    const { currentPassword, newPassword } = z.object({
      currentPassword: z.string().min(1), newPassword: passwordSchema,
    }).parse(req.body);
    const forced = (req as AuthedRequest).auth?.mustChangePassword ?? false;
    await ctx.auth.changePassword(user(req).id, currentPassword, newPassword);
    if (!forced) {
      res.clearCookie('rs_session', { path: '/' });
      res.clearCookie('rs_csrf', { path: '/' });
    }
    res.json({ ok: true, sessionsRevoked: !forced });
  }));
  router.get('/auth/sessions', protectedRoute, wrap(async (req, res) => {
    const result = await db.query(
      `SELECT id, ip_hash, user_agent, created_at, last_seen_at, expires_at, revoked_at
       FROM auth_sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 30`, [user(req).id]);
    // `current` lets the client label the session it is speaking from instead of
    // guessing from a user-agent string that two devices can share.
    const currentSessionId = user(req).sessionId;
    res.json({ items: result.rows.map((row) => ({ ...row, current: String(row.id) === String(currentSessionId) })) });
  }));
  router.delete('/auth/sessions/:id', protectedRoute, wrap(async (req, res) => {
    const result = await db.query(
      'UPDATE auth_sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL',
      [req.params.id, user(req).id]);
    if (!result.rowCount) throw notFound('Session not found');
    res.json({ ok: true });
  }));
  router.post('/auth/revoke-sessions', protectedRoute, wrap(async (req, res) => {
    const count = await ctx.auth.revokeAllSessions(user(req).id, user(req).sessionId);
    res.json({ ok: true, revoked: count });
  }));
  router.post('/auth/mfa/setup', protectedRoute, wrap(async (req, res) => {
    res.json(await ctx.auth.setupMfa(user(req).id));
  }));
  router.post('/auth/mfa/verify', protectedRoute, wrap(async (req, res) => {
    const { code } = z.object({ code: z.string().regex(/^\d{6}$/) }).parse(req.body);
    res.json({ enabled: await ctx.auth.enableMfa(user(req).id, code) });
  }));
  router.post('/auth/mfa/disable', protectedRoute, wrap(async (req, res) => {
    const { code, password } = z.object({ code: z.string().regex(/^\d{6}$/), password: z.string().min(1) }).parse(req.body);
    res.json({ disabled: await ctx.auth.disableMfa(user(req).id, code, password) });
  }));
  router.post('/auth/age-verification', wrap(async (req, res) => {
    const input = z.object({
      userId: z.string().uuid(), providerReference: z.string().min(3).max(120),
      verified: z.boolean(), signature: z.string().length(64),
      jurisdiction: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/).optional(),
      identityVerified: z.boolean().optional(), locationVerified: z.boolean().optional(),
    }).parse(req.body);
    const { signature: _signature, ...rawPayload } = (req.body ?? {}) as Record<string, unknown>;
    await ctx.auth.ageVerificationCallback({ ...input, rawPayload: JSON.stringify(rawPayload) });
    res.json({ ok: true });
  }));
  router.post('/auth/eligibility-verification', wrap(async (req, res) => {
    const input = eligibilityVerificationSchema.parse(req.body);
    const { signature: _signature, ...rawPayload } = (req.body ?? {}) as Record<string, unknown>;
    await ctx.auth.ageVerificationCallback({ ...input, rawPayload: JSON.stringify(rawPayload) });
    res.json({ ok: true });
  }));
  // ------------------------------------------------- automated verification
  // A hosted provider session: the user completes the check with the vendor and
  // the signed webhook below writes the result. No operator has to be present.
  router.post('/auth/kyc/session', protectedRoute, authLimiter, wrap(async (req, res) => {
    res.status(201).json(await ctx.kyc.startSession(user(req).id));
  }));
  router.get('/auth/kyc/sessions', protectedRoute, wrap(async (req, res) => {
    res.json({ items: await ctx.kyc.sessionsFor(user(req).id), providerConfigured: ctx.kyc.settings().configured });
  }));
  router.post('/auth/kyc/webhook', wrap(async (req, res) => {
    // Signature over the exact raw bytes: never re-serialise before verifying.
    const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {});
    res.status(200).json(await ctx.kyc.handleWebhook(raw, req.headers as Record<string, string | string[] | undefined>));
  }));
  // --------------------------------------------------------------- support
  // Public by design (a locked-out player cannot sign in to ask for help), with
  // its own tight rate limit and a reference the player can quote back.
  const supportLimiter = rateLimit({
    windowMs: 15 * 60_000, limit: 5, standardHeaders: 'draft-7', legacyHeaders: false,
    message: { error: { code: 'rate_limited', message: 'Too many support requests. Try again in a few minutes.' } },
  });
  router.post('/support/tickets', supportLimiter, wrap(async (req, res) => {
    const session = await findSession(db, req.headers).catch(() => null);
    res.status(201).json(await ctx.support.create(session?.id ?? null, req.body ?? {}));
  }));
  router.get('/admin/support', adminRoute, wrap(async (req, res) => {
    res.json({ items: await ctx.support.list(intParam(req.query.limit, 50, 200)) });
  }));
  router.get('/eligibility', wrap(async (req, res) => {
    const session = await findSession(db, req.headers).catch(() => null);
    res.json(await ctx.eligibility.stateFor(session?.id ?? null));
  }));
  router.get('/me/international', protectedRoute, wrap(async (req, res) => {
    res.json(await ctx.eligibility.stateFor(user(req).id));
  }));
  router.patch('/me/international', protectedRoute, wrap(async (req, res) => {
    res.json(await ctx.auth.updateInternational(user(req).id, internationalProfileSchema.parse(req.body)));
  }));
  // Free age declaration: no vendor, no operator, no cost. It records an
  // attestation only — `age_verified` stays reserved for provider evidence.
  router.post('/me/age-attestation', protectedRoute, wrap(async (req, res) => {
    const input = z.object({
      birthDate: z.string().trim().min(8).max(10),
      confirmed: z.literal(true),
    }).parse(req.body);
    res.status(201).json(await ctx.eligibility.recordAgeAttestation(user(req).id, input));
  }));
  router.post('/auth/email-verification/send', protectedRoute, wrap(async (req, res) => {
    const u = user(req);
    if (!ctx.mailer.configured) {
      const status = ctx.mailer.status();
      throw new AppError(503, 'email_unavailable',
        `Email delivery is not configured: ${status.problems.join('; ') || 'SMTP is not configured'}`);
    }
    const { token, email } = await ctx.auth.createOneTimeToken(u.id, 'email_verify');
    const delivery = await ctx.mailer.sendContent(
      email,
      verificationEmail(`${env.publicOrigin}/verify-email?token=${encodeURIComponent(token)}`),
    );
    res.json({ delivered: delivery.delivered, reason: delivery.reason });
  }));

  // ----------------------------------------------------------- public chess
  // `/games/history` must be registered before the `/games/:id` parameter route,
  // otherwise "history" is parsed as a game UUID and rejected as a 400.
  // The lobby's "Your active games" strip, and the live-game menu. Public read,
  // private data: a signed-out visitor simply gets nothing.
  router.get('/games/active', protectedRoute, wrap(async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.json({ items: await ctx.games.listActiveGames(user(req).id) });
  }));
  router.get('/games/history', protectedRoute, wrap(async (req, res) => {
    res.json({ items: await ctx.games.listGames(user(req).id, {
      limit: intParam(req.query.limit, 25, 100), offset: intParam(req.query.offset, 0, 10_000),
      result: typeof req.query.result === 'string' ? req.query.result : undefined,
      timeCategory: typeof req.query.timeCategory === 'string' ? req.query.timeCategory : undefined,
    }) });
  }));
  // Public, but reader-aware: a signed-in player sees their own seat, their own
  // rating change and their own connection state in the snapshot.
  router.get('/games/:id', optionalAuth, wrap(async (req, res) => {
    if (!UUID_PATTERN.test(req.params.id)) throw notFound('Game not found');
    const id = z.string().uuid().parse(req.params.id);
    // Serverless requests replace the process-local timeout worker: adjudicate
    // this game's expired clock while serving authoritative state.
    await ctx.games.adjudicateTimeout(id);
    const snapshot = await ctx.games.getSnapshot(id, (req as AuthedRequest).auth?.id ?? null);
    // A clock that just ran out finishes the game here, so this is one of the
    // paths that has to queue the (non-blocking) automatic fair-play check.
    if (snapshot.status !== 'active') ctx.fairPlay.scheduleAutoReview(id);
    res.json(snapshot);
  }));
  router.post('/games/:id/presence', protectedRoute, wrap(async (req, res) => {
    const gameId = z.string().uuid().parse(req.params.id);
    const userId = user(req).id;
    await ctx.games.recordPresence(gameId, userId);
    await ctx.games.checkAbandonment();
    // One player's heartbeats settle this one game's clock; a ghost game that no
    // heartbeat can reach (frozen instance, abandoned tab) is swept here too, so
    // a board that can never resume stops counting against the player's cap.
    await ctx.games.settleStaleActive(25).catch(() => undefined);
    res.json({ ok: true });
  }));
  router.get('/games/:id/chat', authMiddleware, wrap(async (req, res) => {
    const gameId = z.string().uuid().parse(req.params.id);
    const userId = user(req).id;
    const member = await db.query('SELECT id FROM games WHERE id = $1 AND (white_id = $2 OR black_id = $2)', [gameId, userId]);
    if (!member.rows.length) throw forbidden('Only players may view game chat');
    const result = await db.query<Row>(
      `SELECT u.username, m.text, m.created_at AS at FROM game_chat_messages m
       JOIN users u ON u.id = m.user_id WHERE m.game_id = $1
       ORDER BY m.created_at DESC LIMIT 50`, [gameId],
    );
    res.json({ items: result.rows.reverse().map((row) => ({ username: String(row.username), text: String(row.text), at: new Date(String(row.at)).toISOString() })) });
  }));
  router.post('/games/:id/chat', protectedRoute, wrap(async (req, res) => {
    const gameId = z.string().uuid().parse(req.params.id);
    const userId = user(req).id;
    const { text } = gameChatSchema.parse(req.body);
    const message = await db.transaction(async (tx) => {
      const member = await tx.query('SELECT id FROM games WHERE id = $1 AND (white_id = $2 OR black_id = $2)', [gameId, userId]);
      if (!member.rows.length) throw forbidden('Only players may chat in a game');
      await tx.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
      const recent = await tx.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM game_chat_messages WHERE user_id = $1 AND created_at > now() - interval '5 seconds'`, [userId],
      );
      if (Number(recent.rows[0]?.count ?? 0) >= 5) throw forbidden('Chat is rate limited; wait a few seconds');
      const inserted = await tx.query<Row>(
        `INSERT INTO game_chat_messages (id, game_id, user_id, text) VALUES ($1,$2,$3,$4) RETURNING created_at`,
        [uuid(), gameId, userId, text],
      );
      const name = await tx.query<Row>('SELECT username FROM users WHERE id = $1', [userId]);
      return { username: String(name.rows[0]?.username ?? 'Player'), text, at: new Date(String(inserted.rows[0].created_at)).toISOString() };
    });
    res.status(201).json(message);
  }));
  /**
   * Focus telemetry from a live board. Signals only: a spectator or a finished
   * game is acknowledged and dropped, and nothing here can sanction a player.
   */
  router.post('/games/:id/fair-play/telemetry', protectedRoute, fairPlayTelemetryLimiter, wrap(async (req, res) => {
    const gameId = z.string().uuid().parse(req.params.id);
    const input = fairPlayTelemetrySchema.parse(req.body ?? {});
    res.status(202).json(await ctx.fairPlay.ingestTelemetry(gameId, user(req).id, input.events));
  }));
  /** A participant's report on a finished game. One per player per game. */
  router.post('/games/:id/report', protectedRoute, wrap(async (req, res) => {
    const gameId = z.string().uuid().parse(req.params.id);
    const input = gameReportSchema.parse(req.body ?? {});
    res.status(201).json(await ctx.fairPlay.reportGame(user(req).id, gameId, input));
  }));
  router.get('/games/:id/report', protectedRoute, wrap(async (req, res) => {
    const gameId = z.string().uuid().parse(req.params.id);
    res.json(await ctx.fairPlay.reportState(user(req).id, gameId));
  }));
  router.get('/games/:id/pgn', wrap(async (req, res) => {
    if (!UUID_PATTERN.test(req.params.id)) throw notFound('Game not found');
    const id = z.string().uuid().parse(req.params.id);
    const snapshot = await ctx.games.getSnapshot(id);
    res.type('application/x-chess-pgn').set('Content-Disposition', `attachment; filename="unichess-${id}.pgn"`).send(snapshot.pgn);
  }));
  router.get('/games/:id/analysis', authMiddleware, analysisLimiter, wrap(async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    res.json(await ctx.analysis.analyseGame(id, { depth: intParam(req.query.depth, 10, 18), maxMoves: intParam(req.query.maxMoves, 40, 60) }));
  }));
  router.post('/analysis', authMiddleware, csrfMiddleware, analysisLimiter, wrap(async (req, res) => {
    const input = analysisSchema.parse(req.body);
    if (!validFen(input.fen)) throw badRequest('Invalid FEN');
    const controller = new AbortController();
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });
    res.json(await ctx.engine.analyse({ ...input, signal: controller.signal }));
  }));

  router.get('/users/:username/profile', wrap(async (req, res) => {
    const found = await db.query<{ id: string }>('SELECT id FROM users WHERE lower(username) = lower($1)', [req.params.username]);
    if (!found.rows.length) throw notFound('Player not found');
    const id = String(found.rows[0].id);
    const stats = await ctx.games.profileStats(id);
    const games = await ctx.games.listGames(id, { limit: 8 });
    const achievements = await achievementsFor(id, stats);
    res.json({
      user: {
        id, username: String(stats.username), displayName: String(stats.display_name),
        rating: Number(stats.rating), puzzleRating: Number(stats.puzzle_rating),
        gamesPlayed: Number(stats.games_played), wins: Number(stats.wins),
        losses: Number(stats.losses), draws: Number(stats.draws),
        winPercentage: Number(stats.games_played) ? Math.round((Number(stats.wins) / Number(stats.games_played)) * 1000) / 10 : 0,
        favouriteTimeControl: stats.favourite_time_control, ratingHistory: stats.rating_history ?? [],
        country: Boolean(stats.country_shared) ? String(stats.country) : 'ZZ',
        countryShared: Boolean(stats.country_shared),
        timezone: Boolean(stats.timezone_shared) ? String(stats.timezone) : null,
        timezoneShared: Boolean(stats.timezone_shared),
        accountCurrency: String(stats.account_currency ?? 'USD'),
        memberSince: new Date(String(stats.created_at)).toISOString(),
        emailVerified: Boolean(stats.email_verified), ageVerified: Boolean(stats.age_verified),
      },
      recentGames: games, achievements,
    });
  }));
  // Signed-in only: the user list is not something an anonymous visitor may walk.
  router.get('/users/search', protectedRoute, searchLimiter, wrap(async (req, res) => {
    const query = z.object({
      q: z.string().trim().min(2).max(24),
      limit: z.coerce.number().int().min(1).max(10).default(10),
    }).parse(req.query);
    res.setHeader('cache-control', 'no-store');
    res.json({ query: query.q, items: await ctx.directory.search(user(req).id, query.q, query.limit) });
  }));

  router.get('/blocks', protectedRoute, wrap(async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.json({ items: await ctx.directory.blocked(user(req).id) });
  }));
  router.post('/blocks', protectedRoute, wrap(async (req, res) => {
    const input = z.object({ username: z.string().trim().min(3).max(24) }).parse(req.body);
    res.status(201).json(await ctx.directory.block(user(req).id, input.username));
  }));
  router.delete('/blocks/:username', protectedRoute, wrap(async (req, res) => {
    res.json(await ctx.directory.unblock(user(req).id, z.string().trim().min(3).max(24).parse(req.params.username)));
  }));

  router.get('/users/:username/games', wrap(async (req, res) => {
    const found = await db.query<{ id: string }>('SELECT id FROM users WHERE lower(username) = lower($1)', [req.params.username]);
    if (!found.rows.length) throw notFound('Player not found');
    res.json({ items: await ctx.games.listGames(String(found.rows[0].id), {
      limit: intParam(req.query.limit, 25, 100), offset: intParam(req.query.offset, 0, 10_000),
      result: typeof req.query.result === 'string' ? req.query.result : undefined,
    }) });
  }));

  async function achievementsFor(userId: string, stats: Record<string, unknown>): Promise<Array<{ id: string; title: string; earnedAt: string | null }>> {
    const firstGame = await db.query<{ ended_at: string }>(`
      SELECT g.ended_at FROM games g WHERE g.status = 'finished' AND (g.white_id = $1 OR g.black_id = $1)
      ORDER BY g.ended_at ASC LIMIT 1`, [userId]);
    const firstWin = await db.query<{ ended_at: string }>(`
      SELECT g.ended_at FROM games g WHERE g.status = 'finished' AND
        ((g.result = 'white' AND g.white_id = $1) OR (g.result = 'black' AND g.black_id = $1))
      ORDER BY g.ended_at ASC LIMIT 1`, [userId]);
    const ratingPeak = await db.query<{ created_at: string }>(`
      SELECT created_at FROM rating_history WHERE user_id = $1 AND rating_after >= 1500
      ORDER BY created_at ASC LIMIT 1`, [userId]);
    return [
      { id: 'first-game', title: 'First rated game', earnedAt: firstGame.rows[0]?.ended_at ? String(firstGame.rows[0].ended_at) : null },
      { id: 'first-win', title: 'First victory', earnedAt: firstWin.rows[0]?.ended_at ? String(firstWin.rows[0].ended_at) : null },
      { id: 'ten-games', title: 'Ten rated games', earnedAt: Number(stats.games_played) >= 10 && firstGame.rows[0]?.ended_at ? String(firstGame.rows[0].ended_at) : null },
      { id: 'rating-1500', title: 'Reached 1500 rating', earnedAt: ratingPeak.rows[0]?.created_at ? String(ratingPeak.rows[0].created_at) : null },
    ];
  }

  // ------------------------------------------------- bots, exhibitions, book
  // Bots are played entirely in the browser. These routes only hand out the
  // configuration, record that a ladder game started, and check the finished
  // move list — the server never starts an engine for any of this.
  router.get('/bots', wrap(async (req, res) => {
    const viewer = (req as AuthedRequest).auth?.id ?? null;
    res.json(await ctx.bots.ladder(viewer));
  }));

  router.get('/bots/ladder', protectedRoute, wrap(async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.json(await ctx.bots.ladder(user(req).id));
  }));

  router.post('/bots/games', protectedRoute, wrap(async (req, res) => {
    const input = z.object({
      botId: z.string().trim().min(3).max(20),
      colour: z.enum(['white', 'black']).default('white'),
      // `quick_fallback` is the lobby's "no human answered" game. It can never
      // earn a crown, and the server says so in the data, not in the UI.
      source: z.enum(['ladder', 'quick_fallback', 'practice']).default('ladder'),
      timeControl: timeControlSchema.nullable().optional(),
    }).parse(req.body);
    const game = await ctx.bots.start(user(req).id, input.botId, input.colour, {
      source: input.source, timeControl: input.timeControl ?? null,
    });
    res.status(201).json({
      gameId: game.gameId,
      bot: { id: game.bot.id, name: game.bot.name, level: game.bot.level, avatar: game.bot.avatar },
      playerColor: game.playerColor,
      source: game.source,
      timeControl: game.timeControl,
    });
  }));

  // Bot games live outside `/games` on purpose (no rating, no ledger, no
  // leaderboard), but a player still wants to see them — labelled `[BOT]`.
  router.get('/bots/games', protectedRoute, wrap(async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.json({ items: await ctx.bots.history(user(req).id, {
      limit: intParam(req.query.limit, 25, 100), offset: intParam(req.query.offset, 0, 10_000),
    }) });
  }));

  // A game the lobby already created (the quick-match fallback) is opened here
  // rather than created a second time.
  router.get('/bots/games/:id', protectedRoute, wrap(async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.json(await ctx.bots.open(user(req).id, z.string().uuid().parse(req.params.id)));
  }));

  // The browser sends the whole game; the server replays it. Illegal moves, an
  // unfinished position, or a game that was never started for this player are
  // all refused before a crown can exist.
  router.post('/bots/games/:id/finish', protectedRoute, wrap(async (req, res) => {
    const input = z.object({
      moves: z.array(z.string().max(6)).max(600),
      resignedBy: z.enum(['player', 'bot']).optional(),
    }).parse(req.body);
    const result = await ctx.bots.finish(user(req).id, req.params.id, input.moves, input.resignedBy);
    res.json(result);
  }));

  // Before it studies the position, a bot may ask what humans played. A miss is
  // normal and never an error: the browser falls back to the engine.
  router.get('/bots/book', wrap(async (req, res) => {
    const fen = String(req.query.fen ?? '').slice(0, 120);
    const level = Math.min(20, Math.max(1, Number(req.query.level ?? 1) || 1));
    if (!fen.includes('/')) { res.json({ move: null, games: 0, source: 'none' }); return; }
    res.setHeader('cache-control', 'public, max-age=30');
    res.json(await ctx.archive.bookMove(fen, level));
  }));

  // One shared schedule, so two browsers watching the same board see the same
  // position and the same clocks. Nothing here is per-visitor.
  router.get('/exhibitions/live', wrap(async (_req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.json(await ctx.exhibitions.live());
  }));

  // ------------------------------------------------------------- puzzles
  // Filters exist so the UI can offer a theme strip without downloading the set:
  // `?theme=mateIn2&minRating=1000&maxRating=1400&limit=12`.
  router.get('/puzzles', wrap(async (req, res) => {
    const query = z.object({
      theme: z.string().trim().min(1).max(40).optional(),
      minRating: z.coerce.number().int().min(0).max(4000).optional(),
      maxRating: z.coerce.number().int().min(0).max(4000).optional(),
      limit: z.coerce.number().int().min(1).max(50).default(20),
    }).parse(req.query);
    const result = await db.query<{
      id: string; fen: string; theme: string; rating: number; source: string; plays: number; solution_len: number; deviation: number;
    }>(
      `SELECT id, fen, theme, rating, source, plays, rd AS deviation,
              COALESCE(cardinality(solution), 0) AS solution_len
         FROM puzzles
       WHERE ($1::text IS NULL OR theme = $1)
         AND ($2::int IS NULL OR rating >= $2)
         AND ($3::int IS NULL OR rating <= $3)
       ORDER BY rating ASC, id ASC
       LIMIT $4`,
      [query.theme ?? null, query.minRating ?? null, query.maxRating ?? null, query.limit],
    );
    const session = await findSession(db, req.headers).catch(() => null);
    const solverRating = session
      ? Number((await db.query<{ puzzle_rating: number }>(
          'SELECT puzzle_rating FROM profiles WHERE user_id = $1', [session.id])).rows[0]?.puzzle_rating ?? 1200)
      : 1200;
    res.json({ items: result.rows.map((row) => describePuzzle(row, solverRating)) });
  }));
  /**
   * What the player sees next.
   *
   * Three Lichess rules, because each one fixes a real complaint:
   *  - resume: the puzzle already in front of this player comes back, on any
   *    device, until they attempt it — so a break is not a silent skip;
   *  - no repeats: a puzzle you have attempted is never served again;
   *  - difficulty: the pick is the nearest unattempted puzzle to the player's
   *    puzzle rating, so the set follows their strength as the rating moves.
   * Signed-out visitors get a rating-ordered walk around their chosen level.
   */
  router.get('/puzzles/next', wrap(async (req, res) => {
    const params = z.object({
      rating: z.coerce.number().int().min(0).max(4000).optional(),
      exclude: z.string().trim().min(1).max(64).optional(),
      theme: z.string().trim().min(1).max(40).optional(),
    }).parse(req.query);
    const session = await findSession(db, req.headers).catch(() => null);
    const userId = session?.id ?? null;
    let rating = params.rating ?? 1200;
    if (userId && params.rating === undefined) {
      const profile = await db.query<{ puzzle_rating: number }>(
        'SELECT puzzle_rating FROM profiles WHERE user_id = $1', [userId]);
      rating = Number(profile.rows[0]?.puzzle_rating ?? rating);
    }

    const next = await pickNextPuzzle(db, {
      userId,
      rating,
      theme: params.theme ?? null,
      exclude: params.exclude ?? null,
    });

    res.json({
      item: next.item ? describePuzzle(next.item, rating) : null,
      targetRating: next.targetRating,
      band: next.band,
      resumed: next.resumed,
      remaining: next.remaining,
      exhausted: next.exhausted,
    });
  }));
  // Practice stats for the puzzles sidebar, read straight from puzzle_attempts
  // and the un-attempted part of the set: nothing here is a client-side invention.
  router.get('/puzzles/me/stats', protectedRoute, wrap(async (req, res) => {
    const userId = user(req).id;
    const totals = await db.query<{ solved: string; attempted: string }>(
      `SELECT count(*) FILTER (WHERE correct)::text AS solved, count(*)::text AS attempted
       FROM puzzle_first_attempts WHERE user_id = $1`, [userId]);
    const recent = await db.query<{ correct: boolean }>(
      'SELECT correct FROM puzzle_first_attempts WHERE user_id = $1 ORDER BY created_at DESC, puzzle_id DESC LIMIT 200', [userId]);
    let streak = 0;
    for (const row of recent.rows) { if (!row.correct) break; streak += 1; }
    // Longest run ever, as a gaps-and-islands over the ordered history.
    const best = await db.query<{ best: string | null }>(
      `WITH ordered AS (
         SELECT correct,
                row_number() OVER (ORDER BY created_at, puzzle_id) AS rn
           FROM puzzle_first_attempts WHERE user_id = $1
       ), islands AS (
         SELECT correct, rn - row_number() OVER (PARTITION BY correct ORDER BY rn) AS grp
           FROM ordered
       )
       SELECT max(cnt)::text AS best FROM (
         SELECT count(*) AS cnt FROM islands WHERE correct GROUP BY grp
       ) runs`, [userId]);
    const total = await db.query<{ n: string }>('SELECT count(*)::text AS n FROM puzzles');
    const remaining = await db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM puzzles p
        WHERE NOT EXISTS (SELECT 1 FROM puzzle_first_attempts f WHERE f.puzzle_id = p.id AND f.user_id = $1)`,
      [userId]);
    res.json({
      solved: Number(totals.rows[0]?.solved ?? 0),
      attempted: Number(totals.rows[0]?.attempted ?? 0),
      streak,
      bestStreak: Number(best.rows[0]?.best ?? 0),
      remaining: Number(remaining.rows[0]?.n ?? 0),
      total: Number(total.rows[0]?.n ?? 0),
    });
  }));

  /**
   * Record one attempt and rate it the way Lichess does.
   *
   * A solve is a win, a wrong move or "show me" is a loss, and only the *first*
   * attempt at a puzzle counts — a claim row in puzzle_first_attempts decides that
   * atomically, so replaying a puzzle can never farm rating. The rating change is
   * Glicko-2 against the puzzle's own rating, so a hard puzzle pays more and
   * failing an easy one costs more; a themed stream pays a fraction of it. The
   * puzzle's rating moves the other way, which is what makes puzzle difficulty a
   * measurement rather than a guess.
   */
  router.post('/puzzles/:id/attempt', protectedRoute, wrap(async (req, res) => {
    const input = z.object({
      moves: z.array(z.string().regex(/^[a-h][1-8][a-h][1-8][qrbn]?$/)).max(8),
      gaveUp: z.boolean().optional(),
    }).parse(req.body);
    const userId = user(req).id;
    const result = await db.query<{
      fen: string; solution: string[]; rating: number; rating_real: number; theme: string; rd: number; volatility: number;
    }>(
      `SELECT fen, solution, rating, COALESCE(rating_real, rating) AS rating_real, theme, rd, volatility
         FROM puzzles WHERE id = $1`,
      [req.params.id],
    );
    const puzzle = result.rows[0];
    if (!puzzle) throw notFound('Puzzle not found');

    const correct = input.gaveUp ? false : verifySolution(puzzle, input.moves);
    const moves = solverMoveCount(puzzle.solution);

    const outcome = await db.transaction(async (tx) => {
      const claim = await tx.query<{ ok: number }>(
        `INSERT INTO puzzle_first_attempts (user_id, puzzle_id, correct)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_id, puzzle_id) DO NOTHING
         RETURNING 1 AS ok`,
        [userId, req.params.id, correct],
      );
      const firstAttempt = claim.rows.length > 0;
      if (!firstAttempt) {
        await tx.query(
          'INSERT INTO puzzle_attempts (user_id, puzzle_id, correct, rating_delta) VALUES ($1,$2,$3,0)',
          [userId, req.params.id, correct],
        );
        return { firstAttempt: false, delta: 0, before: null as number | null, after: null as number | null, deviation: null as number | null };
      }

      const profile = await tx.query<{ puzzle_rating: number; puzzle_rd: number; puzzle_volatility: number }>(
        'SELECT puzzle_rating, puzzle_rd, puzzle_volatility FROM profiles WHERE user_id = $1', [userId]);
      const solverRow = profile.rows[0];
      const solver: Glicko = {
        rating: Number(solverRow?.puzzle_rating ?? 1500),
        deviation: Number(solverRow?.puzzle_rd ?? 350),
        volatility: Number(solverRow?.puzzle_volatility ?? 0.06),
      };
      const current: Glicko = {
        rating: Number(puzzle.rating_real ?? puzzle.rating),
        deviation: Number(puzzle.rd ?? 250),
        volatility: Number(puzzle.volatility ?? 0.06),
      };
      const rated = rateAttempt({ solver, puzzle: current, correct, theme: puzzle.theme });

      await tx.query(
        `UPDATE profiles SET puzzle_rating = $2::int, puzzle_rd = $3::int,
             puzzle_volatility = $4::double precision, updated_at = now()
          WHERE user_id = $1`,
        [userId, rated.solver.rating, rated.solver.deviation, rated.solver.volatility],
      );
      await tx.query(
        `UPDATE puzzles SET rating_real = $2::double precision,
           rating = GREATEST(400, LEAST(3300, round($2::numeric)::int)),
           rd = $3::int, volatility = $4::double precision,
           plays = plays + 1, solves = solves + $5::int
         WHERE id = $1`,
        [req.params.id, rated.puzzle.rating, Math.round(rated.puzzle.deviation), rated.puzzle.volatility, correct ? 1 : 0],
      );
      await tx.query(
        'INSERT INTO puzzle_attempts (user_id, puzzle_id, correct, rating_delta) VALUES ($1,$2,$3,$4)',
        [userId, req.params.id, correct, rated.delta],
      );
      // The attempted puzzle is no longer "current", so resume cannot hand it back.
      await tx.query(
        'UPDATE puzzle_progress SET current_puzzle_id = NULL WHERE user_id = $1 AND current_puzzle_id = $2',
        [userId, req.params.id],
      );
      return {
        firstAttempt: true, delta: rated.delta, before: solver.rating, after: rated.solver.rating,
        deviation: rated.solver.deviation,
      };
    });

    const difficulty = difficultyOf(Number(puzzle.rating), moves);
    res.json({
      correct,
      rated: outcome.firstAttempt,
      firstAttempt: outcome.firstAttempt,
      ratingDelta: outcome.delta,
      ratingBefore: outcome.before,
      ratingAfter: outcome.after,
      provisional: outcome.deviation === null ? undefined : outcome.deviation > PROVISIONAL_DEVIATION,
      puzzleRating: Number(puzzle.rating),
      difficulty,
      solverMoves: moves,
      solution: puzzle.solution,
    });
  }));

  /**
   * The opponent's answer, so the solver only ever plays their own moves.
   *
   * The board used to let the player move for the opponent as well, and the
   * attempt required one specific reply — which made a mate-in-2 with two legal
   * defences unsolvable. Now each solver move is checked as it is played and the
   * stored answer is returned: wrong move, immediate "not the solution"; right
   * move, the board answers for the opponent.
   *
   * Public on purpose: signed-out visitors may solve puzzles, they just cannot
   * record a rating change.
   */
  router.post('/puzzles/:id/reply', wrap(async (req, res) => {
    const input = z.object({
      moves: z.array(z.string().regex(/^[a-h][1-8][a-h][1-8][qrbn]?$/)).min(1).max(8),
    }).parse(req.body);
    const result = await db.query<{ fen: string; solution: string[]; theme: string; rating: number }>(
      'SELECT fen, solution, theme, rating FROM puzzles WHERE id = $1', [req.params.id]);
    const puzzle = result.rows[0];
    if (!puzzle) throw notFound('Puzzle not found');
    const check = checkSolverMoves(puzzle, input.moves);
    if (!check.correct) return res.json({ correct: false, reason: check.reason, rating: puzzle.rating });
    res.json({
      correct: true,
      complete: check.complete,
      reply: check.reply ?? null,
      fen: check.fen,
      rating: puzzle.rating,
    });
  }));

  // -------------------------------------------------------------- account
  router.get('/me', protectedRoute, wrap(async (req, res) => {
    res.json(await ctx.games.profileStats(user(req).id));
  }));
  // Finished games may be used anonymously to teach the bot opening book. The
  // setting is the only place a player can say no, and the maintenance pass
  // reads it before a game is ever copied.
  // Three separate choices, one endpoint: what may be learned from your finished
  // games, whether other players may see that you are here, and whether they may
  // invite you to a game.
  router.get('/me/privacy', protectedRoute, wrap(async (req, res) => {
    const archive = await ctx.archive.preference(user(req).id);
    res.json({ ...archive, ...await ctx.directory.privacy(user(req).id) });
  }));
  router.patch('/me/privacy', protectedRoute, wrap(async (req, res) => {
    const body = z.object({
      archiveGames: z.boolean().optional(),
      hideOnlineStatus: z.boolean().optional(),
      allowDirectChallenges: z.boolean().optional(),
    }).refine((value) => Object.keys(value).length > 0, 'Nothing to change').parse(req.body ?? {});
    const next = { ...body } as { archiveGames?: boolean; hideOnlineStatus?: boolean; allowDirectChallenges?: boolean };
    const archive = next.archiveGames === undefined
      ? await ctx.archive.preference(user(req).id)
      : await ctx.archive.setPreference(user(req).id, next.archiveGames);
    const privacy = await ctx.directory.setPrivacy(user(req).id, {
      hideOnlineStatus: next.hideOnlineStatus,
      allowDirectChallenges: next.allowDirectChallenges,
    });
    res.json({ ...archive, ...privacy });
  }));
  router.get('/me/mobile-money', protectedRoute, wrap(async (req, res) => {
    res.json(await ctx.manualMoney.profile(user(req).id));
  }));
  router.patch('/me/mobile-money', protectedRoute, wrap(async (req, res) => {
    const input = mobileMoneyProfileSchema.parse(req.body);
    await ctx.manualMoney.updateProfile(user(req).id, input);
    res.json({ ok: true });
  }));
  router.patch('/me', protectedRoute, wrap(async (req, res) => {
    const input = updateProfileSchema.parse(req.body);
    // Display names are one case-insensitive namespace across the whole site.
    if (input.displayName !== undefined) await ctx.auth.assertDisplayNameFree(input.displayName, user(req).id);
    const fields: string[] = [];
    const params: unknown[] = [user(req).id];
    for (const [key, column] of [['displayName', 'display_name'], ['bio', 'bio'], ['avatarUrl', 'avatar_url'], ['birthYear', 'birth_year']] as const) {
      if (input[key] !== undefined) { params.push(input[key]); fields.push(`${column} = $${params.length}`); }
    }
    if (!fields.length) throw badRequest('No profile fields supplied');
    try {
      await db.query(`UPDATE profiles SET ${fields.join(', ')}, updated_at = now() WHERE user_id = $1`, params);
    } catch (error) {
      if (isUniqueViolation(error, 'profiles_display_name_key')) {
        throw conflict('That display name is already taken. Please choose another.', { field: 'displayName' });
      }
      throw error;
    }
    res.json({ ok: true });
  }));
  router.get('/notifications', protectedRoute, wrap(async (req, res) => {
    const result = await db.query(
      'SELECT id, type, title, body, link, read_at, created_at FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100',
      [user(req).id]);
    res.json({
      items: result.rows.map((r) => ({
        id: String(r.id), type: String(r.type), title: String(r.title), body: String(r.body),
        link: r.link ? String(r.link) : null, readAt: r.read_at ? String(r.read_at) : null,
        createdAt: String(r.created_at),
      })),
      unread: result.rows.filter((r) => !r.read_at).length,
    });
  }));
  router.post('/notifications/:id/read', protectedRoute, wrap(async (req, res) => {
    const { id } = notificationReadSchema.parse(req.params);
    await db.query('UPDATE notifications SET read_at = now() WHERE id = $1 AND user_id = $2', [id, user(req).id]);
    res.json({ ok: true });
  }));
  router.post('/notifications/read-all', protectedRoute, wrap(async (req, res) => {
    await db.query('UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL', [user(req).id]);
    res.json({ ok: true });
  }));
  router.get('/responsible-play/restrictions', protectedRoute, wrap(async (req, res) => {
    const result = await db.query(
      `SELECT id, type, value_cents, value_minutes, expires_at, active, reason, created_at
       FROM responsible_play_restrictions WHERE user_id = $1 ORDER BY created_at DESC`, [user(req).id]);
    res.json({ items: result.rows });
  }));
  router.post('/responsible-play/limits', protectedRoute, wrap(async (req, res) => {
    const input = z.object({
      confirm: z.literal(true),
      dailyDepositCents: z.number().int().min(0).max(500_000).nullable(),
      dailyStakeCents: z.number().int().min(0).max(500_000).nullable(),
    }).parse(req.body);
    const u = user(req);
    await db.transaction(async (tx) => {
      for (const [type, value] of [
        ['daily_deposit_limit', input.dailyDepositCents],
        ['daily_stake_limit', input.dailyStakeCents],
      ] as const) {
        if (value === null) {
          await tx.query(
            'UPDATE responsible_play_restrictions SET active = FALSE WHERE user_id = $1 AND type = $2 AND active = TRUE',
            [u.id, type]);
        } else {
          await tx.query(
            'UPDATE responsible_play_restrictions SET active = FALSE WHERE user_id = $1 AND type = $2 AND active = TRUE',
            [u.id, type]);
          await tx.query(
            `INSERT INTO responsible_play_restrictions
              (id, user_id, type, value_cents, active, created_by, reason)
             VALUES ($1,$2,$3,$4,TRUE,$2,'Player-set responsible-play limit')`,
            [uuid(), u.id, type, value]);
        }
      }
      await audit(tx, 'responsible_play.limits_changed', 'user', u.id, {
        dailyDepositCents: input.dailyDepositCents, dailyStakeCents: input.dailyStakeCents,
      }, { type: 'user', id: u.id });
    });
    res.json({ ok: true });
  }));
  router.post('/responsible-play/self-exclude', protectedRoute, wrap(async (req, res) => {
    const { reason } = selfExcludeSchema.parse(req.body);
    const u = user(req);
    const expiresAt = new Date(Date.now() + 180 * 24 * 3_600_000);
    await db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO responsible_play_restrictions
          (id, user_id, type, expires_at, active, reason) VALUES ($1,$2,'self_exclusion',$3,TRUE,$4)`,
        [uuid(), u.id, expiresAt.toISOString(), reason]);
      await tx.query("UPDATE users SET status = 'self_excluded', updated_at = now() WHERE id = $1", [u.id]);
      await tx.query('UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [u.id]);
      await audit(tx, 'responsible_play.self_excluded', 'user', u.id, { reason, expiresAt }, { type: 'user', id: u.id });
    });
    res.clearCookie('rs_session', { path: '/' });
    res.clearCookie('rs_csrf', { path: '/' });
    res.json({ ok: true, expiresAt, message: 'Self-exclusion is active. Contact support after the cooling-off period to request review.' });
  }));

  // ---------------------------------------------------------------- wallet
  router.get('/wallet', protectedRoute, wrap(async (req, res) => {
    const currency = await ctx.eligibility.userCurrency(user(req).id);
    res.json(await ctx.ledger.walletView(user(req).id, currency));
  }));
  router.get('/wallet/transactions', protectedRoute, wrap(async (req, res) => {
    res.json({ items: await ctx.payments.walletTransactions(user(req).id, {
      type: typeof req.query.type === 'string' ? req.query.type : undefined,
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      from: typeof req.query.from === 'string' ? req.query.from : undefined,
      to: typeof req.query.to === 'string' ? req.query.to : undefined,
      minCents: req.query.minCents === undefined ? undefined : Number(req.query.minCents),
      maxCents: req.query.maxCents === undefined ? undefined : Number(req.query.maxCents),
      limit: intParam(req.query.limit, 50, 200), offset: intParam(req.query.offset, 0, 10_000),
    }) });
  }));
  router.get('/wallet/statement.csv', protectedRoute, wrap(async (req, res) => {
    const csv = await ctx.payments.statementCsv(user(req).id, {
      type: typeof req.query.type === 'string' ? req.query.type : undefined,
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      from: typeof req.query.from === 'string' ? req.query.from : undefined,
      to: typeof req.query.to === 'string' ? req.query.to : undefined,
    });
    res.type('text/csv').set('Content-Disposition', 'attachment; filename="unichess-statement.csv"').send(csv);
  }));
  router.get('/wallet/receipt/:id', protectedRoute, wrap(async (req, res) => {
    res.json(await ctx.payments.receipt(user(req).id, z.string().uuid().parse(req.params.id)));
  }));
  // -------------------------------------------------------- cash vouchers
  // Player side: redeem a cash-in code, or request cash and receive a code.
  router.post('/wallet/vouchers/redeem', protectedRoute, financialLimiter, wrap(async (req, res) => {
    const input = voucherCodeSchema.parse(req.body);
    res.json(await ctx.cash.redeemDeposit(user(req).id, input));
  }));
  router.get('/wallet/vouchers', protectedRoute, wrap(async (req, res) => {
    res.json({ items: await ctx.cash.vouchersForPlayer(user(req).id) });
  }));
  router.post('/wallet/cash-out', protectedRoute, financialLimiter, wrap(async (req, res) => {
    const input = cashPayoutSchema.parse(req.body);
    const result = await ctx.cash.requestPayout(user(req).id, input);
    res.status(201).json(result);
  }));

  // Agent console.
  router.get('/cash/agent', agentRoute, wrap(async (req, res) => res.json(await ctx.cash.agentDashboard(user(req).id))));
  router.post('/cash/agent/vouchers', agentRoute, financialLimiter, wrap(async (req, res) => {
    const input = voucherIssueSchema.parse(req.body);
    res.status(201).json(await ctx.cash.issueDeposit(user(req).id, input));
  }));
  router.post('/cash/agent/payouts/settle', agentRoute, financialLimiter, wrap(async (req, res) => {
    const input = voucherCodeSchema.parse(req.body);
    res.json(await ctx.cash.settlePayout(user(req).id, input));
  }));
  router.post('/cash/agent/vouchers/:id/cancel', agentRoute, wrap(async (req, res) => {
    const input = cashCancelSchema.parse(req.body);
    const role = user(req).role === 'admin' ? 'admin' : 'agent';
    res.json(await ctx.cash.cancelVoucher(user(req).id, role, z.string().uuid().parse(req.params.id), input.reason));
  }));

  router.get('/wallet/manual-requests', protectedRoute, wrap(async (req, res) => {
    res.json(await ctx.manualMoney.history(user(req).id));
  }));
  router.post('/wallet/deposits/manual', protectedRoute, financialLimiter, wrap(async (req, res) => {
    const input = manualDepositSchema.parse(req.body);
    const result = await ctx.manualMoney.requestDeposit(user(req).id, input);
    res.status(201).json(result);
  }));
  router.get('/wallet/withdrawals/manual/preview', protectedRoute, wrap(async (req, res) => {
    const amountCents = intParam(req.query.amountCents, 0, 10_000_000);
    const provider = z.enum(['ecocash', 'innbucks']).parse(String(req.query.provider ?? 'ecocash'));
    res.json(await ctx.manualMoney.withdrawalPreview(user(req).id, { provider, amountCents }));
  }));
  router.post('/wallet/withdrawals/manual', protectedRoute, financialLimiter, wrap(async (req, res) => {
    const input = manualWithdrawalSchema.parse(req.body);
    const result = await ctx.manualMoney.requestWithdrawal(user(req).id, input);
    res.status(201).json(result);
  }));

  router.get('/wallet/deposits', protectedRoute, wrap(async (req, res) => {
    res.json({ items: await ctx.payments.listDeposits(user(req).id) });
  }));
  router.get('/wallet/withdrawals', protectedRoute, wrap(async (req, res) => {
    res.json({ items: await ctx.payments.listWithdrawals(user(req).id) });
  }));
  router.post('/wallet/deposit', protectedRoute, financialLimiter, wrap(async (req, res) => {
    const result = await ctx.payments.initiateDeposit(user(req).id, depositSchema.parse(req.body));
    res.status(202).json(result);
  }));
  router.post('/wallet/withdraw', protectedRoute, financialLimiter, wrap(async (req, res) => {
    const result = await ctx.payments.requestWithdrawal(user(req).id, withdrawalSchema.parse(req.body));
    res.status(202).json(result);
  }));
  router.post('/wallet/test-credits', protectedRoute, financialLimiter, wrap(async (req, res) => {
    const { amountCents } = testCreditSchema.parse(req.body);
    const reference = await ctx.payments.grantTestCredits(user(req).id, amountCents, user(req).id);
    res.json({ ok: true, reference, amountCents, label: 'INTERNAL TEST CREDIT — no cash value' });
  }));
  router.post('/wallet/deposits/:id/confirm', protectedRoute, financialLimiter, wrap(async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    const owned = await db.query('SELECT id FROM deposits WHERE id = $1 AND user_id = $2', [id, user(req).id]);
    if (!owned.rows.length) throw notFound('Deposit not found');
    res.json(await ctx.payments.confirmDeposit(id));
  }));
  router.post('/wallet/withdrawals/:id/confirm', protectedRoute, financialLimiter, wrap(async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    const owned = await db.query('SELECT id FROM withdrawals WHERE id = $1 AND user_id = $2', [id, user(req).id]);
    if (!owned.rows.length) throw notFound('Withdrawal not found');
    res.json(await ctx.payments.confirmWithdrawal(id));
  }));

  // ---------------------------------------------------------- competitions
  router.post('/competitions/quote', wrap(async (req, res) => {
    const viewer = await findSession(db, req.headers).catch(() => null);
    res.json(await ctx.competition.quote(quoteSchema.parse(req.body), viewer?.id ?? null));
  }));
  router.post('/competitions/fee-preview', wrap(async (req, res) => {
    const input = z.object({ stakeCents: z.number().int().min(50).max(50_000), feeBps: z.number().int().min(0).max(2500).default(500) }).parse(req.body);
    res.json({ quote: quoteTerms(input.stakeCents, input.feeBps), explanation: formatCents(quoteTerms(input.stakeCents, input.feeBps).payoutCents) });
  }));
  router.get('/challenges', wrap(async (req, res) => {
    res.json(await ctx.competition.listChallenges({
      kind: typeof req.query.kind === 'string' ? req.query.kind : undefined,
      timeCategory: typeof req.query.timeCategory === 'string' ? req.query.timeCategory : undefined,
      stakeCents: req.query.stakeCents === undefined ? undefined : Number(req.query.stakeCents),
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
      sort: typeof req.query.sort === 'string' ? req.query.sort : undefined,
      limit: intParam(req.query.limit, 20, 100), offset: intParam(req.query.offset, 0, 10_000),
    }));
  }));
  // The inbox comes before the id route so `incoming` is never parsed as a uuid.
  router.get('/challenges/incoming', protectedRoute, wrap(async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.json(await ctx.competition.incomingChallenges(user(req).id));
  }));
  router.get('/challenges/:id', wrap(async (req, res) => {
    const viewer = await findSession(db, req.headers).catch(() => null);
    res.json(await ctx.competition.getChallenge(z.string().uuid().parse(req.params.id), viewer?.id ?? ''));
  }));
  router.get('/invites/:token', wrap(async (req, res) => {
    res.json(await ctx.competition.getChallengeByInvite(z.string().min(20).parse(req.params.token)));
  }));
  router.post('/challenges', protectedRoute, wrap(async (req, res) => {
    const result = await ctx.competition.createChallenge(user(req).id, challengeCreateSchema.parse(req.body));
    await ctx.realtime?.emitChallenge(result.challenge.id, 'created');
    res.status(201).json(result);
  }));
  router.post('/challenges/:id/invite', protectedRoute, wrap(async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    res.json({ inviteUrl: await ctx.competition.createInvite(user(req).id, id) });
  }));
  router.post('/challenges/:id/decline', protectedRoute, wrap(async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    await ctx.competition.declineChallenge(user(req).id, id);
    await ctx.realtime?.emitChallenge(id, 'updated');
    res.json({ ok: true, status: 'declined' });
  }));
  router.post('/challenges/:id/accept', protectedRoute, wrap(async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    const input = challengeAcceptSchema.parse(req.body ?? {});
    const result = await ctx.competition.acceptChallenge(user(req).id, id, input);
    await ctx.realtime?.emitChallenge(id, 'matched');
    await ctx.realtime?.publishGameState(result.gameId);
    ctx.realtime?.emitMatchFound(result.snapshot.white.userId, result.gameId);
    ctx.realtime?.emitMatchFound(result.snapshot.black.userId, result.gameId);
    res.status(201).json({ gameId: result.gameId });
  }));
  router.delete('/challenges/:id', protectedRoute, wrap(async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    await ctx.competition.cancelChallenge(user(req).id, id);
    await ctx.realtime?.emitChallenge(id, 'updated');
    res.json({ ok: true });
  }));
  router.get('/matchmaking', protectedRoute, wrap(async (req, res) => {
    res.json(await ctx.competition.matchTicketStatus(user(req).id));
  }));
  router.post('/matchmaking', protectedRoute, wrap(async (req, res) => {
    const result = await ctx.competition.createMatchTicket(user(req).id, matchmakingSchema.parse(req.body));
    if (result.status === 'matched') {
      const snapshot = await ctx.games.getSnapshot(result.gameId);
      await ctx.realtime?.publishGameState(result.gameId);
      ctx.realtime?.emitMatchFound(snapshot.white.userId, result.gameId);
      ctx.realtime?.emitMatchFound(snapshot.black.userId, result.gameId);
      res.status(201).json(result);
    } else {
      res.status(202).json(result);
    }
  }));
  // Leaving the queue answers one question atomically: was a human matched with
  // me in the moment before I tapped? The client must open that game instead of
  // starting the bot it was about to start.
  router.delete('/matchmaking', protectedRoute, wrap(async (req, res) => {
    const result = await ctx.competition.cancelOrMatchTicket(user(req).id);
    if (result.status === 'matched') await ctx.realtime?.publishGameState(result.gameId);
    res.json(result);
  }));

  // -------------------------------------------------------------- game API
  router.get('/games', protectedRoute, wrap(async (req, res) => {
    res.json({ items: await ctx.games.listGames(user(req).id, {
      limit: intParam(req.query.limit, 25, 100), offset: intParam(req.query.offset, 0, 10_000),
      result: typeof req.query.result === 'string' ? req.query.result : undefined,
      timeCategory: typeof req.query.timeCategory === 'string' ? req.query.timeCategory : undefined,
    }) });
  }));
  router.post('/games/:id/moves', protectedRoute, wrap(async (req, res) => {
    const input = moveSchema.parse({ ...(req.body as Record<string, unknown>), gameId: req.params.id });
    const result = await ctx.games.submitMove(user(req).id, input);
    await ctx.realtime?.publishEvents(result.events);
    afterGameEvents(result.events);
    res.json({ snapshot: result.snapshot, duplicate: result.duplicate });
  }));
  /**
   * The automatic fair-play check is queued from the request path, never inside the
   * transaction that finishes the game: the result screen must not wait for an
   * engine pass, and a review failure must never affect a result.
   */
  const afterGameEvents = (events: GameEvents | null | undefined) => {
    if (events?.terminal) ctx.fairPlay.scheduleAutoReview(events.terminal.gameId);
  };
  const gameAction = (path: string, fn: (id: string, userId: string) => Promise<GameEvents>) => {
    router.post(`/games/:id/${path}`, protectedRoute, wrap(async (req, res) => {
      const id = z.string().uuid().parse(req.params.id);
      const events = await fn(id, user(req).id);
      await ctx.realtime?.publishEvents(events);
      afterGameEvents(events);
      res.json({ ok: true });
    }));
  };
  gameAction('resign', (id, userId) => ctx.games.resign(userId, id));
  // Aborting is only possible before real play starts (fewer than two plies);
  // the service refunds both stakes with no fee and no rating change.
  gameAction('abort', (id, userId) => ctx.games.abort(userId, id));
  gameAction('draw-offer', (id, userId) => ctx.games.offerDraw(userId, id));
  gameAction('claim-draw', (id, userId) => ctx.games.claimDraw(userId, id));
  router.post('/games/:id/draw-answer', protectedRoute, wrap(async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    const { accept } = z.object({ accept: z.boolean() }).parse(req.body);
    const events = await ctx.games.answerDraw(user(req).id, id, accept);
    await ctx.realtime?.publishEvents(events);
    afterGameEvents(events);
    res.json({ ok: true });
  }));
  router.post('/games/:id/dispute', protectedRoute, wrap(async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    const { reason, detail } = disputeSchema.parse(req.body);
    res.status(201).json(await ctx.games.openDispute(user(req).id, id, reason, detail));
  }));

  // ------------------------------------------------------------ tournaments
  router.get('/tournaments', wrap(async (_req, res) => {
    // Capabilities come from the server so the interface never offers a form the
    // deployment will refuse. Both money shapes are off unless switched on.
    res.json({
      items: await ctx.tournaments.list(),
      capabilities: {
        staked: env.tournamentStakedEnabled,
        sponsored: env.tournamentSponsoredEnabled,
      },
    });
  }));
  router.get('/tournaments/:id', wrap(async (req, res) => {
    res.json(await ctx.tournaments.get(z.string().uuid().parse(req.params.id)));
  }));
  router.post('/tournaments', protectedRoute, wrap(async (req, res) => {
    const created = await ctx.tournaments.create(user(req).id, tournamentCreateSchema.parse(req.body));
    // Everyone watching the list hears about the new event without a refresh;
    // the response is already complete so the host can open it immediately.
    ctx.realtime?.emitTournamentsChanged(created.id);
    res.status(201).json(created);
  }));
  router.get('/tournaments/:id/eligibility', protectedRoute, wrap(async (req, res) => {
    res.json(await ctx.tournaments.eligibilityFor(user(req).id, z.string().uuid().parse(req.params.id)));
  }));
  router.post('/tournaments/:id/join', protectedRoute, wrap(async (req, res) => {
    const body = z.object({ berserkOptIn: z.boolean().optional() }).parse(req.body ?? {});
    res.json(await ctx.tournaments.join(user(req).id, z.string().uuid().parse(req.params.id),
      { berserkOptIn: Boolean(body.berserkOptIn) }));
  }));
  router.post('/tournaments/:id/start', protectedRoute, wrap(async (req, res) => {
    const started = await ctx.tournaments.start(user(req).id, z.string().uuid().parse(req.params.id));
    ctx.realtime?.emitTournamentsChanged(z.string().uuid().parse(req.params.id));
    res.json(started);
  }));
  router.post('/tournaments/:id/pair', protectedRoute, wrap(async (req, res) => {
    const paired = await ctx.tournaments.pairNextRound(user(req).id, z.string().uuid().parse(req.params.id));
    ctx.realtime?.emitTournamentsChanged(z.string().uuid().parse(req.params.id));
    res.json(paired);
  }));
  router.post('/tournaments/:id/finish', protectedRoute, wrap(async (req, res) => {
    const finished = await ctx.tournaments.finish(user(req).id, z.string().uuid().parse(req.params.id));
    ctx.realtime?.emitTournamentsChanged(z.string().uuid().parse(req.params.id));
    res.json(finished);
  }));
  router.post('/tournaments/:id/cancel', protectedRoute, wrap(async (req, res) => {
    const { reason } = z.object({ reason: z.string().trim().min(8).max(500) }).parse(req.body ?? {});
    const cancelled = await ctx.tournaments.cancel(user(req).id, z.string().uuid().parse(req.params.id), reason);
    ctx.realtime?.emitTournamentsChanged(z.string().uuid().parse(req.params.id));
    res.json(cancelled);
  }));

  // ------------------------------------------------------- Money Berserk
  // Consent is mutual and activation is per player. Both are server decisions.
  router.get('/games/:id/berserk', protectedRoute, wrap(async (req, res) => {
    res.json(await ctx.competition.berserkState(z.string().uuid().parse(req.params.id)));
  }));
  router.post('/games/:id/berserk', protectedRoute, wrap(async (req, res) => {
    res.json(await ctx.competition.activateBerserk(user(req).id, z.string().uuid().parse(req.params.id)));
  }));

  // ------------------------------------------------------ National ID (player)
  router.get('/national-id', protectedRoute, wrap(async (req, res) => {
    res.json(await ctx.nationalId.state(user(req).id));
  }));
  router.post('/national-id', protectedRoute, wrap(async (req, res) => {
    const input = nationalIdSchema.parse(req.body);
    res.status(201).json(await ctx.nationalId.submit(user(req).id, input));
  }));

  // ------------------------------------------------------------ admin API
  // Passkeys use platform user verification (biometric, device PIN, or the OS
  // credential manager). The server never trusts a client-side "fingerprint ok" flag.
  const passkeyRpId = new URL(env.publicOrigin).hostname;
  /** The device list the administrator can recognise and manage. */
  const adminPasskeys = async (userId: string) => {
    const rows = await db.query(`SELECT credential_id, label, created_at, last_used_at, device_type, backed_up FROM admin_passkeys WHERE user_id=$1 ORDER BY created_at`, [userId]);
    return rows.rows.map((row) => ({
      id: String(row.credential_id),
      label: row.label ? String(row.label) : null,
      // A short, non-secret tail so two unlabelled devices stay distinguishable.
      fingerprint: String(row.credential_id).slice(-6),
      createdAt: row.created_at, lastUsedAt: row.last_used_at,
      deviceType: row.device_type ? String(row.device_type) : null,
      backedUp: row.backed_up === true,
    }));
  };
  // ------------------------------------------------- tournament money (admin)
  // Sponsor money is recorded, confirmed against a bank or wallet statement, then
  // locked before a tournament can start. No deposit rail is invented for it.
  router.get('/admin/tournaments/:id/money', adminRoute, wrap(async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    const tournament = await db.query<Row>(
      `SELECT id, name, status, format, is_sponsored, sponsor_total_cents, stake_cents, allow_berserk
         FROM tournaments WHERE id = $1`, [id]);
    if (!tournament.rows.length) throw notFound('Tournament not found');
    const funds = await db.query<Row>(
      'SELECT * FROM sponsorship_funds WHERE tournament_id = $1 ORDER BY created_at', [id]);
    const pool = await db.query<Row>('SELECT * FROM prize_pools WHERE tournament_id = $1 ORDER BY created_at DESC LIMIT 1', [id]);
    const prizes = await db.query<Row>(`
      SELECT tp.*, u.username FROM tournament_prizes tp
        LEFT JOIN users u ON u.id = tp.user_id
       WHERE tp.tournament_id = $1 ORDER BY tp.position, tp.attempt`, [id]);
    res.json({
      tournament: tournament.rows[0],
      funds: funds.rows,
      pool: pool.rows[0] ?? null,
      prizes: prizes.rows,
      reconcile: await ctx.tournamentMoney.reconcile(),
      alerts: await ctx.tournamentMoney.alerts(),
    });
  }));
  router.post('/admin/tournaments/:id/sponsor-funds', adminRoute, wrap(async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    const input = sponsorFundSchema.parse(req.body);
    res.status(201).json(await ctx.tournamentMoney.recordSponsorFund(user(req).id, id, input));
  }));
  router.post('/admin/sponsor-funds/:id/confirm', adminRoute, wrap(async (req, res) => {
    res.json(await ctx.tournamentMoney.confirmSponsorFund(user(req).id, z.string().uuid().parse(req.params.id)));
  }));
  router.post('/admin/tournaments/:id/lock-funds', adminRoute, wrap(async (req, res) => {
    res.json(await ctx.tournamentMoney.lockSponsorFunds(user(req).id, z.string().uuid().parse(req.params.id)));
  }));
  router.post('/admin/tournaments/:id/prizes', adminRoute, wrap(async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    const { allocations } = z.object({ allocations: z.array(prizeAllocationSchema).min(1).max(20) }).parse(req.body);
    res.status(201).json({ allocations: await ctx.tournamentMoney.buildPool(user(req).id, id, allocations) });
  }));
  router.post('/admin/tournament-prizes/:id/decision', adminRoute, wrap(async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    const { action, reason } = prizeDecisionSchema.parse(req.body);
    const actor = user(req).id;
    if (action === 'pay') res.json(await ctx.tournamentMoney.payPrize(id, actor));
    else if (action === 'hold') res.json(await ctx.tournamentMoney.holdPrize(actor, id, reason ?? 'Held for review'));
    else if (action === 'release') res.json(await ctx.tournamentMoney.markEligible(actor, id, reason ?? 'Hold released'));
    else res.json(await ctx.tournamentMoney.disqualifyPrize(actor, id, reason ?? 'Disqualified'));
  }));

  // ------------------------------------------------- tournament lifecycle (admin)
  // A director can cancel their own event; an administrator can stop any event,
  // including one whose host has disappeared.
  router.post('/admin/tournaments/:id/cancel', adminRoute, wrap(async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    const { reason } = z.object({ reason: z.string().trim().min(8).max(500) }).parse(req.body ?? {});
    const result = await ctx.tournaments.cancel(user(req).id, id, reason);
    ctx.realtime?.emitTournamentsChanged(id);
    res.json(result);
  }));
  /**
   * Hard delete, and only when the event never handled real money. A settled
   * board or a paid prize is a ledger fact; the 409 says so and offers the
   * archive route instead, which hides the event without erasing its record.
   */
  router.delete('/admin/tournaments/:id', adminRoute, wrap(async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    const result = await ctx.tournaments.deleteTournament(user(req).id, id);
    ctx.realtime?.emitTournamentsChanged(id);
    res.json(result);
  }));
  router.post('/admin/tournaments/:id/archive', adminRoute, wrap(async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    const reason = z.object({ reason: z.string().trim().min(4).max(300).optional() }).parse(req.body ?? {}).reason;
    const result = await ctx.tournaments.archive(user(req).id, id, reason ?? 'Archived by an administrator');
    ctx.realtime?.emitTournamentsChanged(id);
    res.json(result);
  }));

  // ------------------------------------------------------------ admin alerts
  // A button that proves the alert transport works, without waiting for a real
  // deposit to be the first test of it.
  router.post('/admin/alerts/test', adminRoute, emailTestLimiter, wrap(async (req, res) => {
    const actor = await db.query<Row>('SELECT username FROM users WHERE id = $1', [user(req).id]);
    const delivery = await notifyAdminEmail({
      subject: 'Test alert from the admin panel',
      fields: [
        { label: 'Action', value: 'Test alert requested' },
        { label: 'Requested by', value: String(actor.rows[0]?.username ?? 'an administrator') },
      ],
      path: '/admin',
    });
    res.json({
      delivered: delivery.delivered,
      reason: delivery.reason ?? null,
      to: env.adminAlertEmail,
      message: delivery.delivered
        ? `A test alert was sent to ${env.adminAlertEmail}.`
        : `The test alert could not be sent: ${delivery.reason ?? 'email delivery is not configured'}. The site keeps working; alerts are best-effort.`,
    });
  }));
  /**
   * What is still waiting to leave the building. Opening this screen also nudges
   * the queue along, so an operator who is looking at it is never looking at a
   * stale count.
   */
  router.get('/admin/alerts/status', adminRoute, wrap(async (_req, res) => {
    void drainAdminAlerts(5);
    res.setHeader('cache-control', 'no-store');
    res.json({ ...(await adminAlertQueueStatus()), to: env.adminAlertEmail });
  }));

  // -------------------------------------------------------- fraud review (admin)
  router.get('/admin/fraud', adminRoute, wrap(async (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : 'open';
    res.json({ items: await ctx.fraud.list(status) });
  }));
  router.post('/admin/tournaments/:id/fraud-scan', adminRoute, wrap(async (req, res) => {
    res.json(await ctx.fraud.scanTournament(z.string().uuid().parse(req.params.id), user(req).id));
  }));
  router.post('/admin/fraud/:id/decision', adminRoute, wrap(async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    const { decision, reason } = fraudDecisionSchema.parse(req.body);
    res.json(await ctx.fraud.decide(user(req).id, id, decision, reason));
  }));

  // --------------------------------------------------- National ID review (admin)
  router.get('/admin/id-verifications', adminRoute, wrap(async (_req, res) => {
    res.json({ items: await ctx.nationalId.pending() });
  }));
  router.get('/admin/id-verifications/:id/image', adminRoute, wrap(async (req, res) => {
    res.json(await ctx.nationalId.imageLink(z.string().uuid().parse(req.params.id)));
  }));
  router.post('/admin/id-verifications/:id/decision', adminRoute, wrap(async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    const { decision, reason } = nationalIdDecisionSchema.parse(req.body);
    res.json(await ctx.nationalId.decide(user(req).id, id, decision, reason));
  }));

  router.get('/admin/passkeys', adminRoute, wrap(async (req, res) => {
    res.json({ items: await adminPasskeys(String(user(req).id)) });
  }));
  router.post('/admin/passkeys/register/options', adminRoute, wrap(async (req, res) => {
    const actor = user(req);
    const password = z.string().min(1).max(256).parse(req.body?.password);
    if (!await ctx.auth.verifyCurrentPassword(actor.id, password)) throw unauthorized('Enter your current admin password to add a passkey');
    const existing = await db.query(`SELECT credential_id, transports FROM admin_passkeys WHERE user_id=$1`, [actor.id]);
    const options = await generateRegistrationOptions({
      rpName: 'UniChess', rpID: passkeyRpId, userID: Buffer.from(actor.id), userName: actor.email,
      userDisplayName: actor.displayName || actor.username, attestationType: 'none', timeout: 60_000,
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      excludeCredentials: existing.rows.map((row) => ({ id: String(row.credential_id), transports: Array.isArray(row.transports) ? row.transports as string[] : [] })),
    });
    await db.query(`DELETE FROM admin_passkey_challenges WHERE user_id=$1 AND purpose='registration'`, [actor.id]);
    await db.query(`INSERT INTO admin_passkey_challenges(id,user_id,challenge,purpose,expires_at) VALUES($1,$2,$3,'registration',now()+interval '5 minutes')`, [uuid(), actor.id, options.challenge]);
    res.json(options);
  }));
  router.post('/admin/passkeys/register/verify', adminRoute, wrap(async (req, res) => {
    const actor = user(req);
    const response = req.body?.response as RegistrationResponseJSON | undefined;
    if (!response?.id) throw badRequest('Passkey registration response is missing');
    const pending = await db.query(`SELECT id,challenge FROM admin_passkey_challenges WHERE user_id=$1 AND purpose='registration' AND expires_at>now() ORDER BY created_at DESC LIMIT 1`, [actor.id]);
    if (!pending.rows.length) throw unauthorized('Passkey registration expired; start again');
    const verification = await verifyRegistrationResponse({ response, expectedChallenge: String(pending.rows[0].challenge), expectedOrigin: env.publicOrigin, expectedRPID: passkeyRpId, requireUserVerification: true });
    if (!verification.verified) throw unauthorized('Passkey registration could not be verified');
    const info = verification.registrationInfo;
    const credential = info.credential;
    // Consume the challenge first: a duplicate en-screen attempt must not be
    // replayable, and the browser refusing the authenticator is a normal state,
    // not an error the administrator should have to decode.
    await db.query(`DELETE FROM admin_passkey_challenges WHERE id=$1`, [pending.rows[0].id]);
    const already = await db.query(`SELECT credential_id FROM admin_passkeys WHERE credential_id=$1`, [credential.id]);
    if (already.rows.length) throw conflict('This device already has a passkey registered to your account. Approve actions with it, or remove it here before registering this device again.');
    try {
      await db.query(`INSERT INTO admin_passkeys(credential_id,user_id,public_key,counter,transports,device_type,backed_up) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7)`, [credential.id, actor.id, Buffer.from(credential.publicKey).toString('base64url'), credential.counter, JSON.stringify(credential.transports ?? []), info.credentialDeviceType, info.credentialBackedUp]);
    } catch (error) {
      if ((error as { code?: string }).code === '23505') throw conflict('This device already has a passkey registered to your account.');
      throw error;
    }
    await audit(db, 'admin_passkey.enrolled', 'admin_passkey', credential.id, { deviceType: info.credentialDeviceType, backedUp: info.credentialBackedUp }, { type: 'admin', id: actor.id });
    res.json({ ok: true, items: await adminPasskeys(actor.id) });
  }));
  router.post('/admin/passkeys/approval/options', adminRoute, wrap(async (req, res) => {
    const actor = user(req);
    const intent = z.string().min(10).max(700).parse(req.body?.intent);
    const credentials = await db.query(`SELECT credential_id, transports FROM admin_passkeys WHERE user_id=$1`, [actor.id]);
    if (!credentials.rows.length) throw forbidden('Register an admin passkey before approving sensitive actions');
    const options = await generateAuthenticationOptions({
      rpID: passkeyRpId, timeout: 60_000, userVerification: 'required',
      allowCredentials: credentials.rows.map((row) => ({ id: String(row.credential_id), transports: Array.isArray(row.transports) ? row.transports as string[] : [] })),
    });
    await db.query(`DELETE FROM admin_passkey_challenges WHERE user_id=$1 AND purpose='approval'`, [actor.id]);
    await db.query(`INSERT INTO admin_passkey_challenges(id,user_id,challenge,purpose,intent,expires_at) VALUES($1,$2,$3,'approval',$4,now()+interval '3 minutes')`, [uuid(), actor.id, options.challenge, intent]);
    res.json(options);
  }));
  router.post('/admin/passkeys/approval/verify', adminRoute, wrap(async (req, res) => {
    const actor = user(req);
    const response = req.body?.response as AuthenticationResponseJSON | undefined;
    const intent = z.string().min(10).max(700).parse(req.body?.intent);
    if (!response?.id) throw badRequest('Passkey assertion is missing');
    const pending = await db.query(`SELECT id,challenge FROM admin_passkey_challenges WHERE user_id=$1 AND purpose='approval' AND intent=$2 AND expires_at>now() ORDER BY created_at DESC LIMIT 1`, [actor.id, intent]);
    if (!pending.rows.length) throw unauthorized('Passkey approval expired; start again');
    const matches = await db.query(`SELECT credential_id,public_key,counter,transports FROM admin_passkeys WHERE user_id=$1 AND credential_id=$2`, [actor.id, response.id]);
    if (!matches.rows.length) throw unauthorized('This passkey is not registered to this admin');
    const row = matches.rows[0];
    const result = await verifyAuthenticationResponse({
      response, expectedChallenge: String(pending.rows[0].challenge), expectedOrigin: env.publicOrigin, expectedRPID: passkeyRpId,
      requireUserVerification: true,
      credential: { id: String(row.credential_id), publicKey: new Uint8Array(Buffer.from(String(row.public_key), 'base64url')), counter: Number(row.counter), transports: Array.isArray(row.transports) ? row.transports as string[] : [] },
    });
    if (!result.verified || !result.authenticationInfo.userVerified) throw unauthorized('Device verification failed');
    const updated = await db.query(`UPDATE admin_passkeys SET counter=$1,last_used_at=now() WHERE credential_id=$2 AND counter=$3 RETURNING credential_id`, [result.authenticationInfo.newCounter, row.credential_id, row.counter]);
    if (!updated.rows.length) throw unauthorized('Passkey was already used; retry the approval');
    const challengeUsed = await db.query(`DELETE FROM admin_passkey_challenges WHERE id=$1 RETURNING id`, [pending.rows[0].id]);
    if (!challengeUsed.rows.length) throw unauthorized('Passkey challenge was already consumed');
    const token = randomToken(32);
    await db.query(`INSERT INTO admin_passkey_approvals(token_hash,user_id,intent,expires_at) VALUES($1,$2,$3,now()+interval '90 seconds')`, [sha256(token), actor.id, intent]);
    res.json({ token });
  }));
  // Renaming is cosmetic and audited; removing a device needs the current
  // password because a stolen session must not be able to drop the second
  // factor that protects every other administrative action.
  router.post('/admin/passkeys/:credentialId/label', adminRoute, wrap(async (req, res) => {
    const actor = user(req);
    const credentialId = z.string().min(8).max(300).parse(req.params.credentialId);
    const label = z.string().trim().min(1).max(60).parse(req.body?.label);
    const updated = await db.query(`UPDATE admin_passkeys SET label=$1 WHERE credential_id=$2 AND user_id=$3 RETURNING credential_id`, [label, credentialId, actor.id]);
    if (!updated.rows.length) throw notFound('That passkey is not registered to this admin');
    await audit(db, 'admin_passkey.relabelled', 'admin_passkey', credentialId, { label }, { type: 'admin', id: actor.id });
    res.json({ items: await adminPasskeys(actor.id) });
  }));
  router.post('/admin/passkeys/:credentialId/revoke', adminRoute, wrap(async (req, res) => {
    const actor = user(req);
    const credentialId = z.string().min(8).max(300).parse(req.params.credentialId);
    const password = z.string().min(1).max(256).parse(req.body?.password);
    if (!await ctx.auth.verifyCurrentPassword(actor.id, password)) throw unauthorized('Enter your current admin password to remove a device');
    const removed = await db.query(`DELETE FROM admin_passkeys WHERE credential_id=$1 AND user_id=$2 RETURNING credential_id,label`, [credentialId, actor.id]);
    if (!removed.rows.length) throw notFound('That passkey is not registered to this admin');
    // Approval tokens are bound to the admin, not the credential, so a removal
    // must not leave a usable 90-second approval behind.
    await db.query(`DELETE FROM admin_passkey_approvals WHERE user_id=$1`, [actor.id]);
    await audit(db, 'admin_passkey.revoked', 'admin_passkey', credentialId, { label: removed.rows[0].label ?? null }, { type: 'admin', id: actor.id });
    const items = await adminPasskeys(actor.id);
    res.json({ items, remaining: items.length });
  }));
  router.get('/admin/overview', adminRoute, wrap(async (_req, res) => res.json(await ctx.admin.overview())));
  router.get('/admin/users', adminRoute, wrap(async (req, res) => res.json({ items: await ctx.admin.users({
    search: typeof req.query.search === 'string' ? req.query.search : undefined,
    status: typeof req.query.status === 'string' ? req.query.status : undefined,
    limit: intParam(req.query.limit, 50, 200), offset: intParam(req.query.offset, 0, 10_000),
  }) })));
  router.post('/admin/users/:id/delete', adminRoute, wrap(async (req, res) => {
    const input = adminActionSchema.parse(req.body);
    await ctx.admin.deletePlayerAccount(user(req).id, z.string().uuid().parse(req.params.id), input.reason, input.confirm);
    res.json({ ok: true, outcome: 'Account access removed and personal profile data anonymised; financial/audit records retained.' });
  }));
  router.post('/admin/users/:id/status', adminRoute, wrap(async (req, res) => {
    const input = adminActionSchema.extend({ status: z.enum(['active', 'suspended', 'self_excluded']) }).parse(req.body);
    await ctx.admin.setUserStatus(user(req).id, req.params.id, input.status, input.reason, input.confirm);
    res.json({ ok: true });
  }));
  // Operator-recorded verification: the accountable alternative to an identity
  // vendor. Confirmation, reason and transaction-bound passkey approval are enforced.
  router.post('/admin/users/:id/verification', adminRoute, wrap(async (req, res) => {
    const input = adminActionSchema.extend({
      ageVerified: z.boolean().default(false),
      identityVerified: z.boolean().default(false),
      jurisdiction: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/).nullish(),
      locationVerified: z.boolean().optional(),
      providerReference: z.string().trim().min(3).max(160),
    }).parse(req.body);
    const verification = await ctx.eligibility.recordOperatorVerification(user(req).id, req.params.id, {
      ageVerified: input.ageVerified,
      identityVerified: input.identityVerified,
      jurisdiction: input.jurisdiction ?? null,
      locationVerified: input.locationVerified,
      providerReference: input.providerReference,
      reason: input.reason,
      confirmed: input.confirm,
    });
    res.json({ ok: true, verification });
  }));
  router.get('/admin/kyc', adminRoute, wrap(async (_req, res) => res.json(await ctx.kyc.overview())));
  // Verification-engine detection: is the provider reachable, holding a valid
  // key, and are open sessions being resolved without an operator? `?probe=1`
  // forces a live check instead of the one-minute cache.
  router.get('/admin/kyc/health', adminRoute, wrap(async (req, res) => {
    res.json(await ctx.kyc.health({ force: req.query.probe === '1' }));
  }));
  router.post('/admin/kyc/reconcile', adminRoute, wrap(async (_req, res) => {
    res.json(await ctx.kyc.reconcilePending({ olderThanMinutes: 0 }));
  }));
  router.get('/admin/games', adminRoute, wrap(async (req, res) => res.json({ items: await ctx.admin.gameList({
    status: typeof req.query.status === 'string' ? req.query.status : undefined,
    limit: intParam(req.query.limit, 50, 200), offset: intParam(req.query.offset, 0, 10_000),
  }) })));
  router.get('/admin/games/:id', adminRoute, wrap(async (req, res) => res.json(await ctx.admin.inspectGame(req.params.id))));
  router.get('/admin/disputes', adminRoute, wrap(async (_req, res) => res.json({ items: await ctx.admin.disputes() })));
  router.post('/admin/disputes/:id/resolve', adminRoute, wrap(async (req, res) => {
    const input = adminActionSchema.extend({ decision: z.enum(['reject', 'void', 'review']), notes: z.string().min(8) }).parse(req.body);
    const outcome = await ctx.admin.resolveDispute(user(req).id, req.params.id, input.decision, input.notes, input.confirm);
    await ctx.realtime?.publishGameState(String(req.params.id));
    res.json(outcome);
  }));
  router.post('/admin/fair-play/:gameId/review', adminRoute, wrap(async (req, res) => {
    res.json(await ctx.admin.fairPlayReview(req.params.gameId, user(req).id));
  }));
  // The account-level queue the automated screen maintains. The per-game reviews
  // above are what a person reads; this is who the system already thinks needs one.
  router.get('/admin/fair-play/players', adminRoute, wrap(async (_req, res) => {
    res.json({ players: await ctx.admin.fairPlayPlayers() });
  }));
  router.post('/admin/fair-play/players/:userId/decision', adminRoute, wrap(async (req, res) => {
    const input = z.object({
      decision: z.enum(['clear', 'watch', 'restrict']),
      reason: z.string().trim().min(8).max(500),
      confirm: z.literal(true),
    }).parse(req.body ?? {});
    res.json(await ctx.admin.fairPlayDecision(req.params.userId, user(req).id, input));
  }));

  // A player is entitled to know where their own account stands, without being
  // shown the evidence or the numbers behind it.
  router.get('/me/fair-play', protectedRoute, wrap(async (req, res) => {
    const state = await ctx.fairPlayAutomation.state(user(req).id);
    res.json({
      status: state?.status ?? 'clear',
      tier: state?.tier ?? 'none',
      restricted: state?.status === 'restricted',
      updatedAt: state?.updatedAt ?? null,
    });
  }));
  router.get('/admin/reviews', adminRoute, wrap(async (_req, res) => res.json({ items: await ctx.admin.reviews() })));
  // Keeping a review open is its own audited step: it re-asserts the payout hold
  // without pretending a decision has been made.
  router.post('/admin/reviews/:id/hold', adminRoute, wrap(async (req, res) => {
    const input = adminActionSchema.extend({ notes: z.string().trim().max(500).optional() }).parse(req.body);
    await ctx.admin.holdReview(user(req).id, req.params.id, input.notes?.trim() || input.reason);
    res.json({ ok: true });
  }));
  router.post('/admin/reviews/:id/close', adminRoute, wrap(async (req, res) => {
    const input = adminActionSchema.extend({ decision: z.string().min(3), notes: z.string().min(8) }).parse(req.body);
    await ctx.admin.closeReview(user(req).id, req.params.id, input.decision, input.notes, input.confirm);
    res.json({ ok: true });
  }));
  router.get('/admin/ledger', adminRoute, wrap(async (req, res) => res.json({ items: await ctx.admin.ledgerJournal(intParam(req.query.limit, 100, 500)) })));
  router.get('/admin/reconciliation', adminRoute, wrap(async (_req, res) => res.json(await ctx.admin.reconciliation())));
  router.get('/admin/commission', adminRoute, wrap(async (_req, res) => res.json(await ctx.admin.commissionReport())));
  router.post('/admin/settlements/reconcile', adminRoute, wrap(async (req, res) => {
    z.object({ confirm: z.literal(true) }).parse(req.body);
    res.json(await ctx.admin.reconcileSettlements());
  }));
  router.get('/admin/settlements', adminRoute, wrap(async (req, res) => res.json({ items: await ctx.admin.settlements(intParam(req.query.limit, 100, 500)) })));
  router.get('/admin/mobile-money/settings', adminRoute, wrap(async (_req,res)=>res.json(await ctx.manualMoney.publicConfig())));
  router.put('/admin/mobile-money/settings', adminRoute, wrap(async (req,res)=>{
    const details=operatorSettingsSchema.parse(req.body);
    const current=await ctx.manualMoney.providerDetails();
    await ctx.manualMoney.updateOperatorDetails(user(req).id,{
      ...details,
      providers: details.providers ?? {
        ecocash: { operatorName: details.operatorName, operatorNumber: details.operatorNumber },
        innbucks: current.innbucks,
      },
    });
    res.json(await ctx.manualMoney.publicConfig());
  }));
  // Payout fee bands are editable so a published tariff change (for example the
  // IMTT cut to 1.75% on 1 January 2027) needs no redeploy.
  router.get('/admin/payout-fee-rules', adminRoute, wrap(async (_req,res)=>res.json(await ctx.manualMoney.feeRules())));
  router.put('/admin/payout-fee-rules/:id', adminRoute, wrap(async (req,res)=>{
    const input=payoutFeeRuleSchema.parse(req.body);
    res.json(await ctx.manualMoney.updatePayoutFeeRule(user(req).id, z.string().uuid().parse(req.params.id), input));
  }));
  router.get('/admin/mobile-money/queue', adminRoute, wrap(async (req, res) => {
    const search = typeof req.query.search === 'string' ? req.query.search : '';
    res.json(await ctx.manualMoney.queue(search));
  }));
  router.post('/admin/deposits/:id/approve', adminRoute, wrap(async (req, res) => {
    const input = manualReviewSchema.parse(req.body);
    await ctx.manualMoney.approveDeposit(user(req).id, z.string().uuid().parse(req.params.id), input.reason);
    res.json({ ok: true });
  }));
  router.post('/admin/deposits/:id/reject', adminRoute, wrap(async (req, res) => {
    const input = manualReviewSchema.parse(req.body);
    await ctx.manualMoney.rejectDeposit(user(req).id, z.string().uuid().parse(req.params.id), input.reason);
    res.json({ ok: true });
  }));
  router.post('/admin/withdrawals/:id/mark-paid', adminRoute, wrap(async (req, res) => {
    // The operator sends the money from their own EcoCash/InnBucks app — no merchant
    // rail exists to push a payout — so they must record the provider's confirmation
    // code, which the player can check against their own SMS.
    const input = manualReviewSchema.extend({
      payoutCode: z.string().trim().min(4).max(80),
      // Explicit acknowledgement of an open fair-play review on a staked win.
      confirmFairPlay: z.boolean().optional(),
    }).parse(req.body);
    await ctx.manualMoney.markWithdrawalPaid(
      user(req).id, z.string().uuid().parse(req.params.id), input.reason, input.payoutCode,
      { confirmFairPlay: input.confirmFairPlay },
    );
    res.json({ ok: true });
  }));
  router.post('/admin/withdrawals/:id/reject', adminRoute, wrap(async (req, res) => {
    const input = manualReviewSchema.parse(req.body);
    await ctx.manualMoney.rejectWithdrawal(user(req).id, z.string().uuid().parse(req.params.id), input.reason);
    res.json({ ok: true });
  }));
  router.get('/admin/deposits', adminRoute, wrap(async (_req, res) => res.json({ items: await ctx.admin.deposits() })));
  router.get('/admin/withdrawals', adminRoute, wrap(async (_req, res) => res.json({ items: await ctx.admin.withdrawals() })));
  router.get('/admin/cash-agents', adminRoute, wrap(async (_req, res) => res.json({ items: await ctx.cash.agents() })));
  router.post('/admin/cash-agents', adminRoute, wrap(async (req, res) => {
    const input = cashAgentCreateSchema.parse(req.body);
    res.status(201).json(await ctx.cash.registerAgent(user(req).id, { ...input, reason: input.reason }));
  }));
  router.post('/admin/cash-agents/:id/status', adminRoute, wrap(async (req, res) => {
    const input = cashAgentStatusSchema.parse(req.body);
    await ctx.cash.setAgentStatus(user(req).id, z.string().uuid().parse(req.params.id), input.status, input.reason);
    res.json({ ok: true });
  }));
  router.post('/admin/cash-agents/:id/remit', adminRoute, wrap(async (req, res) => {
    const input = cashRemitSchema.parse(req.body);
    res.json(await ctx.cash.remit(user(req).id, z.string().uuid().parse(req.params.id), { ...input, reason: input.reason }));
  }));
  router.get('/admin/cash-vouchers', adminRoute, wrap(async (req, res) => {
    res.json({ items: await ctx.cash.allVouchers(intParam(req.query.limit, 100, 500)) });
  }));
  router.post('/admin/cash-vouchers/:id/cancel', adminRoute, wrap(async (req, res) => {
    const input = cashCancelSchema.parse(req.body);
    res.json(await ctx.cash.cancelVoucher(user(req).id, 'admin', z.string().uuid().parse(req.params.id), input.reason));
  }));
  router.get('/admin/provider-events', adminRoute, wrap(async (_req, res) => res.json({ items: await ctx.admin.providerEvents() })));
  router.get('/admin/providers', adminRoute, wrap(async (_req, res) => res.json({ providers: ctx.payments.health(), docs: ctx.payments.docs() })));
  router.get('/admin/email', adminRoute, wrap(async (_req, res) => res.json(await ctx.admin.emailStatus())));
  router.post('/admin/email/test', adminRoute, emailTestLimiter, wrap(async (req, res) => {
    const input = adminActionSchema.extend({ to: emailSchema }).parse(req.body);
    res.json(await ctx.admin.sendTestEmail(user(req).id, input.to, input.reason));
  }));
  router.get('/admin/system-health', adminRoute, wrap(async (_req, res) => res.json(await ctx.admin.systemHealth())));
  router.get('/admin/security-events', adminRoute, wrap(async (req, res) => res.json({ items: await ctx.admin.securityEvents(intParam(req.query.limit, 100, 500)) })));
  router.get('/admin/audit-logs', adminRoute, wrap(async (req, res) => res.json({ items: await ctx.admin.auditLogs(intParam(req.query.limit, 100, 500)) })));
  router.get('/admin/actions', adminRoute, wrap(async (req, res) => res.json({ items: await ctx.admin.adminActions(intParam(req.query.limit, 100, 500)) })));
  router.get('/admin/compliance', adminRoute, wrap(async (_req, res) => res.json(await ctx.admin.complianceStatus())));
  router.get('/admin/config', adminRoute, wrap(async (_req, res) => res.json({ items: await ctx.admin.configItems() })));
  router.post('/admin/config/commission', adminRoute, wrap(async (req, res) => {
    const input = adminActionSchema.extend({ bps: z.number().int().min(0).max(2500) }).parse(req.body);
    res.json({ commissionBps: await ctx.admin.setCommission(user(req).id, input.bps, input.reason, input.confirm) });
  }));
  router.get('/admin/responsible-play', adminRoute, wrap(async (_req, res) => res.json({ items: await ctx.admin.restrictions() })));
  router.post('/admin/responsible-play', adminRoute, wrap(async (req, res) => {
    const input = adminActionSchema.extend({
      userId: z.string().uuid(),
      type: z.enum(['daily_deposit_limit', 'daily_stake_limit', 'session_limit', 'self_exclusion']),
      valueCents: z.number().int().min(0).optional(), valueMinutes: z.number().int().min(1).optional(),
      expiresAt: z.string().datetime().nullable().optional(),
    }).parse(req.body);
    const id = await ctx.admin.setRestriction(user(req).id, input, input.confirm);
    res.status(201).json({ id });
  }));
  router.get('/admin/jurisdictions', adminRoute, wrap(async (_req, res) => res.json({ items: await ctx.eligibility.listPolicies() })));
  router.post('/admin/jurisdictions', adminRoute, wrap(async (req, res) => {
    const input = jurisdictionPolicySchema.parse(req.body);
    const policy = await ctx.eligibility.setPolicy(user(req).id, input, input.reason);
    res.json({ item: policy });
  }));
  router.get('/admin/currencies/rates', adminRoute, wrap(async (_req, res) => res.json({ items: await ctx.eligibility.listExchangeRates() })));
  router.post('/admin/currencies/rates', adminRoute, wrap(async (req, res) => {
    const input = exchangeRateSchema.parse(req.body);
    res.status(201).json({ item: await ctx.eligibility.recordExchangeRate(user(req).id, input, input.reason) });
  }));
  router.get('/admin/currencies/quotes', adminRoute, wrap(async (_req, res) => res.json({ items: await ctx.eligibility.listConversionQuotes() })));
  router.post('/admin/currencies/quotes', adminRoute, wrap(async (req, res) => {
    const input = conversionQuoteSchema.parse(req.body);
    res.status(201).json({ quote: await ctx.eligibility.quoteConversion(user(req).id, input) });
  }));

  return router;
}

const FIELD_LABELS: Record<string, string> = {
  username: 'Username',
  email: 'Email address',
  password: 'Password',
  confirmPassword: 'Password confirmation',
  displayName: 'Display name',
  birthDate: 'Date of birth',
  country: 'Country',
  timezone: 'Time zone',
  accountCurrency: 'Currency',
  stakeCents: 'Stake',
  mfaCode: 'Authenticator code',
};

/**
 * Validation failures used to be reported as a bare "Invalid request", which told
 * the person submitting the form nothing (a password missing an uppercase letter
 * looked identical to a malformed request). Report the first problem in plain
 * language, and every problem per field, so the client can show it next to the
 * input that needs changing.
 */
export function validationErrorBody(issues: z.ZodIssue[]) {
  const fields: Record<string, string> = {};
  for (const issue of issues) {
    const key = issue.path.map(String).join('.') || '_';
    if (!fields[key]) fields[key] = issue.message;
  }
  const primary = issues[0];
  if (!primary) return { code: 'validation_error', message: 'Request could not be validated', fields, detail: issues };
  const label = FIELD_LABELS[primary.path.map(String).join('.')] ?? '';
  const message = label ? `${label}: ${primary.message}` : primary.message;
  return { code: 'validation_error', message, fields, detail: issues };
}

export function apiErrorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  if (res.headersSent) return;
  if (err instanceof AppError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message, detail: err.detail } });
    return;
  }
  if (err instanceof z.ZodError) {
    res.status(400).json({ error: validationErrorBody(err.issues) });
    return;
  }
  if (err instanceof ProviderError) {
    res.status(err.status >= 400 && err.status < 600 ? err.status : 502)
      .json({ error: { code: err.code, message: err.message } });
    return;
  }
  if (err instanceof SyntaxError && 'body' in err) {
    res.status(400).json({ error: { code: 'invalid_json', message: 'Malformed JSON body' } });
    return;
  }
  // Log the underlying driver/code alongside the message: a masked
  // "internal_error" on /api/bots/ladder is undiagnosable without it
  // (e.g. pg codes like 57P03/08006, or ECONNRESET from a cold pooler).
  // Codes are short machine strings; cap and type-check before logging so
  // nothing user-controlled can smuggle log content in.
  const rawCode = (err as { code?: unknown })?.code;
  const code = typeof rawCode === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(rawCode) ? rawCode : undefined;
  errorLog.error(
    { err: err instanceof Error ? err.message : String(err), code, path: req.path, method: req.method },
    'unhandled API error',
  );
  res.status(500).json({ error: { code: 'internal_error', message: 'An unexpected error occurred' } });
}
