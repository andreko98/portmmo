-- Budget for zone, gear and shop changes (10 at once, then one per minute per character), so one
-- client cannot spend the daily D1 write quota. Generic cell rate algorithm: the "theoretical arrival
-- time" in ms, saved in the same UPDATE as the change itself, so it costs no extra write.
ALTER TABLE characters ADD COLUMN change_tat INTEGER NOT NULL DEFAULT 0;
