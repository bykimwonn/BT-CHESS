-- Puzzle training: a difficulty-accurate rating per puzzle, a Glicko rating per
-- player, and a saved position in the queue.
--
-- Why: the trainer used to pay a flat +8/-5 per attempt, so solving a mate in one
-- and a four-move defensive line were worth the same, and a puzzle's own number
-- never learned from the people who tried it. It also had no memory: reopening
-- the page could serve a position the player had already attempted.
--
-- Lichess rates every attempt as a game between the solver and the puzzle, Glicko-2
-- on both sides, first attempt only. These columns are what that needs.

-- ---------------------------------------------------------------- columns
-- Rating deviation and volatility for both sides of a puzzle attempt.
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS puzzle_rd INTEGER NOT NULL DEFAULT 350;
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS puzzle_volatility DOUBLE PRECISION NOT NULL DEFAULT 0.06;

ALTER TABLE puzzles ADD COLUMN IF NOT EXISTS rd INTEGER NOT NULL DEFAULT 80;
ALTER TABLE puzzles ADD COLUMN IF NOT EXISTS volatility DOUBLE PRECISION NOT NULL DEFAULT 0.06;
ALTER TABLE puzzles ADD COLUMN IF NOT EXISTS plays INTEGER NOT NULL DEFAULT 0;
ALTER TABLE puzzles ADD COLUMN IF NOT EXISTS solves INTEGER NOT NULL DEFAULT 0;
-- A settled puzzle moves by a fraction of a point per attempt. Rounding every step
-- would freeze it at its first number, so the exact value lives here and `rating`
-- is the rounded copy the UI reads.
ALTER TABLE puzzles ADD COLUMN IF NOT EXISTS rating_real DOUBLE PRECISION;

-- Where this player is in the queue. One row per player: the puzzle in front of
-- them, and the theme it came from.
CREATE TABLE IF NOT EXISTS puzzle_progress (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  current_puzzle_id TEXT REFERENCES puzzles(id) ON DELETE SET NULL,
  current_theme TEXT,
  served_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Only the first attempt at a puzzle is rated. This table is the guard: a claim
-- either inserts (first try, rate it) or conflicts (seen before, rate nothing).
CREATE TABLE IF NOT EXISTS puzzle_first_attempts (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  puzzle_id TEXT NOT NULL REFERENCES puzzles(id) ON DELETE CASCADE,
  correct BOOLEAN NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, puzzle_id)
);

-- "Has this player already tried this puzzle?" is asked on every hand-out, so it
-- must not be a table scan.
CREATE INDEX IF NOT EXISTS puzzle_attempts_user_puzzle_idx ON puzzle_attempts (user_id, puzzle_id);

-- ------------------------------------------------------------- backfill
-- Existing history decides both the "first attempt" table and the counters, so an
-- old account cannot farm a puzzle it has already done and a settled rating keeps
-- the evidence behind it.
INSERT INTO puzzle_first_attempts (user_id, puzzle_id, correct, created_at)
SELECT DISTINCT ON (user_id, puzzle_id) user_id, puzzle_id, correct, created_at
FROM puzzle_attempts
ORDER BY user_id, puzzle_id, created_at, id
ON CONFLICT DO NOTHING;

UPDATE puzzles p
SET plays = COALESCE(a.plays, 0), solves = COALESCE(a.solves, 0)
FROM (
  SELECT puzzle_id, count(*)::int AS plays, count(*) FILTER (WHERE correct)::int AS solves
  FROM puzzle_first_attempts GROUP BY puzzle_id
) a
WHERE a.puzzle_id = p.id;

-- Lichess ratings arrive settled (they have been played thousands of times); a
-- composed position has not been seen by anyone, so it must be allowed to move.
UPDATE puzzles SET rd = 250 WHERE source NOT LIKE 'lichess%';

-- Our own compositions shipped with hand-picked numbers. Re-derive them from how
-- hard the position actually is: solution length first (a one-move puzzle sits
-- near 950, every extra solver move adds about 250), then the theme (a quiet or
-- defensive move is harder than a fork; being told "mate in 1" makes it easier).
-- This mirrors ratingFromShape() in server/puzzles/rating.ts.
UPDATE puzzles SET rating = LEAST(2600, GREATEST(400,
      950
      + (GREATEST(1, CEIL(COALESCE(array_length(solution, 1), 1)::numeric / 2)) - 1) * 250
      + CASE
          WHEN theme = 'mateIn1' THEN -80
          WHEN theme LIKE 'mateIn%' THEN 0
          WHEN theme = 'fork' THEN -20
          WHEN theme IN ('hangingPiece', 'opening') THEN -40
          WHEN theme IN ('skewer', 'discoveredAttack', 'sacrifice', 'deflection') THEN 40
          WHEN theme = 'endgame' THEN 150
          WHEN theme IN ('quietMove', 'defensiveMove', 'zugzwang') THEN 200
          ELSE 0
        END
    ))
WHERE source NOT LIKE 'lichess%' AND source <> 'test';

UPDATE puzzles SET rating_real = rating WHERE rating_real IS NULL;
