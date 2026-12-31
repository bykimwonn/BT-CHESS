-- Google sign-in, plus the lifecycle a tournament needs to end itself.
--
-- Both halves are additive and default to the behaviour that existed before:
-- every current account has no Google identity and no pending username choice,
-- and every current tournament has no end instant and is not archived.

-- ------------------------------------------------------------- Google sign-in
-- `google_sub` is Google's stable subject id (never the email, which a person
-- can change). The unique index is what makes "one account per Google identity"
-- true even if two sign-ins race.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS google_sub TEXT,
  ADD COLUMN IF NOT EXISTS needs_username BOOLEAN NOT NULL DEFAULT FALSE;

CREATE UNIQUE INDEX IF NOT EXISTS users_google_sub_key
  ON users (google_sub) WHERE google_sub IS NOT NULL;

-- -------------------------------------------------------- tournament lifecycle
-- `ends_at` is when an Arena closes itself. `cancel_reason` is why an event that
-- never started was called off, in the words the players see.
ALTER TABLE tournaments
  ADD COLUMN IF NOT EXISTS ends_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancel_reason TEXT,
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS tournaments_ends_at_idx
  ON tournaments (ends_at) WHERE status = 'active';

-- One row per lifecycle change the sweeper or an administrator made. The id is
-- deliberately NOT a foreign key: the `deleted` row is the record that a
-- tournament existed, and a cascade would erase exactly the trail it exists for.
CREATE TABLE IF NOT EXISTS tournament_lifecycle_events (
  id UUID PRIMARY KEY,
  tournament_id UUID NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('auto_finished', 'auto_cancelled', 'cancelled', 'deleted', 'archived')),
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tournament_lifecycle_events_tournament_idx
  ON tournament_lifecycle_events (tournament_id, created_at DESC);
