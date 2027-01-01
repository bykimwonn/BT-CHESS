-- Tournament modes, prize lifecycle, identity checks and game-level Berserk state.
-- Money tournament flags are independently configured in env.ts and default OFF.
ALTER TABLE tournaments DROP CONSTRAINT IF EXISTS tournaments_mode_check;
ALTER TABLE tournaments ADD CONSTRAINT tournaments_mode_check CHECK (mode IN ('free','staked'));
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS format TEXT NOT NULL DEFAULT 'swiss';
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS is_sponsored BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS sponsor_total_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS stake_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS min_entry_cents INTEGER NOT NULL DEFAULT 200;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS allow_berserk BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS total_rounds INTEGER NOT NULL DEFAULT 5;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS min_unique_opponents INTEGER NOT NULL DEFAULT 3;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS prizes_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS require_id BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS ended_at TIMESTAMPTZ;
ALTER TABLE tournaments ADD CONSTRAINT tournaments_format_check CHECK (format IN ('arena','swiss'));
ALTER TABLE tournaments ADD CONSTRAINT tournaments_money_values_check CHECK (
  sponsor_total_cents >= 0 AND stake_cents >= 0 AND min_entry_cents >= 0 AND total_rounds BETWEEN 1 AND 30
);
ALTER TABLE tournaments ADD CONSTRAINT tournaments_prizes_array_check CHECK (jsonb_typeof(prizes_json) = 'array');

ALTER TABLE tournament_entries DROP CONSTRAINT IF EXISTS tournament_entries_status_check;
ALTER TABLE tournament_entries ADD CONSTRAINT tournament_entries_status_check
  CHECK (status IN ('active','withdrawn','paused_low_balance','disqualified'));
ALTER TABLE tournament_entries ADD COLUMN IF NOT EXISTS wins INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tournament_entries ADD COLUMN IF NOT EXISTS draws INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tournament_entries ADD COLUMN IF NOT EXISTS losses INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tournament_entries ADD COLUMN IF NOT EXISTS streak INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tournament_entries ADD COLUMN IF NOT EXISTS bye_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tournament_entries ADD COLUMN IF NOT EXISTS unique_opponents INTEGER NOT NULL DEFAULT 0;

ALTER TABLE games ADD COLUMN IF NOT EXISTS berserk_consent JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE games ADD COLUMN IF NOT EXISTS berserk_activation JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE users ADD COLUMN IF NOT EXISTS id_verification_status TEXT NOT NULL DEFAULT 'none';
ALTER TABLE users ADD COLUMN IF NOT EXISTS id_number_hash TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS id_verified_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS id_rejection_reason TEXT;
ALTER TABLE users ADD CONSTRAINT users_id_verification_status_check CHECK (id_verification_status IN ('none','pending','verified','rejected'));
CREATE UNIQUE INDEX IF NOT EXISTS users_id_number_hash_unique ON users(id_number_hash) WHERE id_number_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS id_verification_submissions (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  image_data BYTEA,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg','image/png','image/webp')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  reviewed_by UUID REFERENCES users(id) ON DELETE RESTRICT,
  reviewed_at TIMESTAMPTZ,
  image_deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS id_verification_submissions_pending_idx ON id_verification_submissions(created_at) WHERE status='pending';

CREATE TABLE IF NOT EXISTS tournament_sponsor_funding (
  id UUID PRIMARY KEY,
  tournament_id UUID NOT NULL REFERENCES tournaments(id) ON DELETE RESTRICT,
  sponsor_name TEXT NOT NULL,
  funding_source TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  currency CHAR(3) NOT NULL DEFAULT 'USD',
  reference TEXT NOT NULL,
  ledger_transaction_id UUID NOT NULL REFERENCES ledger_transactions(id) ON DELETE RESTRICT,
  confirmed_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  confirmed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(tournament_id), UNIQUE(reference)
);

CREATE TABLE IF NOT EXISTS tournament_prizes (
  id UUID PRIMARY KEY,
  tournament_id UUID NOT NULL REFERENCES tournaments(id) ON DELETE RESTRICT,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  place INTEGER NOT NULL CHECK (place BETWEEN 1 AND 128),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','eligible','pending_fair_play','disqualified','redistributed','returned','paid')),
  ledger_transaction_id UUID REFERENCES ledger_transactions(id) ON DELETE RESTRICT,
  reason TEXT NOT NULL DEFAULT '',
  reviewed_by UUID REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(tournament_id, place, user_id)
);
CREATE INDEX IF NOT EXISTS tournament_prizes_status_idx ON tournament_prizes(status, created_at);

CREATE TABLE IF NOT EXISTS tournament_celebrations (
  id UUID PRIMARY KEY,
  tournament_id UUID NOT NULL REFERENCES tournaments(id) ON DELETE RESTRICT,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  place INTEGER NOT NULL,
  prize_cents INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  dismissed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(tournament_id,user_id)
);
CREATE TABLE IF NOT EXISTS player_achievements (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  tournament_id UUID NOT NULL REFERENCES tournaments(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('champion','second_place','third_place','top_five')),
  place INTEGER NOT NULL CHECK (place BETWEEN 1 AND 5),
  prize_cents INTEGER NOT NULL DEFAULT 0,
  awarded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(user_id,tournament_id,kind)
);

CREATE TABLE IF NOT EXISTS tournament_fraud_flags (
  id UUID PRIMARY KEY,
  tournament_id UUID NOT NULL REFERENCES tournaments(id) ON DELETE RESTRICT,
  players UUID[] NOT NULL,
  evidence_category TEXT NOT NULL,
  risk_level TEXT NOT NULL CHECK (risk_level IN ('low','medium','high')),
  explanation TEXT NOT NULL,
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','released','dismissed','disqualified')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_by UUID REFERENCES users(id) ON DELETE RESTRICT,
  reviewed_at TIMESTAMPTZ,
  review_reason TEXT
);
