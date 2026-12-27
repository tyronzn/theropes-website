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
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rider_booking  ON rider(booking_id);
CREATE INDEX IF NOT EXISTS idx_rider_envelope ON rider(envelope_id);

-- Backfill. Every existing booking held exactly one set of rider details, so
-- those become rider 1. Riders 2..n on an old booking were never recorded and
-- cannot be invented here; booking.riders still says how many were paid for,
-- and the gap is visible rather than papered over.
INSERT INTO rider (id,booking_id,position,name,dob,minor,emergency,
                   envelope_id,indemnity_status,created_at,updated_at)
SELECT 'rdr_' || b.id || '_1', b.id, 1, b.name, COALESCE(b.dob,''), b.minor, b.emergency,
       b.envelope_id, COALESCE(b.indemnity_status,'none'), b.created_at, b.updated_at
  FROM booking b
 WHERE NOT EXISTS (SELECT 1 FROM rider r WHERE r.booking_id = b.id);
