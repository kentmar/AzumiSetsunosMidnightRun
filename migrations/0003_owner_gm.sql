-- Owner identity (PRD G1): passkeys for the owner, GM unlock per session, audit.
--
-- The owner is whoever holds the license whose email equals the OWNER_EMAIL
-- secret. Only that player can register passkeys; GM opens for a session only
-- after a fresh passkey assertion with user verification (Face ID / Touch ID /
-- device PIN), and closes after GM_TTL or on exit. Changing OWNER_EMAIL or
-- deleting rows here revokes access.

CREATE TABLE passkeys (
  id          TEXT PRIMARY KEY,           -- credential id (base64url)
  player_id   TEXT NOT NULL REFERENCES players(id),
  public_key  TEXT NOT NULL,              -- COSE key (base64url)
  counter     INTEGER NOT NULL DEFAULT 0,
  transports  TEXT,                       -- JSON array
  created_at  INTEGER NOT NULL,
  last_used   INTEGER
);
CREATE INDEX passkeys_player ON passkeys(player_id);

-- one pending WebAuthn challenge per session (or per browser before sign-in)
ALTER TABLE sessions ADD COLUMN challenge TEXT;
ALTER TABLE sessions ADD COLUMN challenge_expires INTEGER;
-- GM is open for this session until (unix ms); NULL = closed
ALTER TABLE sessions ADD COLUMN gm_until INTEGER;

CREATE TABLE gm_audit (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id   TEXT,
  action      TEXT NOT NULL,              -- passkey_added | gm_open | gm_close | denied
  detail      TEXT,
  ip          TEXT,
  created_at  INTEGER NOT NULL
);
