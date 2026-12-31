-- Bot ladder: a bot game is a browser-side game, recorded so a crown can be
-- checked rather than claimed.
--
-- The row is created before the first move and carries the colour the player
-- chose. On finish, the server replays the submitted move list with the same
-- chess rules the rest of the app uses: every move must be legal and the final
-- position must really be over. Nothing here is money, rating, tournament entry
-- or a prize — a bot's moves cannot be proven, so bot results must never touch
-- any of those.
CREATE TABLE IF NOT EXISTS bot_games (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL,
  bot_level INTEGER NOT NULL CHECK (bot_level BETWEEN 1 AND 20),
  player_color TEXT NOT NULL CHECK (player_color IN ('white', 'black')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'finished', 'abandoned')),
  result TEXT CHECK (result IN ('win', 'draw', 'loss')),
  moves JSONB,
  plies INTEGER,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS bot_games_user_idx ON bot_games (user_id, started_at DESC);
CREATE INDEX IF NOT EXISTS bot_games_active_idx ON bot_games (user_id, status);

-- One crown per bot per player, for ever. The primary key is the whole rule:
-- a retried request, a second win, or two tabs finishing at once can only ever
-- insert one row.
CREATE TABLE IF NOT EXISTS bot_crowns (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL,
  bot_level INTEGER NOT NULL CHECK (bot_level BETWEEN 1 AND 20),
  game_id UUID REFERENCES bot_games(id) ON DELETE SET NULL,
  awarded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, bot_id)
);

CREATE INDEX IF NOT EXISTS bot_crowns_user_idx ON bot_crowns (user_id, bot_level DESC);
