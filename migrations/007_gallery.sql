-- Gallery photos.
--
-- The bytes live in R2 under `key`; this table is the running order, the
-- captions and the alt text. Keeping the order in D1 rather than in object
-- names means reordering is an UPDATE, not a copy of the whole bucket.

CREATE TABLE IF NOT EXISTS gallery (
  id           TEXT PRIMARY KEY,
  key          TEXT NOT NULL UNIQUE,   -- the R2 object key
  caption      TEXT,
  alt          TEXT,
  position     INTEGER NOT NULL,
  content_type TEXT NOT NULL,
  bytes        INTEGER,
  width        INTEGER,
  height       INTEGER,
  created_at   TEXT NOT NULL,
  created_by   TEXT
);
CREATE INDEX IF NOT EXISTS gallery_position ON gallery(position);
