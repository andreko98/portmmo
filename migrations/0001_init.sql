-- PortMMO schema. One row per character; inventory is a small JSON object so that each player action
-- writes one row (D1 Free: 100,000 rows written per day).
CREATE TABLE characters (
  id TEXT PRIMARY KEY,               -- server-generated guest id (128-bit random, hex)
  name TEXT NOT NULL,                -- generated, never typed by the player
  look TEXT NOT NULL,                -- "skin,hair,tunic" palette indexes
  seed INTEGER NOT NULL,             -- per-character seed for loot draws
  level INTEGER NOT NULL DEFAULT 1,
  xp INTEGER NOT NULL DEFAULT 0,     -- xp inside the current level
  gold INTEGER NOT NULL DEFAULT 0,
  zone TEXT NOT NULL DEFAULT 'town',
  window_start INTEGER NOT NULL,     -- ms, server clock: progress since then is unpaid
  last_claim_at INTEGER NOT NULL,    -- ms, server clock: last paying claim (cooldown)
  weapon TEXT,
  armor TEXT,
  inventory TEXT NOT NULL DEFAULT '{}',
  rev INTEGER NOT NULL DEFAULT 0,    -- bumped by every update; updates are conditional on it
  created_at INTEGER NOT NULL
);

-- Counters that limit guest creation (per day, per IP hash and hour). Old buckets are deleted lazily.
CREATE TABLE guest_quota (
  bucket TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
