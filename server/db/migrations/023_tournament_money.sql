-- Tournament money, Money Berserk, sponsor pools, prizes, National ID and fraud.
--
-- Everything here is additive. Existing free tournaments keep working: the new
-- columns default to a free, unsponsored, Swiss event with no money attached, so
-- a row created before this migration reads back exactly as it behaved.

-- ---------------------------------------------------------------- money account
-- Sponsor money is held in its own liability account so it can never be mistaken
-- for player funds or platform income. `owner_type` stays platform_cash because
-- the account is custody, not a new kind of account.
INSERT INTO wallet_accounts (id, owner_type, owner_id, currency, purpose, kind)
VALUES ('00000000-0000-4000-8000-000000000006', 'platform_cash', NULL, 'USD', 'general', 'liability')
ON CONFLICT (id) DO NOTHING;

-- ------------------------------------------------------------------ tournaments
ALTER TABLE tournaments
  ADD COLUMN IF NOT EXISTS format TEXT NOT NULL DEFAULT 'swiss',
  ADD COLUMN IF NOT EXISTS is_sponsored BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS sponsor_total_cents INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS allow_berserk BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS stake_cents INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS min_entry_cents INTEGER NOT NULL DEFAULT 200,
  ADD COLUMN IF NOT EXISTS total_rounds INTEGER NOT NULL DEFAULT 5,
  ADD COLUMN IF NOT EXISTS round_seconds INTEGER NOT NULL DEFAULT 300,
  ADD COLUMN IF NOT EXISTS bye_points INTEGER NOT NULL DEFAULT 2,
  ADD COLUMN IF NOT EXISTS prizes_published_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;

ALTER TABLE tournaments
  ADD CONSTRAINT tournaments_format_check CHECK (format IN ('arena', 'swiss')),
  ADD CONSTRAINT tournaments_money_check CHECK (
    stake_cents >= 0 AND min_entry_cents >= 0 AND sponsor_total_cents >= 0
    AND (NOT is_sponsored OR sponsor_total_cents > 0)
    AND (stake_cents = 0 OR stake_cents >= 50)
  ),
  ADD CONSTRAINT tournaments_rounds_check CHECK (total_rounds BETWEEN 1 AND 30);

-- Scoring state that a format needs and the old schema had no place for.
ALTER TABLE tournament_entries
  ADD COLUMN IF NOT EXISTS streak INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS berserk_opt_in BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS byes INTEGER NOT NULL DEFAULT 0;

-- A staked tournament must say what a game costs before anyone registers.
ALTER TABLE tournaments
  ADD CONSTRAINT tournaments_staked_needs_stake CHECK (
    mode = 'free' OR stake_cents > 0
  );

-- ----------------------------------------------------------------------- berserk
-- One row per player per game. `consented_at` is the agreement to make Berserk
-- available; `activated_at` is the separate, personal choice to play as a
-- Berserker. Neither implies the other.
CREATE TABLE IF NOT EXISTS game_berserk (
  game_id UUID NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  consented_at TIMESTAMPTZ,
  activated_at TIMESTAMPTZ,
  reserve_cents INTEGER NOT NULL DEFAULT 0 CHECK (reserve_cents >= 0),
  settled_at TIMESTAMPTZ,
  PRIMARY KEY (game_id, user_id)
);
CREATE INDEX IF NOT EXISTS game_berserk_active_idx ON game_berserk (game_id) WHERE activated_at IS NOT NULL;

-- ----------------------------------------------------------- sponsor funding
-- Money a sponsor actually sent, recorded against a real inbound reference and
-- confirmed by a finance administrator. A number typed into a form is never
-- enough: the row only becomes `locked` after confirmation, and only a locked
-- pool may be advertised.
CREATE TABLE IF NOT EXISTS sponsorship_funds (
  id UUID PRIMARY KEY,
  tournament_id UUID NOT NULL REFERENCES tournaments(id) ON DELETE RESTRICT,
  sponsor_name TEXT NOT NULL,
  funding_source TEXT NOT NULL CHECK (funding_source IN ('bank_transfer', 'mobile_money', 'cash', 'other')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  currency CHAR(3) NOT NULL DEFAULT 'USD',
  reference TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'locked', 'returned')),
  confirmed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  confirmed_at TIMESTAMPTZ,
  returned_at TIMESTAMPTZ,
  ledger_reference TEXT,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (reference)
);
CREATE INDEX IF NOT EXISTS sponsorship_funds_tournament_idx ON sponsorship_funds (tournament_id, status);

