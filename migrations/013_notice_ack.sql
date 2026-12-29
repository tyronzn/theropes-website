-- 013: the CPA s49 risk notice, acknowledged at booking rather than at signing.
--
-- The notice was only ever shown on the signing page, which a rider reaches
-- AFTER they have paid. s49(4) looks to the point the consumer enters the
-- transaction, so the notice now sits above the pay button and the fact that
-- it was shown is recorded here, on the booking itself.
--
-- Nullable on purpose: bookings taken before this migration genuinely had no
-- acknowledgement, and inventing one would be the opposite of evidence.
--
-- SQLite has no ADD COLUMN IF NOT EXISTS. Re-running this fails with
-- "duplicate column name: notice_version", which means it is already applied.

ALTER TABLE booking ADD COLUMN notice_version TEXT;
ALTER TABLE booking ADD COLUMN notice_hash    TEXT;   -- SHA-256 of the exact words shown
ALTER TABLE booking ADD COLUMN notice_ack_at  TEXT;
ALTER TABLE booking ADD COLUMN notice_ip      TEXT;
