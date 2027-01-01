-- Quick match, player search and direct challenges: the three things a player
-- needs before a game exists.
--
-- Everything here is additive. `029` was already taken by the exhibition
-- inventory, and applied migrations are checksummed, so this is a new file
-- rather than an edit of an old one.
--
-- The choices worth explaining:
--
--   * Direct challenges reuse `challenges.opponent_id`, which has existed since
--     001 with `kind IN ('open','direct','private')`. A second `target_user_id`
--     column would be the same fact stored twice, and the two copies would drift.
--   * `declined` is a real outcome: a challenge that was refused is not the same
--     as one that timed out, and neither is a cancellation.
--   * `last_heartbeat_at` is what makes the queue honest. A ticket whose tab is
--     closed keeps a `queued` status for ever otherwise, and the next player who
--     arrives gets paired with nobody.
--   * `bot_games.source` separates a ladder game (which can win a crown) from a
--     fallback game (which cannot). The column is what the crown rule reads; a
--     comment would not have stopped a future query from awarding one.

-- ------------------------------------------------------------------ matchmaking
ALTER TABLE matchmaking_tickets ADD COLUMN IF NOT EXISTS last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT now();
-- Candidates are read newest-heartbeat-stale-filtered, so the index carries it.
CREATE INDEX IF NOT EXISTS matchmaking_heartbeat_idx
  ON matchmaking_tickets (status, last_heartbeat_at DESC) WHERE status = 'queued';

-- -------------------------------------------------------------------- challenges
ALTER TABLE challenges DROP CONSTRAINT IF EXISTS challenges_status_check;
ALTER TABLE challenges ADD CONSTRAINT challenges_status_check
  CHECK (status IN ('open', 'accepted', 'cancelled', 'expired', 'matched', 'declined'));

-- The direct inbox: "what is waiting for me, soonest expiry first".
CREATE INDEX IF NOT EXISTS challenges_direct_inbox_idx
  ON challenges (opponent_id, status, expires_at DESC) WHERE kind = 'direct';

-- Repeat-challenge throttling ("don't ask the same person twice in a row") and
-- the daily rated cap both read the pair's recent rows.
CREATE INDEX IF NOT EXISTS challenges_creator_opponent_idx
  ON challenges (creator_id, opponent_id, created_at DESC) WHERE kind = 'direct';

-- ---------------------------------------------------------------------- bot games
ALTER TABLE bot_games ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'ladder';
-- Added separately from the column so existing rows are validated as 'ladder',
-- which is exactly what they were.
ALTER TABLE bot_games DROP CONSTRAINT IF EXISTS bot_games_source_check;
ALTER TABLE bot_games ADD CONSTRAINT bot_games_source_check
  CHECK (source IN ('ladder', 'quick_fallback', 'practice'));
-- A fallback game remembers the control the player asked for, so the board can
-- use the same clock it would have used against a human.
ALTER TABLE bot_games ADD COLUMN IF NOT EXISTS time_control JSONB;
CREATE INDEX IF NOT EXISTS bot_games_source_idx ON bot_games (user_id, source, started_at DESC);

-- ------------------------------------------------------------------------ blocks
-- One row per direction: blocking is not symmetric and unblocking is a delete.
CREATE TABLE IF NOT EXISTS user_blocks (
  blocker_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (blocker_id, blocked_id),
  CHECK (blocker_id <> blocked_id)
);
CREATE INDEX IF NOT EXISTS user_blocks_blocked_idx ON user_blocks (blocked_id);

-- ------------------------------------------------------------- player privacy
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS hide_online_status BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS allow_direct_challenges BOOLEAN NOT NULL DEFAULT TRUE;

-- ------------------------------------------------------------------- username search
-- Prefix matching needs `text_pattern_ops` to use an index at all under a
-- non-C collation, and that index exists even where `pg_trgm` cannot be
-- installed (a managed database that forbids extensions, or the embedded build
-- used in tests). The trigram index is added only when the extension is really
-- present, so the migration never fails for a missing privilege.
CREATE INDEX IF NOT EXISTS users_username_lower_idx ON users (lower(username) text_pattern_ops);

DO $$
BEGIN
  BEGIN
    CREATE EXTENSION IF NOT EXISTS pg_trgm;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'pg_trgm is unavailable here; username search uses the prefix index only';
  END;
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS users_username_trgm_idx ON users USING gin (lower(username) gin_trgm_ops)';
  END IF;
END
$$;

-- ------------------------------------------------------------------- presence
-- `auth_sessions.last_seen_at` already exists and was never updated after
-- creation. It is now the only presence signal: no new table, and a session that
-- has not been seen for a while simply stops counting.
CREATE INDEX IF NOT EXISTS auth_sessions_seen_idx
  ON auth_sessions (user_id, last_seen_at DESC) WHERE revoked_at IS NULL;
