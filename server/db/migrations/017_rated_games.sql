-- 017: rated vs casual games.
--
-- Challenges may be posted as casual (unrated): the board, clocks, escrow and
-- ledger behave identically, but no rating is transferred. Existing rows are
-- rated, so the default keeps every historical challenge and game unchanged.
ALTER TABLE challenges ADD COLUMN IF NOT EXISTS rated BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE games ADD COLUMN IF NOT EXISTS rated BOOLEAN NOT NULL DEFAULT TRUE;

-- Rating-period accounting only counts rated games now that casual ones exist.
CREATE INDEX IF NOT EXISTS games_rated_ended_idx ON games (rated, ended_at DESC);
