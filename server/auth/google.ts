import crypto from 'node:crypto';
import { AppError } from '../services/errors.js';

/**
 * Google ID token verification.
 *
 * The browser hands us a signed token. Everything it claims is untrusted until
 * the signature checks out against Google's published keys, so this module does
 * the work locally instead of asking Google to vouch for the token again:
 *
 *   1. the header must say RS256 with a key id,
 *   2. the signature must verify against that key from Google's JWKS,
 *   3. the audience must be *our* client id — a token minted for another site
 *      must not sign anybody in here,
 *   4. the issuer must be Google, it must not be expired, and the email must be
 *      marked verified by Google.
 *
 * Keys are cached by id for an hour, so a burst of sign-ins costs one fetch.
 */

export interface GoogleClaims {
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string | null;
  picture: string | null;
  aud: string;
  iss: string;
  exp: number;
}

export interface GoogleVerifyOptions {
  clientId: string;
  /** Injected in tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Injected in tests so expiry can be exercised without waiting. */
  now?: () => number;
  jwksUrl?: string;
}

const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
const CLOCK_SKEW_SECONDS = 60;
const KEY_TTL_MS = 60 * 60_000;

interface CachedKey { key: crypto.KeyObject; expiresAt: number }

const keyCache = new Map<string, CachedKey>();

/** Tests only: forget cached keys between cases. */
export function resetGoogleKeyCache(): void {
  keyCache.clear();
}

function tokenError(message: string, code: string): AppError {
  return new AppError(401, code, message);
}

function badToken(detail: string): AppError {
  // The message is what a player reads, so it says what to do, not what failed.
  return tokenError(`Google could not confirm this sign-in. ${detail}`, 'google_token_invalid');
}

const UNREACHABLE = 'Google could not be reached to confirm this sign-in. Please try again, or sign in with your email and password.';

function decodeSegment(segment: string): Record<string, unknown> {
  const parsed = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as unknown;
  if (!parsed || typeof parsed !== 'object') throw badToken('Try again.');
  return parsed as Record<string, unknown>;
}

async function keyFor(kid: string, options: GoogleVerifyOptions): Promise<crypto.KeyObject> {
  const cached = keyCache.get(kid);
  if (cached && cached.expiresAt > Date.now()) return cached.key;
  const doFetch = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await doFetch(options.jwksUrl ?? GOOGLE_JWKS_URL, { headers: { accept: 'application/json' } });
  } catch {
    throw tokenError(UNREACHABLE, 'google_unreachable');
  }
  if (!response.ok) throw tokenError(UNREACHABLE, 'google_unreachable');
  const body = await response.json() as { keys?: Array<Record<string, unknown>> };
  const match = (body.keys ?? []).find((key) => key.kid === kid);
  if (!match) {
    // A key id we do not know about is a hard stop: it is either a signature we
    // cannot check or a key Google has rotated away.
    throw badToken('Please try again.');
  }
  const key = crypto.createPublicKey({ key: match as crypto.JsonWebKey, format: 'jwk' });
  keyCache.set(kid, { key, expiresAt: Date.now() + KEY_TTL_MS });
  return key;
}

/** Verify a Google-issued ID token and return its claims, or throw. */
export async function verifyGoogleIdToken(credential: string, options: GoogleVerifyOptions): Promise<GoogleClaims> {
  if (!options.clientId) {
    throw tokenError('Google sign-in is not configured on this deployment. Use your email and password.', 'google_not_configured');
  }
  const token = String(credential ?? '').trim();
  const parts = token.split('.');
  if (parts.length !== 3) throw badToken('Please try again.');

  const header = decodeSegment(parts[0]);
  if (header.alg !== 'RS256') throw badToken('Please try again.');
  const kid = typeof header.kid === 'string' ? header.kid : '';
  if (!kid) throw badToken('Please try again.');

  const key = await keyFor(kid, options);
  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`);
  const signature = Buffer.from(parts[2], 'base64url');
  const valid = crypto.verify('RSA-SHA256', signingInput, key, signature);
  if (!valid) throw badToken('Please try again.');

  const payload = decodeSegment(parts[1]);
  const nowSeconds = Math.floor((options.now?.() ?? Date.now()) / 1000);
  const iss = String(payload.iss ?? '');
  if (!GOOGLE_ISSUERS.has(iss)) throw badToken('Please try again.');
  if (String(payload.aud ?? '') !== options.clientId) {
    // A token for a different site must never become an account here.
    throw badToken('Please try again.');
  }
  const exp = Number(payload.exp ?? 0);
  if (!Number.isFinite(exp) || exp + CLOCK_SKEW_SECONDS < nowSeconds) throw badToken('That sign-in link expired. Please try again.');
  const sub = String(payload.sub ?? '').trim();
  const email = String(payload.email ?? '').trim().toLowerCase();
  if (!sub || !email) throw badToken('Please try again.');
  // An unverified address cannot prove ownership, so it is refused rather than
  // silently trusted: Google will always set this for Gmail accounts.
  if (payload.email_verified !== true && payload.email_verified !== 'true') {
    throw badToken('That Google account has no verified email address.');
  }
  return {
    sub,
    email,
    emailVerified: true,
    name: typeof payload.name === 'string' ? payload.name : null,
    picture: typeof payload.picture === 'string' ? payload.picture : null,
    aud: String(payload.aud),
    iss,
    exp,
  };
}
