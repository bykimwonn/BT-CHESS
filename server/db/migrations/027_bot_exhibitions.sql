-- Bot exhibitions: pre-generated games replayed on a shared schedule.
--
-- The games are produced offline (scripts/generate-exhibitions.ts) and loaded
-- from the committed pool the first time an exhibition is served. Nothing on the
-- server plays chess here: it reads a move list with the time each move took and
-- works out where the board is now.
--
-- `moves` is [{ "uci": "e2e4", "ms": 1200 }, …] where `ms` is the think time the
-- move took. Cumulative ms is the schedule, so every viewer derives the same
-- position and the same clocks from the same row.
CREATE TABLE IF NOT EXISTS exhibition_games (
  id UUID PRIMARY KEY,
  time_control TEXT NOT NULL CHECK (time_control IN ('bullet', 'blitz', 'rapid')),
  white_bot TEXT NOT NULL,
  black_bot TEXT NOT NULL,
  white_level INTEGER NOT NULL,
  black_level INTEGER NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('white', 'black', 'draw')),
  termination TEXT NOT NULL,
  opening TEXT,
  moves JSONB NOT NULL,
  ply INTEGER NOT NULL,
  duration_ms BIGINT NOT NULL,
  -- No game may enter the pool twice, even across regenerated batches.
  sequence_hash TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS exhibition_games_pool_idx
  ON exhibition_games (time_control, created_at);

-- One row per time control: the shuffled without-replacement order for the
-- current cycle, how far through it we are, and when the current game started.
-- `anchor_at` is a server clock, never the viewer's, so a refresh or a lost
-- connection lands on exactly the same board everyone else is watching.
CREATE TABLE IF NOT EXISTS exhibition_cycles (
  time_control TEXT PRIMARY KEY CHECK (time_control IN ('bullet', 'blitz', 'rapid')),
  order_ids JSONB NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  anchor_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
