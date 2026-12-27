import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Normalisation of hosted-verification webhooks.
 *
 * Vendors disagree about field names and status wording, so this module is the
 * single place that guesses, and every guess it makes is recorded as a note the
 * administrator can read. It never decides that an account is verified on the
 * basis of an unrecognised payload: an unknown status is treated as "review".
 */

export type ProviderDecisionStatus = 'approved' | 'declined' | 'review' | 'pending';

export interface ProviderDecision {
  sessionId: string | null;
  userId: string | null;
  status: ProviderDecisionStatus;
  approved: boolean;
  ageVerified: boolean;
  dateOfBirth: string | null;
  identityVerified: boolean;
  jurisdiction: string | null;
  locationVerified: boolean;
  notes: string[];
}

const SESSION_KEYS = ['session_id', 'sessionid', 'session', 'verification_id', 'request_id', 'reference'];
const USER_KEYS = ['vendor_data', 'vendor_id', 'client_reference', 'external_id', 'external_user_id', 'user_id'];
const STATUS_KEYS = ['status', 'result', 'outcome', 'decision_status', 'verification_status'];
const DOB_KEYS = ['date_of_birth', 'dob', 'birth_date', 'birthdate', 'birth_day'];
const AGE_BOOLEAN_KEYS = ['age_verified', 'age_over_18', 'over_18', 'is_adult', 'adult', 'age_check_passed'];
const IDENTITY_BOOLEAN_KEYS = ['identity_verified', 'id_verified', 'document_verified', 'identity_check_passed'];
const JURISDICTION_KEYS = ['country_code', 'issuing_country', 'country', 'nationality', 'iso_country', 'document_country'];

const APPROVED = new Set(['approved', 'approve', 'verified', 'verify', 'passed', 'pass', 'completed', 'complete', 'success', 'succeeded', 'ok', 'accepted', 'true']);
const DECLINED = new Set(['declined', 'decline', 'rejected', 'reject', 'failed', 'fail', 'denied', 'error', 'abandoned', 'expired', 'cancelled', 'canceled', 'false']);
const REVIEW = new Set(['in_review', 'in review', 'review', 'manual_review', 'requires_review', 'pending_review', 'processing', 'pending', 'started', 'created', 'in_progress', 'submitted', 'awaiting_input']);

const PRIMITIVE = (value: unknown): value is string | number | boolean =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

/** Depth-limited search for the first primitive under one of `keys`. */
export function deepFind(node: unknown, keys: string[], depth = 4): unknown {
  if (depth < 0 || node === null || typeof node !== 'object') return undefined;
  const wanted = new Set(keys);
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = deepFind(item, keys, depth - 1);
      if (found !== undefined && found !== null) return found;
    }
    return undefined;
  }
  const record = node as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (wanted.has(key.toLowerCase()) && PRIMITIVE(value)) {
      const asText = String(value).trim();
      if (asText) return value;
    }
  }
  for (const value of Object.values(record)) {
    const found = deepFind(value, keys, depth - 1);
    if (found !== undefined && found !== null) return found;
  }
  return undefined;
}

const asString = (value: unknown): string | null => {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text ? text : null;
};

const asBoolean = (value: unknown): boolean | null => {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1;
  const text = (value ?? '').toString().trim().toLowerCase();
  if (!text) return null;
  if (['1', 'true', 'yes', 'y', 'approved', 'verified', 'passed', 'pass', 'ok', 'success', 'match'].includes(text)) return true;
  if (['0', 'false', 'no', 'n', 'declined', 'rejected', 'failed', 'fail', 'mismatch', 'error'].includes(text)) return false;
  return null;
};

const normaliseStatus = (value: unknown): ProviderDecisionStatus => {
  const text = (value ?? '').toString().trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!text) return 'pending';
  if (APPROVED.has(text)) return 'approved';
  if (DECLINED.has(text)) return 'declined';
  if (REVIEW.has(text)) return 'review';
  return 'review';
};

/** Whole years old on `now`, in UTC, or null for an unparseable date. */
export function ageOn(dateOfBirth: string, now: Date = new Date()): number | null {
  const value = dateOfBirth.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  const slashed = /^(\d{4})\/(\d{2})\/(\d{2})$/.exec(value);
  const parts = iso ?? slashed;
  if (!parts) return null;
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const dob = new Date(Date.UTC(year, month - 1, day));
  if (Number.isNaN(dob.getTime()) || dob.getUTCMonth() !== month - 1 || dob.getUTCDate() !== day) return null;
  if (dob.getTime() > now.getTime()) return null;
  let age = now.getUTCFullYear() - year;
  const beforeBirthday = now.getUTCMonth() < month - 1
    || (now.getUTCMonth() === month - 1 && now.getUTCDate() < day);
  if (beforeBirthday) age -= 1;
  return age;
}

