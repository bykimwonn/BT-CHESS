-- A small, anonymous opening book learned from finished human games.
--
-- Two tables with different jobs:
--
--   game_archive — the *fact* that a game was learned from, so a retried
--   ingestion cannot count the same game twice. It keeps only the first 16
--   plies and the result, and is keyed by a salted hash of the game id rather
--   than the id itself: there is no path from this table back to a person,
--   while re-processing still collides with exactly one row.
--
--   opening_book — the aggregate a bot reads: for one position and one move,
--   how many games, and how the side that played that move did. Counts only,
--   never a game or a player.
--
-- Nothing here can identify a player: no ids, names, emails, PGN tags,
-- timestamps or comments are copied out of the original game.
CREATE TABLE IF NOT EXISTS game_archive (
  source_hash TEXT PRIMARY KEY,
  plies JSONB NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('white', 'black', 'draw')),
  termination TEXT,
  rated BOOLEAN NOT NULL DEFAULT FALSE,
  archived_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS opening_book (
  position_key TEXT NOT NULL,
  move_uci TEXT NOT NULL,
  ply INTEGER NOT NULL,
  games INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  draws INTEGER NOT NULL DEFAULT 0,
  losses INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (position_key, move_uci)
);

-- Bots look the position up and want the credible moves first.
CREATE INDEX IF NOT EXISTS opening_book_position_idx
  ON opening_book (position_key, games DESC);

-- Players are told their finished games may be used anonymously, and can say no.
-- Defaulting to true keeps existing behaviour for everyone who never looks at
-- the setting; the toggle in Settings is the plain-English opt-out.
ALTER TABLE users ADD COLUMN IF NOT EXISTS allow_game_archive BOOLEAN NOT NULL DEFAULT TRUE;
