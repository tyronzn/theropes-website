-- Sessions: a booking stops being "an hour" and becomes a length of time.
--
-- Every assumption below held everywhere in this project until the park named
-- eight new rates in one sitting (docs/rate-model.md):
--
--   a slot is an hour        -> sessions are 15, 30, 60 and 70 minutes
--   a slot is shared         -> one party to a session, nobody joins
--   price is per rider       -> four bands are flat for the session
--   capacity is four         -> ceilings are 1, 2 and 4, per band
--
-- and three rules had no home in the schema at all: a weekday restriction, a
-- day-wide supply cap, and an eligibility rule.
--
-- All of it lands as DATA on the rate row, not as branches in createBooking.
-- The same reasoning as minors_only in 011: that replaced a hardcoded
-- rateId === 'ht_child_guest' check, so the under-18 band that came later
-- needed a row and not a second branch. A ninth rate should cost a row.

-- How long the session runs. 60 keeps every existing band exactly as it was.
ALTER TABLE rate ADD COLUMN minutes INTEGER NOT NULL DEFAULT 60;

-- The rider ceiling for this band. SLOT_CAPACITY stays the park's absolute
-- limit; this narrows it per band and never widens it — the beginner package
-- is one rider, the short sessions two, the hour and group coaching four.
ALTER TABLE rate ADD COLUMN max_riders INTEGER NOT NULL DEFAULT 4;

-- 'per_rider' multiplies cents by the number of riding; 'flat' does not, and
-- cents is then the price of the whole session. R550 buys 30 minutes for two
-- people between them, not each.
ALTER TABLE rate ADD COLUMN price_mode TEXT NOT NULL DEFAULT 'per_rider';

-- Coaching and the beginner package include gear, so the R50 board add-on must
-- not be offered on top of them. A flag rather than a price of zero: the point
-- is that the question is not asked, not that the answer is free.
ALTER TABLE rate ADD COLUMN includes_gear INTEGER NOT NULL DEFAULT 0;

-- NULL = any day the park is open. 0-6 with 0 = Sunday, matching
-- strftime('%w') and JS getUTCDay(), so Grom Sundays is 0 and Ladies
-- Thursdays is 4.
--
-- This narrows the BAND, never the day: a theme rate is an extra band on its
-- day and does not take the day over, so General Public still sells on a
-- Sunday beside Grom Sundays. Settled 2027-01-01.
ALTER TABLE rate ADD COLUMN weekday INTEGER;

-- Rider places this band may sell across one day. NULL = no limit. Twelve for
-- Grom Sundays, and it counts RIDERS, not bookings: a booking of three
-- children uses three of the twelve. Settled 2027-01-01.
ALTER TABLE rate ADD COLUMN day_cap INTEGER;

-- A published restriction on who may ride this band, shown to the customer and
-- declared by them at booking. NULL = anyone. Holding the words here rather
-- than in the page means the declaration recorded against a rider and the
-- sentence they agreed to cannot drift apart.
ALTER TABLE rate ADD COLUMN eligibility TEXT;

-- Whether staff may book this band at the desk for somebody who turned up
-- without one. Wake Skate Wednesday welcomes walk-ins; nothing else does.
ALTER TABLE rate ADD COLUMN walk_in INTEGER NOT NULL DEFAULT 0;

-- The rider's own declaration that they qualify for a restricted band.
--
-- Three states, and the difference between them is the point, exactly as
-- marketing_consent keeps three in 014: NULL was never asked, 0 was asked and
-- declined, 1 was declared. Only 1 permits the booking. It is never inferred
-- from anything and never defaulted.
--
-- It records that somebody SAID THEY QUALIFIED for a band, which is why it is
-- not a gender column: the park needs the declaration, not a gender held
-- against every rider who ever books. Declared on /legal#data, kept for the
-- booking's own three years, and used for nothing else.
ALTER TABLE rider ADD COLUMN eligibility_ack INTEGER;
ALTER TABLE rider ADD COLUMN eligibility_ack_at TEXT;

-- When the session starts, in minutes from midnight park time, and how long it
-- runs. slot_hour stays and is now DERIVED from slot_start_min — it is the
-- hour the session begins in, which is what the day sheet groups on. Anything
-- printing a time range must read these two, because slot_hour alone cannot
-- tell 08:00-09:00 from 08:15-08:30.
ALTER TABLE booking ADD COLUMN slot_start_min INTEGER;
ALTER TABLE booking ADD COLUMN slot_minutes INTEGER;

-- Backfilled, unlike the nullable columns in 013 and 018. Those were left alone
-- because an older booking genuinely had no acknowledgement and no payment
-- method, so inventing one would be a guess dressed as evidence. This is the
-- opposite: an old booking really was a 60-minute session starting on the
-- hour. The value is recoverable, so it is recovered.
UPDATE booking SET slot_start_min = slot_hour * 60, slot_minutes = 60
 WHERE slot_start_min IS NULL;

-- The day cap sums riders for one band across one date.
CREATE INDEX IF NOT EXISTS booking_date_rate ON booking(slot_date, rate_id);
