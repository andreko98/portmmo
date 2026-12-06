-- The channel a character was last admitted to ("<zone>:<n>"), so that a zone change can remove the
-- character from it. Written only when it changes (never on the emote path).
ALTER TABLE characters ADD COLUMN channel TEXT;
