-- Optional registration ceiling, independent of competition structure.
-- Existing categories remain unrestricted by this new policy.
ALTER TABLE tournament_categories ADD COLUMN dupr_max REAL
  CHECK (dupr_max IS NULL OR (dupr_max > 0 AND dupr_max <= 8));
