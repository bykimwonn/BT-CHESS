import { ageOn } from '../kyc/decision.js';

/**
 * Age declaration validation.
 *
 * The platform runs on a zero budget, so it cannot depend on a paid identity
 * vendor being reachable for every player. This module is the honest half of
 * that trade: it accepts a date of birth, applies *our* age threshold to it, and
 * reports the outcome — while making it impossible to mistake the result for a
 * verified check. Nothing here writes `age_verified`; only a signed provider
 * decision or an audited operator check does that.
 *
 * The rules are deliberately narrow:
 *  - the date must be a real ISO calendar date in the past;
 *  - the derived age must be plausible (<= 120);
 *  - the derived age must meet the threshold, or the declaration is refused
 *    instead of being stored as a half-truth.
 */

export interface AgeAttestationInput {
  birthDate: string;
  ageThreshold: number;
  now?: Date;
}

export type AgeAttestationVerdict =
  | { ok: true; birthDate: string; age: number }
  | {
      ok: false;
      reason: 'invalid_date' | 'future_date' | 'under_age';
      message: string;
      age: number | null;
    };

const MAX_PLAUSIBLE_AGE = 120;

export function validateAgeAttestation(input: AgeAttestationInput): AgeAttestationVerdict {
  const birthDate = String(input.birthDate ?? '').trim();
  const threshold = Math.max(13, Math.trunc(Number(input.ageThreshold) || 18));
  const now = input.now ?? new Date();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(birthDate)) {
    return {
      ok: false, reason: 'invalid_date', age: null,
      message: 'Enter your date of birth as YYYY-MM-DD.',
    };
  }

  const age = ageOn(birthDate, now);
  if (age === null) {
    return {
      ok: false, reason: 'future_date', age: null,
      message: 'That date is not a real date of birth in the past.',
    };
  }
  if (age > MAX_PLAUSIBLE_AGE) {
    return {
      ok: false, reason: 'invalid_date', age,
      message: 'Check the year — that date of birth is not plausible.',
    };
  }
  if (age < threshold) {
    return {
      ok: false, reason: 'under_age', age,
      message: `This platform is for players aged ${threshold} and over.`,
    };
  }

  return { ok: true, birthDate, age };
}

export interface AttestationContext {
  status: string;
  ageVerified: boolean;
}

/**
 * What stops a declaration from being recorded.
 *
 * Note what is *not* here: email verification. It was a prerequisite once, and
 * it made the free path useless for exactly the people who need it — an account
 * whose verification mail never arrived could not declare its age and could not
 * do anything else either, so the only way forward was an operator. Free play
 * has nothing at stake, so the declaration only needs an active account and an
 * age that is not already verified from real evidence.
 */
export function attestationBlockers(context: AttestationContext): string[] {
  const blockers: string[] = [];
  if (context.status !== 'active') blockers.push('An active account is required');
  if (context.ageVerified) blockers.push('Your age is already verified from a provider record; no declaration is needed.');
  return blockers;
}
