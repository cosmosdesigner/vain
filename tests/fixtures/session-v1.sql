-- Version 1 compatibility fixture: ordered journal before writer leases and output references.
CREATE TABLE sessions (
  workspace TEXT NOT NULL, profile TEXT NOT NULL, id TEXT NOT NULL,
  PRIMARY KEY (workspace, profile, id)
) STRICT;
CREATE TABLE turns (
  seq INTEGER PRIMARY KEY, workspace TEXT NOT NULL, profile TEXT NOT NULL,
  session_id TEXT NOT NULL, id TEXT NOT NULL,
  UNIQUE (workspace, profile, session_id, id),
  FOREIGN KEY (workspace, profile, session_id) REFERENCES sessions
) STRICT;
CREATE TABLE events (
  seq INTEGER PRIMARY KEY, turn_seq INTEGER NOT NULL REFERENCES turns,
  id TEXT NOT NULL UNIQUE, type TEXT NOT NULL, body TEXT NOT NULL
) STRICT;
CREATE INDEX events_turn ON events (turn_seq, seq);
PRAGMA user_version = 1;
