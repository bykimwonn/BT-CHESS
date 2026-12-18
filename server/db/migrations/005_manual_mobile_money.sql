-- Manual EcoCash/InnBucks mobile-money requests. Deposits are credited only
-- after a distinct administrator verifies the external transfer. Withdrawals
-- reserve the user's available ledger funds at request time.
ALTER TABLE users ADD COLUMN IF NOT EXISTS legal_name TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS mobile_money_number TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS mobile_money_provider TEXT NOT NULL DEFAULT 'ecocash';
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_mobile_money_provider_check;
ALTER TABLE users ADD CONSTRAINT users_mobile_money_provider_check
  CHECK (mobile_money_provider IN ('ecocash','innbucks'));
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_mobile_money_number_check;
ALTER TABLE users ADD CONSTRAINT users_mobile_money_number_check
  CHECK (mobile_money_number = '' OR mobile_money_number ~ '^\+2637[0-9]{8}$');

CREATE TABLE deposit_requests (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  provider TEXT NOT NULL CHECK (provider IN ('ecocash','innbucks')),
  legal_name TEXT NOT NULL,
  mobile_money_number TEXT NOT NULL CHECK (mobile_money_number ~ '^\+2637[0-9]{8}$'),
  amount_cents BIGINT NOT NULL CHECK (amount_cents BETWEEN 100 AND 10000000),
  approval_code TEXT NOT NULL CHECK (length(trim(approval_code)) BETWEEN 3 AND 80),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  test_mode BOOLEAN NOT NULL DEFAULT FALSE,
  ledger_transaction_id UUID REFERENCES ledger_transactions(id) ON DELETE RESTRICT,
  reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  review_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX deposit_requests_approval_code_ci_idx ON deposit_requests (lower(trim(approval_code)));
CREATE INDEX deposit_requests_queue_idx ON deposit_requests (status, created_at DESC);
CREATE INDEX deposit_requests_user_idx ON deposit_requests (user_id, created_at DESC);

CREATE TABLE withdrawal_requests (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  provider TEXT NOT NULL CHECK (provider IN ('ecocash','innbucks')),
  legal_name TEXT NOT NULL,
  mobile_money_number TEXT NOT NULL CHECK (mobile_money_number ~ '^\+2637[0-9]{8}$'),
  amount_cents BIGINT NOT NULL CHECK (amount_cents BETWEEN 100 AND 10000000),
  payout_reference TEXT NOT NULL UNIQUE,
  approval_code TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','rejected')),
  test_mode BOOLEAN NOT NULL DEFAULT FALSE,
  ledger_transaction_id UUID REFERENCES ledger_transactions(id) ON DELETE RESTRICT,
  reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  review_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX withdrawal_requests_approval_code_ci_idx ON withdrawal_requests (lower(trim(approval_code)));
CREATE INDEX withdrawal_requests_queue_idx ON withdrawal_requests (status, created_at DESC);
CREATE INDEX withdrawal_requests_user_idx ON withdrawal_requests (user_id, created_at DESC);
