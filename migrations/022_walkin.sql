-- Walk-ins: a booking taken at the desk by a named member of staff.
--
-- Nothing in this codebase can take a rider who has no booking row -- the
-- waiver, the check-in gate, the ticket and the takings all hang off one. So a
-- walk-in is not a new kind of thing; it is an ordinary booking, made through
-- the same rules, with one extra fact recorded about it.
--
-- booked_by names the admin who took it. NULL means the customer booked it
-- themselves on the site, which is what every booking before this genuinely
-- was -- so it is nullable and deliberately not backfilled, in the manner of
-- items 31 and 18 rather than item 39: there is no value to recover, because
-- the fact did not exist.
--
-- It also qualifies the risk-notice columns beside it. notice_ip holds the
-- address the acknowledgement came from, and for a desk booking that is the
-- PARK's browser, not the customer's. booked_by is what says so. Reading a
-- notice acknowledgement without it would put the park's own IP against the
-- customer's consent and look like evidence it is not -- the same care taken
-- over medium='paper' in migration 015.
--
-- CPA s49 is unchanged by the counter: the notice must be in front of the
-- consumer before they enter the transaction, and at a desk that means staff
-- showing them the words. The admin panel prints the notice text from
-- /api/notice -- the same constant the signing page renders -- and the tick
-- says the rider was shown it, not that staff decided for them.

ALTER TABLE booking ADD COLUMN booked_by TEXT;

-- Staff look up "what did I take at the desk today" by date, which the day
-- sheet already indexes; this one is for "what has this person taken", which
-- the takings reconciliation will want next.
CREATE INDEX IF NOT EXISTS booking_booked_by ON booking(booked_by);
