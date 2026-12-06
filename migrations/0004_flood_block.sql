-- Set by a channel that closed this character's socket for sending too many messages (ms). Until
-- then the lobby refuses every channel join without calling a channel object.
ALTER TABLE characters ADD COLUMN blocked_until INTEGER NOT NULL DEFAULT 0;
