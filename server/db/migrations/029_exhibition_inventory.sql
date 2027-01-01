-- Exhibition inventory: what has been shown, and when to warn the operator.
--
-- The pool is a fixed set of pre-generated games and the schedule is a shuffled
-- cycle through it, so "inventory" is not a stock level — it is how many games
-- in the current cycle have not been aired yet. These columns make that
-- observable without changing the schedule:
--
--   shown_count   how many times a game has gone on air (used for reporting and
--                 for spotting a pool that is being leaned on).
--   last_shown_at when it last started. Also the concurrency guard: two serverless
--                 instances that advance the cycle at the same instant cannot both
--                 count the same airing.
--
-- Nothing is dropped or rewritten: rows generated before 1+0 bullet was retired
-- stay exactly where they are, and the service simply stops scheduling them.
ALTER TABLE exhibition_games ADD COLUMN IF NOT EXISTS shown_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE exhibition_games ADD COLUMN IF NOT EXISTS last_shown_at TIMESTAMPTZ;
-- Recordings written by the v2 generator carry their SAN list and start position,
-- so the server can publish a move list without replaying the game twice.
ALTER TABLE exhibition_games ADD COLUMN IF NOT EXISTS sans JSONB;
ALTER TABLE exhibition_games ADD COLUMN IF NOT EXISTS initial_fen TEXT;

CREATE INDEX IF NOT EXISTS exhibition_games_shown_idx
  ON exhibition_games (time_control, shown_count);

-- One row per time control: the last time the operator was warned that the cycle
-- is nearly exhausted. A row older than the cooldown is allowed to warn again.
CREATE TABLE IF NOT EXISTS exhibition_inventory_alerts (
  time_control TEXT PRIMARY KEY CHECK (time_control IN ('bullet', 'blitz', 'rapid')),
  remaining INTEGER NOT NULL,
  pool_size INTEGER NOT NULL,
  alerted_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
