-- Manual participant DUPR identity is tournament-scoped. Linked accounts retain user_profiles.dupr_id.
-- Additive, nullable: existing participants, payments and results are not rewritten.
ALTER TABLE tournament_player_profiles ADD COLUMN dupr_id TEXT;
