# The rate model

Written 2027-01-01, from Tyron's rates given in sequence on the same day.

This page exists because eight new rates arrived one after another and each one
introduced a **new kind of rule**, not just a new price. Before this, every band
was the same shape: a price per rider, on a one-hour slot, on any open day, for
up to four riders. Seven of those four assumptions are now variable.

**The engine is built and live** as of 2027-01-01 (CLAUDE.md item 39): the
15-minute grid, exclusive sessions, per-band durations, rider ceilings, flat
pricing, gear inclusion, weekday restriction, the day-wide cap and the
eligibility declaration all work and are tested on production.

**The bands are seeded** as of 2027-01-01 (migration `021_rate_bands.sql`,
CLAUDE.md item 40). Eight rates were named and **seven rows** came out of them:
the R800 Ladies Thursday hour is R200 × 4 written out rather than a band of its
own, and functions and events have no band at all. None of them needed code.

The four open values were settled the same day:

| Question | Answer |
|---|---|
| Grom session length | **One hour**, so the twelve places fill as three sessions |
| The R800 ladies hour | **Not a band** — it is 4 × R200 |
| Gear on the R300 / R550 sessions | **Board rental still extra**, unlike the coached bands |
| Under-18 prices on theme days | **One price whatever the age** |

The seeded card:

| Band | Price | Mins | Max | Priced | Gear | Day | Cap | Other |
|---|---|---|---|---|---|---|---|---|
| General Public | R250 | 60 | 4 | per rider | — | any | — | 18+ |
| Under 18 | R150 | 60 | 4 | per rider | — | any | — | minors only |
| 15 Minute Session | R300 | 15 | 2 | the session | — | any | — | |
| 30 Minute Session | R550 | 30 | 2 | the session | — | any | — | |
| Beginner Package | R700 | 30 | 1 | the session | included | any | — | one-on-one |
| Group Coaching | R1 400 | 70 | 4 | the session | included | any | — | |
| Grom Sundays | R150 | 60 | 4 | per rider | — | Sun | 12 riders | minors only |
| Ladies Thursdays | R200 | 60 | 4 | per rider | — | Thu | — | declaration |
| Wake Skate Wednesdays | R200 | 60 | 4 | per rider | — | Wed | — | walk-ins |

**The walk-in desk is built** (CLAUDE.md item 41): staff take a booking for
somebody standing at the counter, through the same `placeBooking` the website
goes through, and the panel hands back each rider's signing link. Nothing in
the rate model is still open.

---

## What the park sells

### Hourly bands — already live

Per rider, 60 minutes, up to 4 riders, any open day. Unchanged.

| id | Label | Price | Notes |
|---|---|---|---|
| `public` | General Public | R250 / rider | 18 and over |
| `public_minor` | Under 18 | R150 / rider | under 18 only |
| `ht_adult_guest` | Home Towers guest (adult) | R200 / rider | needs approval, not on the cards |
| `ht_child_guest` | Home Towers guest (under 18) | R150 / rider | needs approval, not on the cards |
| `ht_member` | Home Towers Member | R100 / rider | **internal only** |
| `ht_member_female` | Female Home Towers Member | R0 | **internal only** |

### Session bands — new, priced flat

The price buys the session, not the seat. Two riders on a 30-minute session pay
R550 between them, not R1 100.

| Label | Price | Length | Max riders | Gear |
|---|---|---|---|---|
| 15 minute session | R300 | 15 min | 2 | **gap — included or R50 board extra?** |
| 30 minute session | R550 | 30 min | 2 | **gap — included or R50 board extra?** |
| Beginner package | R700 | 30 min | 1 | coaching and gear included |
| Group coaching | R1 400 | 1 h 10 min | 4 | coaching and gear included |

### Theme days — new, priced per rider

| Label | Price | Day | Who | Supply |
|---|---|---|---|---|
| Grom Sundays | R150 / child | Sunday | children | **12 rider places per Sunday** |
| Ladies Thursdays | R200 / person (R800 an hour?) | Thursday | ladies only | — |
| Wake Skate Wednesdays | R200 / rider | Wednesday | anyone, **walk-ins welcome** | weather permitting |

A theme rate is an **extra band on that day, not a takeover of it** — General
Public and Under 18 stay bookable on a Sunday beside Grom Sundays. Settled
2027-01-01. So `weekday` narrows the band, never the day.

### Not a rate at all

