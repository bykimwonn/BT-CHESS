-- 018: tiered withdrawal (payout) fees + per-provider operator details.
--
-- The operator pays players out from their own EcoCash/InnBucks wallet, so a
-- payout costs the operator the provider's send fee plus IMTT on the amount
-- actually sent. These bands let the server gross the payout up so the wallet
-- deduction always covers that outflow, and the rates stay editable in /admin
-- (IMTT for USD transfers drops from 2.00% to 1.75% on 1 January 2027).
--
-- USD tariff bands, checked 27 December 2026 against:
--   * EcoCash tariff table (P2P send money, registered): 0–$5 free, $5.01–$500
--     at 1.30% plus 2.00% IMTT.
--   * InnBucks (pay-as-you-go since KaOne was scrapped on 1 May 2026): up to $5
--     at 1.00%, above $5 at 3.00% plus 2.00% IMTT, $250 maximum per transfer.
--   * IMTT: 2.00% on USD transfers above $5, waived at or below $5; the 2027
--     Finance Bill cuts the USD rate to 1.75% from 1 January 2027.

CREATE TABLE payout_fee_rules (
  id UUID PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('ecocash','innbucks')),
  min_cents BIGINT NOT NULL CHECK (min_cents >= 0),
  max_cents BIGINT NOT NULL CHECK (max_cents >= min_cents),
  provider_fee_bps INTEGER NOT NULL DEFAULT 0 CHECK (provider_fee_bps BETWEEN 0 AND 10000),
  imtt_bps INTEGER NOT NULL DEFAULT 0 CHECK (imtt_bps BETWEEN 0 AND 10000),
  buffer_cents BIGINT NOT NULL DEFAULT 0 CHECK (buffer_cents >= 0),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID REFERENCES users(id) ON DELETE SET NULL
);
-- One band per provider start: bands may not overlap at their lower edge, which
-- keeps "which rule applies to this amount" unambiguous.
CREATE UNIQUE INDEX payout_fee_rules_provider_min_idx ON payout_fee_rules (provider, min_cents);
CREATE INDEX payout_fee_rules_active_idx ON payout_fee_rules (provider, active, min_cents);

INSERT INTO payout_fee_rules (id, provider, min_cents, max_cents, provider_fee_bps, imtt_bps, buffer_cents) VALUES
  ('01900000-0000-4000-8000-000000000001', 'ecocash',   100,   500,   0,   0, 0),
  ('01900000-0000-4000-8000-000000000002', 'ecocash',   501, 50000, 130, 200, 0),
  ('01900000-0000-4000-8000-000000000003', 'innbucks',  100,   500, 100,   0, 0),
  ('01900000-0000-4000-8000-000000000004', 'innbucks',  501, 25000, 300, 200, 0)
ON CONFLICT (id) DO NOTHING;

-- The quote is frozen onto the request. Editing a rate must never rewrite a
-- payout the operator has already been told to send.
ALTER TABLE withdrawal_requests ADD COLUMN IF NOT EXISTS net_send_cents BIGINT;
ALTER TABLE withdrawal_requests ADD COLUMN IF NOT EXISTS fee_cents BIGINT NOT NULL DEFAULT 0;
ALTER TABLE withdrawal_requests ADD COLUMN IF NOT EXISTS provider_fee_bps INTEGER NOT NULL DEFAULT 0;
ALTER TABLE withdrawal_requests ADD COLUMN IF NOT EXISTS imtt_bps INTEGER NOT NULL DEFAULT 0;
ALTER TABLE withdrawal_requests ADD COLUMN IF NOT EXISTS buffer_cents BIGINT NOT NULL DEFAULT 0;
ALTER TABLE withdrawal_requests ADD COLUMN IF NOT EXISTS is_free_tier BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE withdrawal_requests ADD COLUMN IF NOT EXISTS fee_rule_id UUID REFERENCES payout_fee_rules(id) ON DELETE SET NULL;

-- Requests created before this migration had no fee: the whole amount was sent.
UPDATE withdrawal_requests SET net_send_cents = amount_cents WHERE net_send_cents IS NULL;
ALTER TABLE withdrawal_requests ALTER COLUMN net_send_cents SET NOT NULL;

ALTER TABLE withdrawal_requests DROP CONSTRAINT IF EXISTS withdrawal_requests_split_check;
ALTER TABLE withdrawal_requests ADD CONSTRAINT withdrawal_requests_split_check
  CHECK (net_send_cents >= 0 AND fee_cents >= 0 AND net_send_cents + fee_cents = amount_cents);

-- Free-tier abuse (splitting a $20 payout into four $5 sends) is detected by
-- counting the player's free-band payouts in a rolling window.
CREATE INDEX withdrawal_requests_free_tier_idx
  ON withdrawal_requests (user_id, provider, created_at DESC) WHERE is_free_tier;
