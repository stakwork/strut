-- The desk's DMs with workers, as its own steps keep them.
CREATE TABLE dms (
  key INTEGER PRIMARY KEY AUTOINCREMENT,
  pubkey TEXT NOT NULL,
  id TEXT UNIQUE,
  from_me INTEGER NOT NULL,
  kind TEXT NOT NULL,
  text TEXT,
  at INTEGER NOT NULL
) STRICT;
