-- 020: display names are one case-insensitive namespace.
--
-- Two players may not share a display name (in any casing): the board, the chat
-- and the admin queue all address people by it. Usernames were already unique;
-- this closes the same door for the friendlier name shown next to them.
--
-- Existing duplicates are disambiguated first, keeping the earliest account
-- (lowest user id) exactly as it is and suffixing later ones with a short,
-- stable slice of their id. The unique index below is then the hard guarantee,
-- and creating it is also the check that nothing was missed.

UPDATE profiles p
   SET display_name = left(p.display_name, 30) || ' #' || right(p.user_id::text, 8)
 WHERE EXISTS (
   SELECT 1 FROM profiles q
    WHERE q.user_id <> p.user_id
      AND lower(q.display_name) = lower(p.display_name)
      AND q.user_id < p.user_id
 );

CREATE UNIQUE INDEX IF NOT EXISTS profiles_display_name_key ON profiles (lower(display_name));
