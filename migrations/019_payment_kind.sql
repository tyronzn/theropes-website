-- How the money was taken, as a column rather than a sentence.
--
-- payment_note is free text and holds whatever staff typed ("receipt 0041",
-- "paid by the dad"). A day's takings can only be totalled by method if the
-- method is its own field with a fixed set of values, so the Takings tab is
-- reading a column and not doing string surgery on a note.
--
-- Nullable on purpose, and deliberately not backfilled. NULL means nobody
-- recorded a method, which is the honest answer for any row written before
-- this and for an online payment, where the park never handled the money.
-- The tab reports those apart rather than guessing them into a bucket.
--
-- The allowed values live in ONE place, src/takings.js PAYMENT_KINDS, and are
-- checked server-side in markPaid. A CHECK constraint here would mean a
-- migration every time the park adds a payment method, for a list the admin
-- UI already constrains at the only point it is written.
ALTER TABLE booking ADD COLUMN payment_kind TEXT;

CREATE INDEX IF NOT EXISTS booking_paid_at ON booking(paid_at);
