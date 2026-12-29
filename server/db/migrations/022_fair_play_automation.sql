-- 022: fair-play automation.
--
-- Phase 1 stored per-game signals and sent anything elevated to an administrator.
-- That does not scale: a person cannot watch every match. These tables hold the
-- scoring model's output so the system can decide the obvious cases itself, keep
-- evidence for later, and hand only genuine ambiguity to a human.
--
-- Nothing here moves money or closes an account on its own. `restrict` pauses
-- staked play and holds payouts until a decision; free play is never touched.

CREATE TABLE IF NOT EXISTS fair_play_screenings (
  id BIGSERIAL PRIMARY KEY,
  game_id UUID NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  rating INTEGER NOT NULL,
  opponent_rating INTEGER,
  plies INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  matches INTEGER NOT NULL DEFAULT 0,
  expected_matches REAL NOT NULL DEFAULT 0,
  log_likelihood REAL NOT NULL DEFAULT 0,
  critical_plies INTEGER NOT NULL DEFAULT 0,
  critical_matches INTEGER NOT NULL DEFAULT 0,
  critical_expected REAL NOT NULL DEFAULT 0,
  critical_log_likelihood REAL NOT NULL DEFAULT 0,
  average_difficulty REAL NOT NULL DEFAULT 0,
  timing_correlation REAL,
  instant_critical INTEGER NOT NULL DEFAULT 0,
  score INTEGER NOT NULL DEFAULT 0,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (game_id, user_id)
);
CREATE INDEX IF NOT EXISTS fair_play_screenings_user_idx
  ON fair_play_screenings (user_id, created_at DESC);

-- One row per account: the running assessment the enforcement path reads.
CREATE TABLE IF NOT EXISTS player_fair_play_state (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'clear' CHECK (status IN ('clear', 'watch', 'restricted')),
  tier TEXT NOT NULL DEFAULT 'none' CHECK (tier IN ('none', 'monitor', 'review', 'restrict')),
  score INTEGER NOT NULL DEFAULT 0,
  screenings INTEGER NOT NULL DEFAULT 0,
  plies INTEGER NOT NULL DEFAULT 0,
  log_likelihood REAL NOT NULL DEFAULT 0,
  signals JSONB NOT NULL DEFAULT '{}'::jsonb,
  reason TEXT,
  model TEXT,
  restricted_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS player_fair_play_state_tier_idx
  ON player_fair_play_state (tier, score DESC);

-- Append-only: every automatic decision, every human override, kept for appeals.
CREATE TABLE IF NOT EXISTS fair_play_events (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  game_id UUID REFERENCES games(id) ON DELETE SET NULL,
  kind TEXT NOT NULL,
  tier TEXT,
  score INTEGER NOT NULL DEFAULT 0,
  actor_type TEXT NOT NULL DEFAULT 'system',
  actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fair_play_events_user_idx
  ON fair_play_events (user_id, created_at DESC);