export interface NormaliseOptions {
  ageThreshold: number;
  /** Treat an approved government-ID decision as proof the age check ran. */
  trustIdForAge: boolean;
  now?: Date;
}

/**
 * Map a vendor payload onto our verification model.
 *
 * Age is derived by *us* from the provider-verified date of birth whenever the
 * payload contains one; an explicit provider age signal wins over derivation.
 * If neither is present and `trustIdForAge` is off, age stays unverified and
 * the reason is recorded instead of being assumed.
 */
export function normalizeProviderDecision(body: unknown, options: NormaliseOptions): ProviderDecision {
  const notes: string[] = [];
  const sessionId = asString(deepFind(body, SESSION_KEYS));
  const userId = asString(deepFind(body, USER_KEYS));
  const status = normaliseStatus(deepFind(body, STATUS_KEYS));
  const approved = status === 'approved';

  const dobRaw = asString(deepFind(body, DOB_KEYS));
  const dateOfBirth = dobRaw && ageOn(dobRaw, options.now) !== null ? dobRaw : null;
  if (dobRaw && !dateOfBirth) notes.push('provider_date_of_birth_unparseable');

  const identityFlag = asBoolean(deepFind(body, IDENTITY_BOOLEAN_KEYS));
  const documentStatus = asBoolean(deepFind(body, ['document_status', 'id_status', 'id_verification_status']));
  const hasDocument = deepFind(body, ['document_type', 'document_number', 'id_number', 'document_country']) !== undefined;
  const identityVerified = identityFlag ?? (approved && (documentStatus === true || hasDocument));
  if (identityFlag === null && identityVerified) notes.push('identity_inferred_from_approved_id_check');

  const explicitAge = asBoolean(deepFind(body, AGE_BOOLEAN_KEYS));
  let ageVerified = false;
  if (approved) {
    if (explicitAge !== null) {
      ageVerified = explicitAge;
      if (!explicitAge) notes.push('provider_reported_not_18');
    } else if (dateOfBirth) {
      const age = ageOn(dateOfBirth, options.now) ?? -1;
      ageVerified = age >= options.ageThreshold;
      if (!ageVerified) notes.push(`date_of_birth_below_${options.ageThreshold}`);
    } else if (options.trustIdForAge && identityVerified) {
      ageVerified = true;
      notes.push('age_from_approved_id_document');
    } else {
      notes.push('age_signal_missing');
    }
  }

  const jurisdictionRaw = asString(deepFind(body, JURISDICTION_KEYS));
  const jurisdiction = jurisdictionRaw && /^[A-Za-z]{2}$/.test(jurisdictionRaw)
    ? jurisdictionRaw.toUpperCase()
    : null;
  if (jurisdictionRaw && !jurisdiction) notes.push('jurisdiction_not_iso2');

  // An approved identity decision that states a country establishes both the
  // jurisdiction and the location for that country.
  const locationVerified = Boolean(approved && jurisdiction);

  return {
    sessionId,
    userId,
    status,
    approved,
    ageVerified: approved && ageVerified,
    dateOfBirth,
    identityVerified: approved && identityVerified,
    jurisdiction,
    locationVerified,
    notes,
  };
}

const SIGNATURE_HEADERS = ['x-kyc-signature', 'x-signature', 'x-signature-v2', 'x-didit-signature', 'x-webhook-signature'];

/**
 * Verify an HMAC-SHA256 webhook signature over the exact raw body.
 * Accepts hex or base64 digests and an optional `sha256=` prefix.
 * Fails closed: no secret means no accepted webhook.
 */
export function verifyWebhookSignature(
  raw: string,
  headers: Record<string, string | string[] | undefined>,
  secret: string,
): { ok: boolean; header: string | null } {
  if (!secret) return { ok: false, header: null };
  let presented: string | null = null;
  let usedHeader: string | null = null;
  for (const name of SIGNATURE_HEADERS) {
    const value = headers[name];
    const text = Array.isArray(value) ? value[0] : value;
    if (text && String(text).trim()) {
      presented = String(text).trim();
      usedHeader = name;
      break;
    }
  }
  if (!presented) return { ok: false, header: null };
  const digest = presented.replace(/^sha256=/i, '').trim();
  const hex = createHmac('sha256', secret).update(raw).digest('hex');
  const base64 = createHmac('sha256', secret).update(raw).digest('base64');
  const candidates = [hex, base64];
  const matched = candidates.some((candidate) => {
    const a = Buffer.from(candidate, 'utf8');
    const b = Buffer.from(digest, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  });
  return { ok: matched, header: usedHeader };
}
