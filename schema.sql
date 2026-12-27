-- The Ropes — booking store (Cloudflare D1)

CREATE TABLE IF NOT EXISTS rate (
  id          TEXT PRIMARY KEY,         -- public | ht_adult_guest | ht_child_guest | ht_member | ht_member_female
  label       TEXT NOT NULL,
  cents       INTEGER NOT NULL,         -- per rider, per slot, in ZAR cents
  needs_approval INTEGER NOT NULL DEFAULT 0,  -- Home Towers guests need group approval
  public      INTEGER NOT NULL DEFAULT 1,     -- 0 = not shown on the public rate card
  sort        INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS booking (
  id            TEXT PRIMARY KEY,       -- TR-xxxxx
  status        TEXT NOT NULL,          -- held|awaiting_payment|paid|awaiting_approval|confirmed|cancelled|expired
  slot_key      TEXT NOT NULL,          -- YYYY-MM-DDTHH
  slot_date     TEXT NOT NULL,
  slot_hour     INTEGER NOT NULL,
  rate_id       TEXT NOT NULL REFERENCES rate(id),
  riders        INTEGER NOT NULL,
  boards        INTEGER NOT NULL DEFAULT 0,
  day_passes    INTEGER NOT NULL DEFAULT 0,
  amount_cents  INTEGER NOT NULL,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL,
  phone         TEXT NOT NULL,
  dob           TEXT,
  emergency     TEXT,
  experience    TEXT,
  notes         TEXT,
  minor         INTEGER NOT NULL DEFAULT 0,
  payment_provider TEXT,
  payment_ref      TEXT,
  envelope_id      TEXT,                -- DocuSign envelope
  indemnity_status TEXT DEFAULT 'none', -- none|sent|signed|declined
  hold_expires_at  TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS booking_slot ON booking(slot_key);
CREATE INDEX IF NOT EXISTS booking_status ON booking(status);
CREATE INDEX IF NOT EXISTS booking_email ON booking(email);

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

-- Days the park is shut beyond the weekly closed day
-- One row per rider. A booking used to carry a count and a single date of
-- birth, so the 12+ gate and the child rate only ever reached the lead rider
-- and one waiver covered a group. Each rider now has their own record, their
-- own age check and their own envelope.
CREATE TABLE IF NOT EXISTS rider (
  id               TEXT PRIMARY KEY,
  booking_id       TEXT NOT NULL REFERENCES booking(id),
  position         INTEGER NOT NULL,          -- 1..n, 1 is the person who booked
  name             TEXT NOT NULL,
  dob              TEXT NOT NULL,
  minor            INTEGER NOT NULL DEFAULT 0,
  emergency        TEXT,
  envelope_id      TEXT,                      -- this rider's DocuSign envelope
  indemnity_status TEXT NOT NULL DEFAULT 'none',  -- none|sent|signed|declined
  checkin_token    TEXT,                      -- what the QR on their ticket holds
  checked_in_at    TEXT,
  checked_in_by    TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rider_booking  ON rider(booking_id);
CREATE INDEX IF NOT EXISTS idx_rider_envelope ON rider(envelope_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_rider_checkin ON rider(checkin_token);

CREATE TABLE IF NOT EXISTS closure (
  day     TEXT PRIMARY KEY,
  reason  TEXT
);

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

CREATE TABLE IF NOT EXISTS event_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id TEXT,
  kind       TEXT NOT NULL,
  detail     TEXT,
  created_at TEXT NOT NULL
);

INSERT OR REPLACE INTO rate (id,label,cents,needs_approval,public,sort) VALUES
  ('public',           'General Public',              25000, 0, 1, 1),
  ('ht_adult_guest',   'Home Towers Adult Guest',     20000, 1, 1, 2),
  ('ht_child_guest',   'Home Towers Guest Child',     15000, 1, 1, 3),
  ('ht_member',        'Home Towers Member',          10000, 0, 0, 4),
  ('ht_member_female', 'Female Home Towers Member',       0, 0, 0, 5);
