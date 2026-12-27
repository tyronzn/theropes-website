-- Telegram bot — one chat is bound to one role.
--
-- Nobody types a password into a chat window: both roles bind by following a
-- one-time deep link generated from a page they are already signed in to
-- (/account for a rider, /admin for staff). The link carries a token, the
-- token is burned on use, and the chat is bound to whatever the token said.

CREATE TABLE IF NOT EXISTS telegram_invite (
  token_hash  TEXT PRIMARY KEY,       -- SHA-256; the raw token lives only in the link
  role        TEXT NOT NULL,          -- admin | customer
  customer_id TEXT,                   -- set for customer invites
  expires_at  TEXT NOT NULL,
  used_at     TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS telegram_invite_expires ON telegram_invite(expires_at);

CREATE TABLE IF NOT EXISTS telegram_link (
  chat_id      TEXT PRIMARY KEY,
  role         TEXT NOT NULL,         -- admin | customer
  customer_id  TEXT REFERENCES customer(id) ON DELETE CASCADE,
  username     TEXT,                  -- @handle, for the admin's own reference
  created_at   TEXT NOT NULL,
  last_seen_at TEXT
);
CREATE INDEX IF NOT EXISTS telegram_link_role ON telegram_link(role);
CREATE INDEX IF NOT EXISTS telegram_link_customer ON telegram_link(customer_id);
