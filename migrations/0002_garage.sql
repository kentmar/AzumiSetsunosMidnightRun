-- Restoration garage + an explicit record of accepted earn events.
--
-- `events` is the acceptance gate for every earn call: one row per accepted
-- event (ref unique per player). Credits (ledger) and parts (garage) both hang
-- off an accepted event, so hitting the daily Credit cap can't be used to
-- replay events for parts, and interval limits are measured on events, not on
-- payouts.

CREATE TABLE events (
  player_id   TEXT NOT NULL REFERENCES players(id),
  ref         TEXT NOT NULL,
  kind        TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (player_id, ref)
);
CREATE INDEX events_kind ON events(player_id, kind, created_at);

CREATE TABLE garage (
  player_id   TEXT NOT NULL REFERENCES players(id),
  part_id     TEXT NOT NULL,
  source      TEXT NOT NULL,      -- the event ref that awarded it
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (player_id, part_id)
);
