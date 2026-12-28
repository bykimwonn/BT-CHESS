-- Self-declared date of birth (free alternative to a paid KYC check).
--
-- Records that a player declared a date of birth and that the server found them
-- over the age threshold on it. This is deliberately NOT `age_verified`: no
-- document was inspected and no vendor was paid, so it can never satisfy a
-- real-money eligibility rule. It exists so that free play has an automatic,
-- zero-cost age signal instead of leaving every player waiting for an operator
-- or for a provider that the operator cannot afford.
--
-- The verified pair (`age_verified` / `age_verified_at`) stays the only thing
-- eligibility rules read; `users.age_attested_at` is advisory and is surfaced in
-- the UI as "declared", never as "verified".
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS age_attested_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS birth_date_attested DATE;
