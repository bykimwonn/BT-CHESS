-- Quick match heartbeats, privacy controls and direct challenge inbox.
ALTER TABLE matchmaking_tickets ADD COLUMN IF NOT EXISTS last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE challenges DROP CONSTRAINT IF EXISTS challenges_status_check;
ALTER TABLE challenges ADD CONSTRAINT challenges_status_check CHECK (status IN ('open','accepted','declined','cancelled','expired','matched'));
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS hide_online_status BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS allow_direct_challenges BOOLEAN NOT NULL DEFAULT TRUE;
CREATE TABLE IF NOT EXISTS user_blocks (
  blocker_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (blocker_id, blocked_id),
  CHECK (blocker_id <> blocked_id)
);
CREATE INDEX IF NOT EXISTS challenges_direct_inbox_idx ON challenges (opponent_id, status, expires_at DESC) WHERE kind = 'direct';
CREATE INDEX IF NOT EXISTS users_username_prefix_idx ON users (lower(username) text_pattern_ops);
DO $$ BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
  CREATE INDEX IF NOT EXISTS users_username_trgm_idx ON users USING gin (lower(username) gin_trgm_ops);
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'pg_trgm unavailable; prefix username index remains available';
END $$;
-- Preserve the bot/human-game separation. Some deployments may already have the
-- bot ladder table even though this source snapshot does not include its migration.
DO $$ BEGIN
  IF to_regclass('public.bot_games') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE bot_games ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT ''ladder''';
    EXECUTE 'ALTER TABLE bot_games ADD COLUMN IF NOT EXISTS time_control JSONB';
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.bot_games'::regclass AND conname='bot_games_source_check') THEN
      EXECUTE 'ALTER TABLE bot_games ADD CONSTRAINT bot_games_source_check CHECK (source IN (''ladder'',''quick_fallback'',''practice''))';
    END IF;
  ELSE
    RAISE NOTICE 'bot_games table absent in this schema; no bot-game table was created';
  END IF;
END $$;
