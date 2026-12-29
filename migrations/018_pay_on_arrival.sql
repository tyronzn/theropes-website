-- Paying at the park.
--
-- No payment provider is live yet (Yoco is not set up), so every booking was
-- stranded in awaiting_payment and swept to expired ten minutes later. The
-- park could not take a booking at all. This adds the honest alternative the
-- business already runs on: book now, pay at the desk.
--
-- It is NOT a discount, a deposit or a different rate. The amount is the same
-- and amount_cents still holds it. What changes is only WHEN the money moves,
-- so the columns here record that, and nothing about the price.
--
--   payment_method  'online' once a provider cleared it, 'arrival' when it is
--                   to be collected at the desk. NULL on every booking taken
--                   before this migration — those predate the choice and must
--                   not be made to look like either one.
--   paid_at         when the money was actually taken. NULL means outstanding.
--   paid_by         the admin who took it at the desk; NULL for online, where
--                   the provider is the witness and no staff member is.
--   payment_note    cash, card machine, EFT — what staff actually did.
--
-- Deliberately NOT backfilled. A booking taken before this genuinely has no
-- record of when it was paid, and writing updated_at into paid_at would be a
-- guess that looks like evidence. "Owed" is therefore payment_method='arrival'
-- AND paid_at IS NULL, which is false for every historical row, which is the
-- correct answer for them.
ALTER TABLE booking ADD COLUMN payment_method TEXT;
ALTER TABLE booking ADD COLUMN paid_at        TEXT;
ALTER TABLE booking ADD COLUMN paid_by        TEXT;
ALTER TABLE booking ADD COLUMN payment_note   TEXT;

-- The day sheet and the Bookings tab both ask "who still owes?".
CREATE INDEX IF NOT EXISTS booking_unpaid ON booking(payment_method, paid_at);
