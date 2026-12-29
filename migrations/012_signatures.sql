-- In-house waiver signing. Replaces the DocuSign envelope entirely: the rider
-- signs on their own device from their own ticket link, and this table is the
-- evidence if a claim is ever brought.
--
-- Designed around ECTA s15(3), which weighs a data message on how reliably it
-- was generated and stored, how its integrity was maintained, and how the
-- signer was identified. Each column below answers one of those.
--
-- APPEND ONLY. Nothing in this codebase updates a row here. A correction is a
-- new row; rider.indemnity_status is the derived summary, this is the record.
-- row_hash covers the evidential columns, so a later edit to any of them is
-- detectable rather than silent.
--
-- The unique index on (rider_id, role) is the concurrency guard: two tabs
-- submitting at once cannot both write a signature, and the second gets a
-- constraint error rather than a duplicate record.
CREATE TABLE IF NOT EXISTS signature (
  id              TEXT PRIMARY KEY,
  rider_id        TEXT NOT NULL REFERENCES rider(id),
  booking_id      TEXT NOT NULL REFERENCES booking(id),
  role            TEXT NOT NULL,              -- participant | guardian
  signer_name     TEXT NOT NULL,              -- typed by the signer, as given
  relationship    TEXT,                       -- guardian only: mother, father, legal guardian
  signature_svg   TEXT NOT NULL,              -- the drawn mark, as an SVG path
  waiver_version  TEXT NOT NULL,              -- the version meta on /waiver
  waiver_hash     TEXT NOT NULL,              -- SHA-256 of the exact clause text signed
  declaration     TEXT NOT NULL,              -- the exact words they agreed to
  acknowledged    INTEGER NOT NULL DEFAULT 0, -- the CPA s49 conspicuous notice was shown and ticked
  signed_at       TEXT NOT NULL,
  ip              TEXT,
  user_agent      TEXT,
  row_hash        TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_signature_rider_role ON signature(rider_id, role);
CREATE INDEX IF NOT EXISTS idx_signature_booking ON signature(booking_id);
