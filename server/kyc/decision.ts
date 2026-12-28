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
// Age-estimation steps (a selfie check with no document) report a number rather
// than a date of birth, so the number is honoured too. Document steps still win:
// a date of birth is the stronger signal and is checked first.
const AGE_VALUE_KEYS = ['age', 'estimated_age', 'age_estimate', 'age_estimation'];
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

const asAge = (value: unknown): number | null => {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 && value <= 120 ? Math.trunc(value) : null;
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!/^\d{1,3}(\.\d+)?$/.test(text)) return null;
  const age = Math.trunc(Number(text));
  return age >= 0 && age <= 120 ? age : null;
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
  const reportedAge = asAge(deepFind(body, AGE_VALUE_KEYS));
  let ageVerified = false;
  if (approved) {
    if (explicitAge !== null) {
      ageVerified = explicitAge;
      if (!explicitAge) notes.push('provider_reported_not_18');
    } else if (dateOfBirth) {
      const age = ageOn(dateOfBirth, options.now) ?? -1;
      ageVerified = age >= options.ageThreshold;
      if (!ageVerified) notes.push(`date_of_birth_below_${options.ageThreshold}`);
    } else if (reportedAge !== null) {
      // No date of birth, but the provider stated an age (age estimation).
      // Our threshold is applied to the provider's number, never theirs.
      ageVerified = reportedAge >= options.ageThreshold;
      if (ageVerified) notes.push('age_from_provider_estimate');
      else notes.push(`provider_estimated_age_below_${options.ageThreshold}`);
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

const SIGNATURE_HEADERS = ['x-kyc-signature', 'x-signature-v2', 'x-signature', 'x-didit-signature', 'x-webhook-signature'];

/**
 * Canonical JSON as Didit signs `X-Signature-V2`: keys sorted recursively,
 * compact separators, whole-valued floats shortened to integers, Unicode
 * preserved. Parsing and re-serialising is safe here because the signature is
 * defined over the canonical form rather than the transmitted bytes.
 */
export function canonicalJson(raw: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const sortValue = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sortValue);
    if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      return Object.fromEntries(Object.keys(record).sort().map((key) => [key, sortValue(record[key])]));
    }
    return value;
  };
  return JSON.stringify(sortValue(parsed));
}

const digestMatches = (expected: string, presented: string): boolean => {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(presented, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
};

export interface SignatureResult {
  ok: boolean;
  header: string | null;
  /** Which form matched: the transmitted bytes or the canonical V2 JSON. */
  scheme: 'raw' | 'canonical' | null;
  reason?: 'missing_signature' | 'no_secret' | 'mismatch' | 'stale_timestamp';
}

/**
 * Verify a webhook signature.
 *
 * Two forms are accepted because vendors differ:
 *  - HMAC-SHA256 over the exact transmitted bytes (`X-Signature`)
 *  - HMAC-SHA256 over canonical JSON (`X-Signature-V2`), which survives a
 *    framework that re-encodes the body
 *
 * Hex and base64 digests, with an optional `sha256=` prefix, are accepted.
 * When the sender supplies `X-Timestamp`, deliveries older than the tolerance
 * window are rejected. Fails closed: no secret means no accepted webhook.
 */
export function verifyWebhookSignature(
  raw: string,
  headers: Record<string, string | string[] | undefined>,
  secret: string,
  options: { toleranceSeconds?: number; nowSeconds?: number } = {},
): SignatureResult {
  if (!secret) return { ok: false, header: null, scheme: null, reason: 'no_secret' };
  let presented: string | null = null;
  let usedHeader: string | null = null;
  for (const name of SIGNATURE_HEADERS) {
    const value = headers[name];
    const text = Array.isArray(value) ? value[0] : value;
    if (text && String(text).trim()) {
      presented = String(text).trim().replace(/^sha256=/i, '');
      usedHeader = name;
      break;
    }
  }
  if (!presented) return { ok: false, header: null, scheme: null, reason: 'missing_signature' };

  const timestampHeader = headers['x-timestamp'];
  const timestampRaw = Array.isArray(timestampHeader) ? timestampHeader[0] : timestampHeader;
  if (timestampRaw !== undefined && String(timestampRaw).trim() !== '') {
    const sent = Number(String(timestampRaw).trim());
    const tolerance = options.toleranceSeconds ?? 300;
    const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (!Number.isFinite(sent) || Math.abs(now - sent) > tolerance) {
      return { ok: false, header: usedHeader, scheme: null, reason: 'stale_timestamp' };
    }
  }

  const forms: Array<{ value: string; scheme: 'raw' | 'canonical' }> = [{ value: raw, scheme: 'raw' }];
  const canonical = canonicalJson(raw);
  if (canonical && canonical !== raw) forms.push({ value: canonical, scheme: 'canonical' });

  for (const form of forms) {
    for (const encoding of ['hex', 'base64'] as const) {
      const expected = createHmac('sha256', secret).update(form.value, 'utf8').digest(encoding);
      if (digestMatches(expected, presented)) return { ok: true, header: usedHeader, scheme: form.scheme };
    }
  }
  return { ok: false, header: usedHeader, scheme: null, reason: 'mismatch' };
}
