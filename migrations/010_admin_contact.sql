-- 010: contact details on a staff account, and the ability to edit one.
--
-- `email` earns its place: Resend is already wired, so an invite or a reset
-- link can be emailed to the person instead of copied out of the screen by
-- hand. `phone` does nothing functional — it is a roster note for whoever is
-- running the day and wants to ring someone who has not turned up. Neither is
-- used to authenticate anybody: a password and a one-time link do that.
--
-- SQLite has no ADD COLUMN IF NOT EXISTS, so re-running this file fails with
-- "duplicate column name". That error means it is already applied.

ALTER TABLE admin ADD COLUMN email TEXT;
ALTER TABLE admin ADD COLUMN phone TEXT;
