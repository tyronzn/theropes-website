-- Customer accounts — magic-link sign in, so no password is ever stored.
--
-- Bookings are NOT re-keyed onto customer.id. booking.email is already
-- indexed and is what ties a person to their history, which means every
-- booking made before accounts existed shows up the moment they sign in.
-- A customer row is a convenience (their name, their sessions), not the
-- owner of the booking.

CREATE TABLE IF NOT EXISTS customer (
  id           TEXT PRIMARY KEY,        -- cus_xxxxxxxx
  email        TEXT NOT NULL UNIQUE,    -- stored lowercased; the join key
  name         TEXT,
  phone        TEXT,
  created_at   TEXT NOT NULL,
  last_seen_at TEXT
);

-- One-shot sign-in tokens. Only the SHA-256 of the token is stored, so a
-- leaked database cannot be used to sign in as anybody.
CREATE TABLE IF NOT EXISTS login_token (
  token_hash  TEXT PRIMARY KEY,
  email       TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  used_at     TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS login_token_email ON login_token(email);
CREATE INDEX IF NOT EXISTS login_token_expires ON login_token(expires_at);

-- Sessions live in the database rather than in a signed cookie so that
-- signing out, and deleting an account, actually revoke access.
CREATE TABLE IF NOT EXISTS customer_session (
  token_hash  TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customer(id),
  expires_at  TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS customer_session_customer ON customer_session(customer_id);
CREATE INDEX IF NOT EXISTS customer_session_expires ON customer_session(expires_at);
