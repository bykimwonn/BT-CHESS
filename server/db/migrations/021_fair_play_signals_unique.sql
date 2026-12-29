-- 021: one fair-play signal row per (game, player, kind).
--
-- Telemetry arrives in batches and a review can be re-run, so signals are now
-- written with an upsert. That needs a unique topic key: without it, every batch
-- would add another row and the admin summary would double-count.
--
-- Older rows are folded first, keeping the most recent row for each topic.

DELETE FROM fair_play_signals old
 USING fair_play_signals keeper
 WHERE old.game_id = keeper.game_id
   AND old.user_id = keeper.user_id
   AND old.kind = keeper.kind
   AND old.id < keeper.id;

CREATE UNIQUE INDEX IF NOT EXISTS fair_play_signals_topic_key
  ON fair_play_signals (game_id, user_id, kind);