-- ---------------------------------------------------------------- prize pools
CREATE TABLE IF NOT EXISTS prize_pools (
  id UUID PRIMARY KEY,
  tournament_id UUID NOT NULL UNIQUE REFERENCES tournaments(id) ON DELETE CASCADE,
  total_cents INTEGER NOT NULL CHECK (total_cents > 0),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'locked', 'paid', 'returned')),
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS prize_allocations (
  id UUID PRIMARY KEY,
  pool_id UUID NOT NULL REFERENCES prize_pools(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position BETWEEN 1 AND 64),
  kind TEXT NOT NULL CHECK (kind IN ('percent', 'fixed')),
  value INTEGER NOT NULL CHECK (value > 0),
  cents INTEGER NOT NULL CHECK (cents >= 0),
  UNIQUE (pool_id, position)
);

-- One row per prize claim. A redistribution creates a new row (a new `attempt`)
-- rather than editing the old one, so the history of who was owed what survives.
CREATE TABLE IF NOT EXISTS tournament_prizes (
  id UUID PRIMARY KEY,
  tournament_id UUID NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  pool_id UUID REFERENCES prize_pools(id) ON DELETE SET NULL,
  position INTEGER NOT NULL CHECK (position > 0),
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  cents INTEGER NOT NULL CHECK (cents >= 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
    'pending', 'eligible', 'pending_fair_play', 'disqualified', 'redistributed', 'returned', 'paid'
  )),
  attempt INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  decided_by UUID REFERENCES users(id) ON DELETE SET NULL,
  decided_at TIMESTAMPTZ,
  paid_at TIMESTAMPTZ,
  ledger_reference TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tournament_id, position, attempt)
);
CREATE INDEX IF NOT EXISTS tournament_prizes_user_idx ON tournament_prizes (user_id, status);
CREATE INDEX IF NOT EXISTS tournament_prizes_open_idx ON tournament_prizes (tournament_id, status)
  WHERE status IN ('pending', 'eligible', 'pending_fair_play');

-- ------------------------------------------------------------------- rounds
CREATE TABLE IF NOT EXISTS tournament_rounds (
  id UUID PRIMARY KEY,
  tournament_id UUID NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  round_no INTEGER NOT NULL CHECK (round_no > 0),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'complete')),
  opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at TIMESTAMPTZ,
  UNIQUE (tournament_id, round_no)
);

-- Each bye is recorded so a player is not handed two byes while others get none.
CREATE TABLE IF NOT EXISTS tournament_byes (
  id UUID PRIMARY KEY,
  tournament_id UUID NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  round_no INTEGER NOT NULL CHECK (round_no > 0),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  points INTEGER NOT NULL CHECK (points >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tournament_id, round_no)
);

-- A cancelled event is a real state, not a deleted row.
ALTER TABLE tournaments DROP CONSTRAINT IF EXISTS tournaments_status_check;
ALTER TABLE tournaments ADD CONSTRAINT tournaments_status_check
  CHECK (status IN ('registration','active','finished','cancelled'));

-- Consent for a staked challenge. Two players must each agree before Berserk is
-- even available; activation is still a separate act, recorded in game_berserk.
ALTER TABLE challenges
  ADD COLUMN IF NOT EXISTS allow_berserk BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS berserk_consent_creator BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS berserk_consent_opponent BOOLEAN NOT NULL DEFAULT FALSE;

-- --------------------------------------------------------------- National ID
-- The raw number is never stored. `id_hash` is an HMAC, which is enough to stop
-- one document opening two accounts and useless for anything else.
CREATE TABLE IF NOT EXISTS national_id_verifications (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  id_hash TEXT NOT NULL UNIQUE,
  storage_key TEXT,
  mime TEXT,
  size_bytes INTEGER,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  reject_reason TEXT,
  image_deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS national_id_status_idx ON national_id_verifications (status, created_at);

-- ------------------------------------------------------------------- fraud
CREATE TABLE IF NOT EXISTS fraud_flags (
  id UUID PRIMARY KEY,
  tournament_id UUID NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  confidence TEXT NOT NULL CHECK (confidence IN ('low', 'medium', 'high')),
  score INTEGER NOT NULL CHECK (score BETWEEN 0 AND 100),
  categories JSONB NOT NULL DEFAULT '[]'::jsonb,
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  explanation TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'released', 'disqualified', 'dismissed')),
  decision_reason TEXT,
  decided_by UUID REFERENCES users(id) ON DELETE SET NULL,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tournament_id, user_id, confidence, created_at)
);
CREATE INDEX IF NOT EXISTS fraud_flags_open_idx ON fraud_flags (status, confidence);
