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

-- Days the park is shut beyond the weekly closed day
CREATE TABLE IF NOT EXISTS closure (
  day     TEXT PRIMARY KEY,
  reason  TEXT
);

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
