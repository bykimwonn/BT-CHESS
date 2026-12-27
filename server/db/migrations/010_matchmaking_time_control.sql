-- Matchmaking needs the full time control, not only the category, so a ticket
-- can be paired by the GET /api/matchmaking sweep (or by another player) after
-- the request that created it has finished. Presets can be reconstructed from
-- the category, but custom controls cannot.
ALTER TABLE matchmaking_tickets ADD COLUMN IF NOT EXISTS time_control JSONB;
-- The rating window is part of the pairing rule, so a sweep must use the same
-- value the player accepted rather than a default.
ALTER TABLE matchmaking_tickets ADD COLUMN IF NOT EXISTS rating_range INTEGER NOT NULL DEFAULT 300;

-- A one-tap invite lets the creator pick a colour; 'random' keeps the old
-- coin-flip behaviour at accept time.
ALTER TABLE challenges ADD COLUMN IF NOT EXISTS creator_color TEXT NOT NULL DEFAULT 'random';
