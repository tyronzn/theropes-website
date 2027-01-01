-- The park's full rate card, as Tyron set it on 2027-01-01.
--
-- Migration 020 built the engine; this is the data it was built to carry. Every
-- one of these is a row and none of them needed a line of code, which was the
-- whole point of putting minutes, max_riders, price_mode, includes_gear,
-- weekday, day_cap and eligibility on the rate table.
--
-- Eight rates were named. Seven rows came out of them:
--
--   * the R800 Ladies Thursday hour is NOT a band. R200 per person times four
--     riders is exactly R800, and Tyron confirmed it is the same thing written
--     out, so a second Thursday row would have been two prices for one product.
--   * functions and events have no band at all. The answer is "DM us on
--     Instagram", which is copy on /rates and /book, not a bookable rate.
--
-- Prices are in cents. docs/rate-model.md is the reasoning; this is the record.

INSERT OR REPLACE INTO rate
  (id, label, cents, needs_approval, public, listed, sort, minors_only,
   minutes, max_riders, price_mode, includes_gear, weekday, day_cap,
   eligibility, walk_in)
VALUES

-- ---------------------------------------------------------------- sessions
-- Priced flat: the money buys the session, not the seat. Two riders on the
-- 30-minute session pay R550 between them. Board rental is still offered on
-- these two -- confirmed 2027-01-01, unlike the two coached bands below.
  ('session_15', '15 Minute Session',  30000, 0, 1, 1, 10, 0,
   15, 2, 'flat', 0, NULL, NULL, NULL, 0),

  ('session_30', '30 Minute Session',  55000, 0, 1, 1, 11, 0,
   30, 2, 'flat', 0, NULL, NULL, NULL, 0),

-- ---------------------------------------------------------------- coaching
-- Coaching and gear included, so includes_gear stops the board add-on being
-- offered at all -- the question is not asked, rather than asked and answered
-- with a zero.
--
-- The beginner package is one-on-one: max_riders 1, which is the narrowest
-- ceiling on the card and the reason max_riders is a column and not a constant.
  ('beginner', 'Beginner Package',     70000, 0, 1, 1, 12, 0,
   30, 1, 'flat', 1, NULL, NULL, NULL, 0),

-- 70 minutes, which is the band that forced reservation onto a per-day object:
-- it overruns the hour, so it cannot be decided by anything that owns only one.
  ('coaching_group', 'Group Coaching', 140000, 0, 1, 1, 13, 0,
   70, 4, 'flat', 1, NULL, NULL, NULL, 0),

-- ------------------------------------------------------------- theme days
-- weekday: 0 = Sunday ... 6 = Saturday, matching strftime('%w') and
-- getUTCDay(). It narrows the BAND, not the day: General Public still sells on
-- a Sunday beside Grom Sundays.
--
-- Grom Sundays is per child and minors_only, so every rider on the booking must
-- be under 18 on the day they ride -- the check MIN_RIDER_AGE still applies, so
-- in practice a grom is 12 to 17.
--
-- day_cap 12 counts RIDER PLACES across the whole Sunday, not bookings: a
-- booking of three children uses three of the twelve. One-hour sessions of up
-- to four, so the twelve places fill as three sessions. Settled 2027-01-01.
  ('grom_sunday', 'Grom Sundays',       15000, 0, 1, 1, 14, 1,
   60, 4, 'per_rider', 0, 0, 12, NULL, 0),

-- eligibility is the sentence the rider is shown and declares for themselves,
-- per rider, on the booking form. It lives here so the words on the page and
-- the words behind the declaration on the rider row cannot drift apart. It
-- records that somebody said they qualified; it is not a gender column.
  ('ladies_thursday', 'Ladies Thursdays', 20000, 0, 1, 1, 15, 0,
   60, 4, 'per_rider', 0, 4, NULL,
   'Ladies Thursdays are for ladies only. I confirm this rider qualifies.', 0),

-- walk_in: the only band staff may book at the desk for somebody who turned up
-- without one. Nothing reads this yet -- the walk-in screen is still to build
-- -- but the rate is the right place for the fact, not the screen.
--
-- "Weather permitting" is published copy, and a day that is off is shut with
-- the close-a-day tool, which already records a reason. No column for it.
  ('wakeskate_wednesday', 'Wake Skate Wednesdays', 20000, 0, 1, 1, 16, 0,
   60, 4, 'per_rider', 0, 3, NULL, NULL, 1);