**Functions and events** — no band, no booking path, no price. The answer is
*DM us on Instagram* ([@theropes.co](https://instagram.com/theropes.co)). This
is copy on `/rates` and `/book`, and it is the line between what the site books
and what a human quotes.

---

## What this does to the booking model

Four assumptions held everywhere in the code. All four break.

**1. A slot is an hour.** It is not: sessions are 15, 30, 60 and 70 minutes. The
day becomes a **15-minute grid** and a session takes as many cells as it needs —
one, two, four, or five for the coaching session, which overruns the hour.
Settled 2027-01-01.

**2. A slot is shared.** It is not: one party to a session, nobody joins you.
Also settled 2027-01-01. Availability stops being *3 of 4 free* and becomes
*open* or *taken*.

**3. Price is per rider.** Four bands are now flat for the session.

**4. Capacity is four.** Caps are now 1, 2 and 4, per band.

And three rules exist that have no home in the schema at all: a **weekday**
restriction, a **day-wide supply cap** (the 12 grom places), and an
**eligibility** rule (ladies only).

### The columns `rate` needs

| Column | Default | For |
|---|---|---|
| `minutes` | 60 | session length |
| `max_riders` | 4 | the rider ceiling, per band |
| `price_mode` | `per_rider` | `per_rider` or `flat` |
| `includes_gear` | 0 | suppresses the R50 board add-on |
| `weekday` | NULL | NULL = any open day, else 0–6 (0 = Sunday) |
| `day_cap` | NULL | places this band may sell in a day — 12 for groms |
| `eligibility` | NULL | a published restriction, shown to the customer |
| `walk_in` | 0 | band accepts riders with no booking |

`rider` gains one column of its own: the eligibility declaration, nullable, with
never-asked kept distinct from declined. See below.

Every one of these is **data, not a branch** — the same way `minors_only`
replaced a hardcoded `rateId === 'ht_child_guest'` check (CLAUDE.md item 25). A
ninth band should be a row, not a code change.

### The structural consequence

Reservation moves from **one Durable Object per hour** to **one per day**.

A 70-minute coaching session spans five 15-minute cells. With one object per
cell that is five separate calls, and two parties booking overlapping spans can
interleave and each win some cells — an overlap nobody can see, which is the
exact failure the Slot object was built to prevent. One object per day makes the
whole reservation a single serialised operation, and it replaces the nine
availability calls a day currently costs with one.

Production holds **no bookings**, so there is no live reservation state to
migrate. This is the cheapest this change will ever be.

---

## Gaps — these need your answer

1. **Grom session length.** Every band needs a duration. 15, 30 or 60 minutes?

2. **The R800 ladies hour.** R200 × 4 riders is exactly R800, so it may just be
   the four-rider hour written out. Or is it a flat band, so three ladies can
   take the hour outright for R800?

3. **Gear on the R300 and R550 sessions.** Included like the coaching bands, or
   board rental still R50 on top?

4. **Under-18 prices on theme days.** Grom Sundays is explicitly for children.
   Do Ladies Thursdays and Wake Skate Wednesdays have an under-18 price, or is
   R200 the only price on those days?

### Taken as read unless you say otherwise

- **The session bands run every open day.** No day was named against the 15,
  30, beginner or coaching bands, so they are offered whenever the park is open.
- **"Weather permitting" is published copy**, and the day is shut with the
  close-a-day tool that already exists and already records a reason. Nothing new
  is built for it.

---

## Three things the answers added

These are new work, not new columns.

### A walk-in gets a booking row, made by staff

Settled 2027-01-01. Nothing in this codebase can take a rider who has no
booking: the waiver, the `signature` record, the check-in gate, the ticket and
the takings all hang off a booking row, and there has never been a way for staff
to create one — every booking so far was made by a customer on the public site.

So Wake Skate Wednesday needs **a walk-in screen in the admin day sheet**: name,
date of birth, rate, and it writes the same booking and `rider` rows the public
form writes. Then the rider signs — on a phone at `/sign`, or on the printed
form recorded through the paper route that already exists (CLAUDE.md items 33
and 34) — and checks in through the same gate as everybody else.

It reserves a session on the grid like any other booking, so a walk-in cannot be
put on a session somebody else has.

### Eligibility is declared at booking, which makes it personal information

Settled 2027-01-01, and it is the one answer with a legal tail.

A declaration sits on the rider, beside their date of birth, and records that
the rider is eligible for a restricted band. That is personal information under
POPIA, so it needs:

- a **purpose** — it gates a rate band, nothing else;
- a line on **`/legal#data`** saying the site holds it and why;
- a **retention period**, which should be the booking's own three years rather
  than a new one;
- and it must **not** be inferred, guessed or defaulted. Never asked is its own
  state, exactly as marketing consent keeps three states and not two
  (CLAUDE.md item 32).

It is recorded as an eligibility declaration against the band, not as a gender
field on a person. The difference matters: the park needs to know that somebody
said they qualified for Ladies Thursdays, not to hold a gender for every rider
who ever books. `ht_member_female` has carried the same question since the
beginning and never surfaced it, because it is internal and reaches no form.

### The grom cap counts riders

Twelve **rider places** across the Sunday, not twelve bookings: a booking of
three children uses three of them. So the cap is a `SUM(riders)` across the day
for that band, not a row count, and it is checked before the session is held —
like every other refusal, so a rejected booking never locks a session.

---

## What is already settled

- One party to a session. Nobody books into your session.
- Sessions start on a quarter hour; the day is a 15-minute grid.
- R300, R550, R700 and R1 400 are flat session prices.
- The hourly bands stay per rider, at R250 and R150.
- Rider ceilings: 2, 2, 1 and 4 on the four session bands.
- Coaching and the beginner package include gear, so no board rental on top.
- Functions and events are a DM, not a booking.
- A theme rate adds a band to its day; it does not take the day over.
- The twelve grom places are twelve riders.
- Walk-ins are booked by staff at the desk, into the same tables.
- Eligibility for a restricted band is declared at booking, and declared on
  `/legal#data`.
