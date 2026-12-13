-- Night Run: NYC backend schema (D1 / SQLite).
--
-- Migration-ready by design (docs/PRD.md §05): every record hangs off our own
-- stable players.id, never off a login method. Ways to sign in live in
-- `identities` (today: provider 'email'; later e.g. 'wix' member ids), so a
-- store/auth provider can be added or swapped without moving any data.

CREATE TABLE players (
  id            TEXT PRIMARY KEY,          -- opaque, stable forever
  created_at    INTEGER NOT NULL,          -- unix ms
  licensed_at   INTEGER,                   -- null = guest
  display_name  TEXT,
  merged_into   TEXT                       -- guest claimed by this player (claim-once)
);

CREATE TABLE identities (
  provider      TEXT NOT NULL,             -- 'email' | later 'wix' | 'passkey' …
  subject       TEXT NOT NULL,             -- verified, normalised (email lowercased)
  player_id     TEXT NOT NULL REFERENCES players(id),
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (provider, subject)
);
CREATE INDEX identities_player ON identities(player_id);

CREATE TABLE sessions (
  token_hash    TEXT PRIMARY KEY,          -- sha-256 of the cookie token
  player_id     TEXT NOT NULL REFERENCES players(id),
  kind          TEXT NOT NULL,             -- 'guest' | 'license'
  created_at    INTEGER NOT NULL,
  last_seen     INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL           -- guests: sliding 7 days
);
CREATE INDEX sessions_player ON sessions(player_id);

-- Append-only Credit ledger. balance = SUM(amount). `ref` makes every grant
-- idempotent per player (retries, double taps, replays pay once).
CREATE TABLE ledger (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id     TEXT NOT NULL REFERENCES players(id),
  amount        INTEGER NOT NULL,
  kind          TEXT NOT NULL,             -- sprint_set | daily_first | streak | endurance_lap | endurance_finish | legacy_import | guest_claim | redeem_hold …
  ref           TEXT NOT NULL,
  day           TEXT NOT NULL,             -- UTC YYYY-MM-DD, for the daily earn cap
  created_at    INTEGER NOT NULL,
  UNIQUE (player_id, ref)
);
CREATE INDEX ledger_player_day ON ledger(player_id, day);

CREATE TABLE auth_codes (
  email         TEXT PRIMARY KEY,
  code_hash     TEXT NOT NULL,
  expires_at    INTEGER NOT NULL,
  attempts      INTEGER NOT NULL DEFAULT 0,
  sent_at       INTEGER NOT NULL
);

-- fixed-window rate limits (key = action:subject)
CREATE TABLE rate_limits (
  key           TEXT PRIMARY KEY,
  count         INTEGER NOT NULL,
  window_start  INTEGER NOT NULL
);

-- best time per player per board ('endurance' | 'daily:YYYY-MM-DD')
CREATE TABLE race_results (
  board         TEXT NOT NULL,
  player_id     TEXT NOT NULL REFERENCES players(id),
  time          REAL NOT NULL,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (board, player_id)
);
CREATE INDEX race_board_time ON race_results(board, time);
