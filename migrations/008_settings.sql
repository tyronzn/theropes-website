-- A small key/value store for things that change at runtime.
--
-- It exists because of the Instagram token. That token rotates every 60 days,
-- and a Worker secret is write-only — it cannot be read back or updated from
-- code — so a rotating credential cannot live there. It also holds the cached
-- feed, so the public page never calls Instagram per visitor.

CREATE TABLE IF NOT EXISTS setting (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  updated_at TEXT NOT NULL
);
