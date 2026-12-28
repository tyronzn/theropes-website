-- Named admin users.
--
-- Until now there was one ADMIN_PASSWORD and no user table, so the event log
-- could say a booking was approved but never by whom. Approvals and
-- cancellations move money, so "who" is the point of this migration.
--
-- ADMIN_PASSWORD does not go away: it stays as the break-glass owner login
-- and is the only way to mint the first invite, so there is no state in which
-- the park is locked out of its own admin.

CREATE TABLE IF NOT EXISTS admin (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL,
  display_name  TEXT NOT NULL,
  -- PBKDF2-HMAC-SHA256. The iteration count is stored per row so it can be
  -- raised later without invalidating anyone's existing password.
  password_hash TEXT,
  password_salt TEXT,
  iterations    INTEGER,
  disabled      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  created_by    TEXT,
  last_login_at TEXT
);

-- Case-insensitive: "Justin" and "justin" must not be two people.
CREATE UNIQUE INDEX IF NOT EXISTS admin_username ON admin(lower(username));

-- One-time invite. The admin sets their own password through it, so no one
-- ever types a password on another person's behalf and no initial password
-- exists to be intercepted.
CREATE TABLE IF NOT EXISTS admin_invite (
  token_hash   TEXT PRIMARY KEY,
  admin_id     TEXT NOT NULL REFERENCES admin(id),
  expires_at   TEXT NOT NULL,
  used_at      TEXT,
  created_at   TEXT NOT NULL,
  created_by   TEXT
);
CREATE INDEX IF NOT EXISTS admin_invite_admin ON admin_invite(admin_id);
CREATE INDEX IF NOT EXISTS admin_invite_expires ON admin_invite(expires_at);

-- Sessions live in D1, not in a signed cookie, so disabling or deleting an
-- admin actually revokes them mid-shift rather than waiting out the expiry.
CREATE TABLE IF NOT EXISTS admin_session (
  token_hash  TEXT PRIMARY KEY,
  admin_id    TEXT NOT NULL REFERENCES admin(id),
  expires_at  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  ip          TEXT
);
CREATE INDEX IF NOT EXISTS admin_session_admin ON admin_session(admin_id);
CREATE INDEX IF NOT EXISTS admin_session_expires ON admin_session(expires_at);
