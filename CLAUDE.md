# The Ropes — project context

Marketing site + booking system for **The Ropes Cable Wake Park**, situated at
Ballito Lakes, KwaZulu-Natal. Owner: Tyron van Greunen. Runs on Cloudflare
Workers with static assets, D1 and Durable Objects.

Live: https://theropes.co.za · Worker: `theropes` · Instagram: @theropes.co

---

## Brand — do not drift from this

Colours were sampled from the park's own printed signage and the Illustrator
logo file. They are exact; don't "improve" them.

| Token | Value | Use |
|---|---|---|
| `--ink` | `#0F0F0F` | page ground |
| `--ink-2` | `#181818` | alternating sections |
| `--blush` | `#E8C8C8` | **the brand colour** — text, rules, CTAs |
| `--blush-2` | `#C6B5B5` | logo artwork fill, secondary |
| `--mute` | `#938689` | body copy |

- **Monochrome only.** There is no accent colour. Don't add one.
- Display type: **Barlow Condensed** 800, often italic. Body: **Archivo**.
- The signature device is a **skewed parallelogram banner** (`skewX(-11deg)`,
  blush fill, black italic knockout). Headings and buttons both use it.
- The wordmark is real vector traced from the owner's Illustrator file, inlined
  as an SVG `<symbol id="wordmark">` in `index.html` and as
  `public/the-ropes-logo.svg`. Never substitute a font for it.
- The footer's design credit was **removed** 2026-12-28 at Tyron's request.
  Don't put it back.
- `public/the-ropes-film.mp4` is the brand film: white line art on black, so it
  is composited with `mix-blend-mode: screen`. Keep that.
- The nav wordmark is hidden until the page scrolls (`header.nav.stuck`) so it
  doesn't double up with the large hero wordmark.

## Business rules

- **A booking is a session, and the session is exclusive.** One party to a
  session — nobody else books into yours. Sessions start on a **15-minute
  grid** and run as long as their rate says (15, 30, 60, 70 minutes), so a
  booking is a start plus a length, not an hour. Reservation is enforced in the
  **`Day`** Durable Object, one per date, not in D1: two simultaneous checkouts
  on overlapping spans must not both succeed, and a session that crosses an
  hour boundary cannot be decided by an object that only owns one hour. See
  item 39.
- **Up to 4 riders**, narrowed per rate by `rate.max_riders` (1 on the beginner
  package, 2 on the short sessions). `SLOT_CAPACITY` stays the park's ceiling
  and is never widened by a band.
- Public rates: **General Public R250** (18 and over) and **Under 18 R150**.
  Board rental R50, non-rider day pass R50. Those two are the only bands on
  the public booking page, settled by Tyron 2026-12-28.
- **Home Towers member rates are internal only.** They live in `rate` with
  `public=0` and must not reach any customer-facing surface — not the rate
  cards, not a customer's own booking on `/account`, not the rider side of the
  Telegram bot. Customer-facing queries swap a non-public label for
  `'Member session'` **in SQL** (`CASE WHEN r.public = 1 THEN r.label ELSE …`),
  so the internal label never leaves the database and a new caller of that
  query cannot leak it by accident. Staff queries keep the real label on
  purpose. Confirmed internal by Tyron 2026-12-28.
- Home Towers *guest* bookings need 24 hours' notice and approval in the Home
  Towers group → booking lands in `awaiting_approval`, not `confirmed`.
- Closed Mondays (`CLOSED_WEEKDAY=1`). Slots run 08:00–16:00.
- Every participant signs the Liability Waiver & Indemnity Form before riding.
  Under-18s need a parent/guardian signature too (`minor` flag → second
  DocuSign signer).

## Architecture

```
public/          static site (index.html, gallery.html, legal.html, admin.html,
                 film, logo)
src/index.js     Worker entry: API router + asset fallthrough + cron sweep
src/day.js       Durable Object — one per date, owns the day's timeline
src/session.js   the one vocabulary for when a session runs
src/bookings …   booking lifecycle lives in index.js for now
src/payments/    provider adapters behind one interface
src/admin.js     admin auth (password secret + signed cookie) and admin API
src/retention.js applies the retention periods published on /legal#data
src/signing.js   in-house waiver signing: the evidence record
src/waiver.js    reads and hashes the clause text from public/waiver.html
src/email.js     Resend
schema.sql       D1 tables and seed rates
migrations/      002 accounts, 003 telegram, 004 riders, 005 check-in,
                 ... 012 signatures, 013 notice, 014 marketing, 015 paper,
                 016 paper photo, 017 gallery date, 018 pay on arrival,
                 019 payment kind, 020 sessions, 021 rate bands, 022 walk-ins
src/checkin.js   check-in: tokens, QR, and the one place that says yes or no
src/takings.js   what the till took on a day, and who took it
```

Booking states: `awaiting_payment → paid → confirmed | awaiting_approval`,
plus `expired` (hold lapsed, swept by cron) and `cancelled`.

A slot is **held for 10 minutes** while the customer pays, then released.

## Payments — nothing is live, so the park takes money at the desk

`PAYMENT_PROVIDER = "arrival"`. No provider account exists yet, and before
this every booking sat in `awaiting_payment` until the cron swept it to
`expired` — the site could not take a booking at all. `src/payments/arrival.js`
wears the same interface and takes no money online: the booking confirms in
place and the amount is collected at the park (item 36).

Tyron is still choosing between **Yoco** and **Stripe** for online payment.
Both adapters are written and expose the same four methods (`createCheckout`,
`verifyWebhook`, `parseEvent`, `name`). Switching is one line:

```toml
PAYMENT_PROVIDER = "arrival"   # or "yoco" / "stripe"
```

Nothing outside `src/payments/` may know which is live. Keep it that way. The
one thing a caller may read is `collectsOnline` — *when* the money moves, not
who takes it.

## What still needs doing

1. **Wire the front-end booking widget to the API.** `index.html` still runs the
   client-side prototype with seeded fake availability. Point it at
   `/api/availability`, `/api/bookings`, then redirect to `redirectUrl`.
2. **Create the D1 database** and paste the id into `wrangler.toml`.
3. **Set the secrets** (see README) — none are committed.
4. ~~**DocuSign template.**~~ **DocuSign was dropped entirely on 2026-12-29
   — see item 30.** The waiver is signed on the site now. There is no
   template, no envelope, no integration key and no webhook. Nothing in this
   repo talks to an e-signature provider, and `docs/going-live.md` §3 explains
   why rather than how to set one up.

   `docs/the-ropes-waiver.pdf` survives as the **paper fallback** only, still
   printed from `public/waiver.html` (item 27). A form signed on paper does
   not reach the `signature` table by itself — staff record it from the day
   sheet, which is item 33.

5. ~~**Gallery**~~ — built; see items 19 (photos) and 20 (Instagram).
   **The API this item used to name is dead.** Meta shut the Instagram Basic
   Display API down on 4 December 2024 and left no consumer-app Instagram API
   at all. Don't write anything against it.
6. ~~**Admin view**~~ — built. `/admin`, served from `public/admin.html`,
   gated by the `ADMIN_PASSWORD` secret; handlers in `src/admin.js`. Approves
   and declines Home Towers guests, closes and re-opens days, and lists a day's
   riders with totals. Declining releases the seat back to the `Slot` object.
   Cancelling an ordinary booking is now built — `POST /api/admin/bookings/
   :id/cancel`, which releases the seat.

   The **Bookings** tab (added 2026-12-27) is every booking across every
   date, which the day sheet cannot give because it is keyed on one date
   and shows only bookings that survived to be ridden. `GET /api/admin/
   bookings` takes `q` (reference, name, email or phone), `status`, `from`,
   `to`, `limit` and `offset`, and returns a per-status tally for the same
   search so the filter chips can carry counts. `%` and `_` in `q` are
   escaped with an explicit `ESCAPE` clause — unescaped, a search for `%`
   silently returns the whole table.

   It deliberately includes `cancelled` and `expired`, which are most of the
   reason to look: someone ringing about a booking that vanished is holding
   a reference the day sheet will never show. Those rows are dimmed and have
   no action on them.

   This tab is also **the only screen that reaches the cancel endpoint**.
   That endpoint existed and was tested but was unreachable — the day tab
   even told Tyron to "cancel them yourself" with no button to do it. The
   confirm says plainly that no money moves, because refunds are not
   automated anywhere in this codebase.

   Still missing: editing a booking.

   **Staff login** is linked as the last item in the footer's bottom row on
   all nine public pages, not in the nav, which is customer-facing. The
   footer is markup repeated per page — `brand.css` styles it but does not
   hold it — so a footer change is nine edits, not one.
7. ~~**Shared CSS**~~ — done. `public/brand.css` holds the tokens, reset,
   type, banner device, buttons, nav, footer and the components used on more
   than one page (`.rules`, `.closer`, the `.wcard` clause cards, `.band`).
   Every page links it; each keeps only its own rules in a `<style>` block.
   `.stats` was dead CSS and was dropped rather than copied nine times.
8. **The waiver has one web home: `/waiver`.** Settled 2026-12-27. The inline
   copy came out of `index.html` and the reproduction came off `legal.html`;
   both now link to `public/waiver.html`. `legal.html` §15 is a short block
   pointing there, and its intro and §9 say so too. That leaves two copies,
   not three: the page, and the source PDF at `~/Downloads/The Ropes/`.

   Clause 4 now carries the **under-the-influence declaration** (4.1 fitness
   unchanged, 4.2 not impaired, 4.3 will not ride after drinking and no refund
   if stopped), written 2026-12-27 because `legal.html#conduct` published an
   alcohol rule that the signed form did not cover.

   **Both copies now carry it.** The PDF is no longer maintained by hand:
   `docs/the-ropes-waiver.pdf` is printed from this very page (item 27), so
   clause 4 reached it the moment the page had it. No clause is renumbered, so
   5, 6 and the guardian block still match an already-signed form, and no new
   DocuSign tab is needed. `docs/waiver-amendment-2026-12-27.md` is kept only
   until Tyron confirms the generated PDF is the form he will use; it records
   the wording that had to be folded in.
9. **Policy gaps — none left open.** Every clause on `legal.html` is either
   something the site already published or a rule Tyron set directly.

   Alcohol and conduct **is** written (`legal.html#conduct`), settled
   2026-12-27: no alcohol before riding and once you have drunk you are done
   for the day, a drink on the deck is fine for spectators and finished
   riders, staff may refuse or stop anyone, and a refused or ended session is
   not refunded — matching the no-show rule.

   The source documents are `~/Downloads/The Ropes/` (not in the repo, and
   image-only PDFs with no text layer). The signed waiver has **no alcohol,
   drugs or intoxication clause at all** — the conduct rules rest on clause
   2.2 (follow staff rules and directions) and clause 3.4 (rules posted on the
   website form part of these terms). 3.4 is what makes `legal.html` binding
   rather than decorative, so wording there carries real weight.

   **Worth doing:** the waiver has a fitness declaration (clause 4) but no
   "not under the influence" declaration. Now that a published alcohol rule
   exists, the form is the natural place for it — which means the PDF plus
   both HTML copies (see item 8).

   Riding age **is** written (`legal.html#whocanride`), to Tyron's rules on
   2026-12-27: **12 or older**, must be able to swim, and a parent or guardian
   must be **at the park for the session** for any under-18, not merely sign
   beforehand.

   The R150 `ht_child_guest` band is **under 18**, settled 2026-12-27 after
   his first answer (under-13) would have made it a rate for twelve-year-olds
   alone. So one age line now runs through everything: 12 to ride at all, and
   under 18 means the child rate, a parent at the park, their counter-signature
   and the waiver kept to 21. Published on `/legal#rates`, `/legal#minors`, the
   home page rate table and the booking widget's own rate cards — four places,
   because the copy is not shared.

   Retention **is** written (`legal.html#data`), to Tyron's rules: booking
   records and signed waivers for three years, and a waiver signed for an
   under-18 until that rider turns 21, since their claim window only opens at
   18. Providers are described by role, not named, so switching payment
   provider does not strand the page.

   Cancellation **is** now written (`legal.html#cancellations`), to Tyron's
   rules: 24 hours' notice to move or refund, inside that a move only, no-show
   forfeits, late riders get what is left of the hour. Confirmed by him on
   2026-12-26, including the line that an unapproved Home Towers guest booking
   is refunded in full — which matters, because the decline path in the admin
   view takes the money first and then cancels. If that decline flow is ever
   changed, this clause is a promise that has to change with it.

10. **Retention is built but not armed.** `src/retention.js` applies the
    periods in `legal.html#data`. A second cron (`15 1 * * *`, 03:15 SAST)
    calls it; `event.cron` in `scheduled()` keeps it apart from the
    five-minute hold sweep. `GET /api/admin/retention` returns the same
    report, and the admin view's **Retention** tab shows it.

    It runs **dry** — `RETENTION_DRY_RUN = "true"` in `wrangler.toml`. Dry
    runs delete nothing and record `retention_dry_run` in `event_log`.
    Setting it to `"false"` arms a job that irreversibly deletes customer
    data from production D1. Read the tab first.

    The under-18 rule is the delicate part: a purge keyed on `slot_date`
    alone would destroy exactly the records the policy protects. A row
    flagged `minor` goes only once `dob` + 21 years has passed, and a minor
    with no usable `dob` is never deleted — tested at both one-day edges.

    Out of reach from here: the signed PDFs live with the e-signature
    provider, so deleting a booking row does not remove the envelope. That
    needs a retention rule in their console. The report says so when any
    due row still has an `envelope_id`.

11. **Riding age is enforced, and `minor` is now derived.** `ageOn(dob,
    slotDate)` in `src/index.js` reckons age **on the day they ride**, not the
    day they book, so a rider who turns 12 before the slot qualifies for it.
    `MIN_RIDER_AGE = 12` and `ADULT_AGE = 18` live beside it and are published
    at `/legal#whocanride` — change them together.

    `createBooking` requires `dob`, rejects an unusable or future one, rejects
    under-12 with `under minimum age`, and **computes `minor` itself**. A
    client-sent `minor` is ignored: a crafted request pairing a child's date of
    birth with `minor:false` is stored as a minor, which is tested. All of it
    runs **before** the Slot hold, so a rejected booking never locks a seat.

    `public/index.html` mirrors the check in `ageOnSlot()` purely to save the
    customer a round trip; the API is the one that counts. `#dob` now carries
    `required`.

    `ht_child_guest` is refused for an 18-or-over date of birth, so the R150
    rate cannot simply be picked by an adult. It is charged per rider, so it
    now needs **every** rider on the booking to be under 18, and the error
    names whichever one is not (item 15).

    This matters beyond the gate: `minor` decides whether a parent counter-
    signs the waiver and whether `src/retention.js` holds the record to 21. It
    used to come from a field nobody had to fill in.

12. **The site is multi-page, not one scrolling page.** Split 2026-12-27 at
    Tyron's request. Each nav item is its own route, resolved by the assets
    binding (`/park` → `park.html`), so **no Worker change was needed**:
    `/park`, `/rates`, `/book`, `/home-towers`, `/visiting`, `/waiver`,
    plus the existing `/gallery` and `/legal`. `index.html` is now a thin
    landing page — hero, brand film, ticker and the CTA band — and went
    from 1176 lines to about 130.

    The booking widget and **all** of its JS live in `public/book.html`.
    Nothing else loads it.

    `public/nav.js` is shared. The old burger was not a menu — it ran
    `scrollIntoView('#book')`, which only worked while the site was one
    page — so it is now a real drawer. The landing page alone carries
    `.nav--hero`, which keeps the bar transparent and the nav wordmark
    hidden until scroll so it does not double up with the hero wordmark;
    content pages show the bar and wordmark from the start.

    **The wordmark is an `<img>` of `public/the-ropes-logo.svg` on every
    page.** A shared `<symbol>` sprite referenced by `<use href="...svg#id">`
    was tried first and renders nothing in Chrome, which does not support
    external `use` references. Inlining the symbol nine times was the only
    other way to keep CSS colour control, and the wordmark is only ever
    drawn in blush, so the image wins. Still never a font.

13. **Customer accounts — built, but mute until mail is wired.** `/account`,
    served from `public/account.html`, handlers in `src/account.js`. Sign in
    is a link emailed to the customer: **no password exists anywhere**, so
    there is no reset flow and no hash to leak. Settled 2026-12-27; Tyron
    picked the link over a password because the park sells a few sessions a
    year to any one person and a forgotten password becomes a direct message.

    **Bookings are not re-keyed onto an account.** `booking.email` was
    already indexed, so signing in surfaces every booking ever made with
    that address, including ones taken long before accounts existed —
    verified end to end. A `customer` row holds the person, not the
    bookings, and is created on first successful sign-in, carrying the name
    and mobile number across from their most recent booking.

    Tokens and sessions are stored as **SHA-256 hashes only**; the raw value
    exists in the email and the cookie and nowhere else. A sign-in link is
    single use (burned with a conditional `UPDATE ... WHERE used_at IS NULL`,
    so a mail client prefetching the link cannot mint a second session) and
    lasts 15 minutes. Sessions live in D1, not in a signed cookie, so signing
    out and deleting an account actually revoke — tested. The five-minute
    cron sweeps lapsed tokens and sessions alongside lapsed holds.

    **The emails carry the wordmark** (added 2026-12-28) as
    `public/the-ropes-logo-email.png`, not the site's SVG: Gmail, Outlook
    and most mail clients drop linked SVG entirely, so the SVG simply would
    not appear. It is drawn on its own `#0F0F0F` ground rather than
    transparent, because blush on a client's forced white background is
    close to invisible. `loginLinkHtml` and `confirmationHtml` take the
    origin as an argument, since an image in an email has no page to be
    relative to — they do not read `env`.

    `src/email.js` `send()` now **returns a boolean** instead of silently
    doing nothing. A confirmation that vanishes is a nuisance; a sign-in link
    that vanishes is a locked door with no error on it, so `/api/account/
    login-link` answers **503** and deletes the token it just wrote. That is
    the live behaviour today: `RESEND_API_KEY` is unset, so the page is
    reachable and honest rather than broken and silent.

    Deleting an account removes the person and their sessions but **not**
    their bookings, which stay for the periods at `/legal#data` — a signed
    indemnity is evidence. Said on the page and on `/legal#data`, which also
    now records what an account holds and that no password is stored.

    `customer_session.customer_id` has a foreign key onto `customer(id)`, so
    rows must be deleted sessions-first; `deleteAccount` does.

    Two things worth knowing. A customer's own booking shows `'Member
    session'` in place of a non-public rate label (see Business rules), but
    still shows the **amount** they paid — their own receipt, not a price
    list; confirmed by Tyron 2026-12-28. And the nav collapse breakpoint moved
    **980px → 1100px** in both `brand.css` and `nav.js`: a ninth item made
    the bar wrap between those widths. Change the two together.

14. **Telegram bot — live.** `src/telegram.js`, webhook at
    `/api/webhooks/telegram`. Staff run the day from a chat; riders see their
    own bookings and ask staff to cancel one. Asked for 2026-12-27 and armed
    the same day: `@TheRopesWakeParkBot`, `TELEGRAM_BOT_TOKEN` set, webhook
    registered from the admin view, Tyron's own chat bound as staff, and
    `/today` answered from production. Its avatar is
    `public/the-ropes-logo-512.png` — the wordmark rendered square on ink,
    sized to survive Telegram's circular crop, since Telegram will not take
    the SVG.

    **Nobody types a password into a chat.** Both roles bind the same way: a
    one-time deep link, made on a page they are already signed in to — the
    admin view's **Telegram** tab for staff, the Telegram block on `/account`
    for a rider. The token says which role it grants, is stored as a SHA-256
    hash, is burned on use and lasts 15 minutes. A chat nobody bound can do
    nothing but read the help.

    The webhook's `secret_token` is **derived from the bot token**
    (`sha256('tr-telegram:' + token)`), so there is no second secret to set.
    Telegram stamps every delivery with it; anything without it gets 403.
    `/api/admin/telegram/setup` calls `setWebhook`, so the token is never
    retyped after `wrangler secret put`.

    **`src/bookingops.js` is new and exists for one reason.** Approve,
    decline and cancel are now reachable from two front ends, and the rule
    that must never be written twice is that *the seat goes back to the Slot
    object before the row is updated*. Both the admin API and the bot import
    it. Don't reimplement either in a third place.

    **Riders cannot cancel their own booking.** `/cancel` from a rider logs
    `cancel_requested` and messages staff; it changes nothing. Inside 24
    hours the published policy allows a move but not a refund, outside it a
    refund is owed, and that is not a decision a chat command makes on
    Tyron's behalf. Refunds are not automated anywhere in this codebase.

    Staff are messaged automatically when a Home Towers guest booking lands
    in `awaiting_approval`, wrapped in try/catch — a bot that is down must
    never stop a paid booking settling.

    Tested with a stubbed token: webhook auth (403 both ways), invite burn
    and replay refusal, role separation (a rider's `/approve` does nothing),
    and every staff command's effect on D1. Only the replies failed, which is
    all a fake token can do.

15. **One row per rider.** `rider` (migration `004_riders.sql`) holds each
    person riding: `position`, `name`, `dob`, `minor`, `emergency`, and their
    own `envelope_id` and `indemnity_status`. Added 2026-12-27.

    `POST /api/bookings` takes `riders` as a **list**, one entry per rider,
    not a count; a number is refused outright. Each entry is named, aged on
    the day they ride, checked against `MIN_RIDER_AGE`, and `minor` is
    computed per rider. The error says which rider and what their name is.
    All of it still runs **before** the Slot hold, so a rejected booking never
    locks a seat — tested with four rejections against a slot that stayed
    untouched.

    This closes the hole item 11 left open: four riders could be booked at the
    child rate against one child's date of birth, and one waiver covered a
    group. `booking.dob` keeps the lead rider's date for continuity and
    `booking.minor` now means **any** rider is a minor, which is what decides
    whether a parent must be at the park.

    **One envelope per rider.** `sendIndemnity(env, booking, rider)` carries
    that rider's name, date of birth and emergency contact, and adds the
    ParentGuardian signer from the rider's own `minor` flag. Each is tried
    separately, so one failure does not cost the others theirs. The Connect
    webhook writes to the rider then rolls up: a booking counts as `signed`
    only once every rider has.

    **The waiver is now enforced at check-in** (item 16), not at
    `confirmed`. `/api/admin/day` returns `riderList` per booking plus an
    `unsigned` total, and the admin day sheet names every rider with their
    waiver state.

    Retention follows the riders, not the booking row. One held minor holds
    the whole booking, the hold names which rider and until when, and a minor
    with no usable `dob` is never deleted. Verified against the case that used
    to go wrong: an old booking whose lead is an adult but whose second rider
    is a minor was previously **due for deletion**, and is now held to that
    rider's 21st. `rider` has a foreign key onto `booking`, so the purge
    deletes rider rows first — tested with the purge armed locally, then
    disarmed again.

    Old bookings taken before any of this were backfilled as rider 1 from the
    details they carried. Riders 2..n on those were never recorded and are not
    invented; the day sheet says so rather than showing a short list.

16. **Check-in gate — nobody rides unsigned.** Built 2026-12-27.
    `src/checkin.js` owns the decision; `migration 005_checkin.sql` adds
    `checkin_token`, `checked_in_at` and `checked_in_by` to `rider`.

    Each rider gets an unguessable token at booking. Their ticket page,
    `/ticket?t=…`, shows name, slot, waiver state and a **QR of a Telegram
    deep link** holding that token. Staff scan it with an ordinary phone
    camera, which opens the bot, which checks the rider in. **A bot cannot
    open a camera**, so the scanning is the camera's job and the deciding is
    the bot's — there is no scanner app to install.

    `judge()` is the only place that decides, so the bot and any future
    screen refuse for the same reason in the same words. It refuses an
    unsigned, declined or unsent indemnity, a cancelled booking, an
    unapproved Home Towers guest, an unpaid booking, the wrong day, and a
    second check-in. `checkIn()` writes conditionally on `checked_in_at IS
    NULL`, so two staff scanning at once cannot both record it.

    **The token reads a ticket; it does not check anyone in.** `/start chk_…`
    from a chat that is not staff is refused outright, so a forwarded ticket
    link is useless to whoever holds it. Tested: a rider chat scanning a
    valid signed ticket changes nothing. `/checkin <ref>` lists a booking's
    riders and who has signed; `/checkin <ref> <n>` checks one in by hand,
    for a flat phone.

    The QR is generated with `qrcode-generator` (the one dependency this
    project has, and the reason for it — a hand-rolled encoder that does not
    scan is worse than none). `qrSvg()` draws it as a single SVG path in
    blush on ink. **The output was decoded back** with `jsQR` to prove the
    x=column/y=row mapping is right and the codes actually scan.

    Why the gate is here and not at `confirmed`: by then the money is taken,
    and refunds are not automated anywhere in this codebase. Refusing at the
    water costs nothing and is reversible — sign, scan again.

    Ticket links go out in the confirmation email, one per rider, and are
    listed on `/account` against each booking. **Today both are unreachable**
    in practice: `RESEND_API_KEY` is unset, so no confirmation is sent, and
    signing in to `/account` needs that same mail. The gate works; getting a
    customer to their ticket needs mail.

17. **Named admin users — built.** Settled 2026-12-28. Until now there was
    one `ADMIN_PASSWORD` and no user table, so the event log could say a
    booking was approved but never by whom. `migration 006_admins.sql` adds
    `admin`, `admin_invite` and `admin_session`; the **Staff** tab in the
    admin view manages them.

    **Nobody types a password on anyone else's behalf.** A new admin is
    created with a one-time invite link and sets their own, the same pattern
    as the customer magic link and the Telegram deep link. The token is
    SHA-256 hashed, burned with a conditional `UPDATE ... WHERE used_at IS
    NULL`, lasts 48 hours, and issuing a fresh link deletes any unclaimed
    one. Minimum 12 characters, enforced server-side.

    **`ADMIN_PASSWORD` stays** as the break-glass owner login and is the only
    way to mint the first invite, so there is no state in which the park is
    locked out. It signs in as a real `admin` row (id `owner`) so the log
    always names an actor; that row cannot be disabled or removed.

    Sessions moved **out of the signed cookie and into D1**. The old cookie
    was an HMAC of its own expiry signed with the password, which could not
    carry an identity and could not be revoked. Now disabling someone drops
    their rows and takes effect on their very next request — tested mid-
    session.

    `log()` folds the actor into the existing `detail` JSON as `by`, so no
    migration on `event_log` and old rows stay readable: they simply have no
    `by`, which is honestly what they mean. Removing a person deletes their
    sessions and invites but **not** their trail.

    **PBKDF2 is capped by the hosting plan, not by taste.** This Worker is on
    the Cloudflare **free** plan — 10ms CPU per request — and key derivation
    is pure CPU, so too high a count means nobody can log in at all. Measured
    locally: 10k ≈ 3ms, 50k ≈ 9ms, 600k (the OWASP figure) ≈ 90ms. It runs at
    **20,000**. `iterations` is stored per row, so the paid plan would allow a
    higher count for new passwords without invalidating existing ones. The
    12-character floor is what carries the weight here.

    Known limit: login timing still differs between a missing username and a
    wrong password, because hashing a dummy would cost a second derivation out
    of that same 10ms. The error message is identical either way.

18. **The landing hero is top-anchored** (2026-12-28). It was
    `align-items:flex-end` on a `100svh` section, which put the wordmark at
    the foot of the screen; it now sits under the bar like a masthead,
    `padding-top: var(--nav-h) + clamp(26px,5vh,58px)`.

    That exposed a latent clash. `brand.css` forced `.nav-logo{opacity:1
    !important}` below 1100px — right for content pages, where the collapsed
    bar has nothing else in it — but on the landing page it made the nav
    wordmark show beside the hero wordmark, the exact doubling-up
    `.nav--hero` exists to prevent. It was invisible before only because the
    hero wordmark sat a screen away. `header.nav--hero:not(.stuck)` now keeps
    the fade-in at those widths.

19. **Gallery photos — admin-managed, in R2.** Built 2026-12-28.
    `src/gallery.js`, `migration 007_gallery.sql`, bucket
    **`theropes-gallery`** bound as `MEDIA`. This is the project's first
    piece of storage outside D1, and the reason is simply that binary files
    have no business in a SQL database.

    The bytes live in R2; the **running order, caption and alt text live in
    D1**, so reordering is an `UPDATE` rather than a copy of the bucket.
    Order is held as an integer and a nudge swaps two rows, so moving one
    photo does not renumber the list.

    The Worker serves images itself at **`/media/<key>`** rather than
    exposing the bucket: one domain, one cache policy, no second origin to
    configure. Keys are random UUIDs and an object is never rewritten under
    the same key, so they go out `immutable` for a year, with `ETag` and a
    304 on `If-None-Match`. The route sits **above** the asset fallthrough
    and refuses any key containing a slash.

    **Uploads stream straight to R2.** `request.body` goes to `put()`
    without being read into memory or parsed as multipart; metadata rides in
    the query string. Multipart parsing of a 3MB form would spend the whole
    10ms CPU budget. The browser shrinks to 2000px and re-encodes to JPEG
    before sending — the Worker cannot resize anything, and a canvas is the
    only resizer available without adding a dependency. Files already under
    900KB are sent untouched. The JPEG canvas is pre-filled with `--ink`,
    because JPEG has no alpha and a transparent PNG would otherwise come out
    black.

    Delete removes the row **first** and the object second: a row pointing
    at nothing renders a broken tile, an orphan object merely costs storage.
    `uploadPhoto` trusts R2's own `size` over the declared `Content-Length`,
    which a client can lie about and which is the number that bills.

    **`gallery.html` keeps its line art.** The grid is replaced client-side
    only when `/api/gallery` returns photos; on an empty gallery or a failed
    fetch the line art stays. It is the fallback, not a placeholder to be
    deleted — an empty gallery should still look like the park's. Verified
    both ways.

    Not done: no thumbnails, so the grid loads full-size images. Cloudflare
    Images would fix it and costs money; the 2000px cap is the cheap version
    of the same idea.

20. **Instagram feed — built, needs a Meta app.** Added 2026-12-28.
    `src/instagram.js`, `migration 008_settings.sql`, the admin view's
    **Instagram** tab, and the grid under *See it all on Instagram* on
    `/gallery`.

    **It is not the API this project first planned for.** Basic Display was
    shut down by Meta on 4 December 2024. This uses the *Instagram API with
    Instagram Login*, whose hard requirement is that **@theropes.co is a
    professional account** — Business or Creator. A personal account cannot
    be read by any Instagram API. Endpoint version and field list are
    constants at the top of the module.

    **The token lives in D1, not in a secret, and that is the whole reason
    `setting` exists.** It expires after 60 days and must be exchanged for a
    fresh one; a Worker secret is write-only and cannot be read back or
    updated from code, so a rotating credential cannot live there.
    `IG_APP_ID` and `IG_APP_SECRET` do not rotate and stay secrets.

    **KV was not added**, though item 5 once called for it. The cache is one
    small JSON blob and the token had to be in D1 regardless, so a third
    store would have bought nothing. One table holds both.

    The OAuth callback `/api/admin/instagram/callback` sits **above** the
    admin session gate: the browser coming back from Instagram carries no
    admin cookie of its own. What guards it is a `state` nonce minted at
    connect time and checked on return — tested, a forged state is refused.

    Refresh happens in two places: the **feed hourly and lazily**, behind the
    response via `ctx.waitUntil` so no visitor waits on Instagram, and the
    **token on the daily 03:15 cron**, only once it is over a day old (Meta
    refuses younger) and within 10 days of expiry. Both calls in `scheduled()`
    are wrapped — a social feed must never be able to break the retention job.

    **A failure never empties the page.** A stale cache is served when
    Instagram errors, the feed block stays hidden when there is nothing to
    show, and the "See it all on Instagram" CTA above it is unchanged. Tested
    with a deliberately invalid token: Instagram answered `Invalid OAuth
    access token`, the error was recorded for the admin tab, and the cached
    posts still served.

    Setup is `docs/going-live.md` §4. The Instagram tab prints the exact
    redirect URI, which must match the Meta app character for character.

21. **The confirmation email no longer promises what did not happen.**
    Fixed 2026-12-28. It used to say every rider's indemnity was "on their
    way in separate emails" unconditionally — but DocuSign has no secrets
    set, so nothing was ever sent. A customer was told to watch for mail that
    never came, and was then refused at the water by the check-in gate: the
    worst of both.

    `finalise()` now counts the envelopes that genuinely went out and passes
    `indemnitySent` to `confirmationHtml`. `waiverLine()` says one of three
    things — all sent, some sent (naming how many are outstanding), or none,
    which promises no email at all and links to `/waiver` instead. All three
    rendered and checked. "Nobody rides without one" stays in every version,
    because the gate is real whatever the paperwork did.

    `send()`'s boolean is no longer discarded either: the result is logged as
    `confirmation_sent` or `confirmation_failed` with the recipient and the
    envelope count. Resend's dashboard used to be the only witness that a
    confirmation had vanished.

22. **The Telegram tab tells the truth now** (2026-12-28). "Step one —
    register the webhook" was static markup with a button under it, shown
    identically whether or not it had ever been run, so it read as a job
    permanently outstanding. It only ever needed doing once.

    `webhookStatus()` asks Telegram `getWebhookInfo` and the tab reports what
    came back: already pointing here (button becomes *Register it again*),
    pointing somewhere else, or not set. The valuable part is
    `last_error_message` — a webhook can be registered and still be failing
    every delivery, and nothing else in this project would ever have said so.
    `pending_update_count` shows a backlog for the same reason.

23. **A staff Telegram chat is now a named person.** `migration
    009_telegram_admin.sql` adds `admin_id` to `telegram_invite` and
    `telegram_link`. Before this the log could say a booking was approved
    `{"via":"telegram"}` and never by whom — exactly the gap item 17 closed
    for the web, still open on the bot.

    **No phone number or email was added, deliberately.** The staff deep link
    is minted from the admin view by someone already signed in as a named
    admin, so the identity is known at the moment the token is created:
    `createInvite(env, 'admin', null, actor.id)` records it, and `redeem`
    carries it onto the link. A second, unverified copy of the person's
    contact details would prove nothing the invite does not already prove.

    Staff actions log `{via:'telegram', by:'justin'}` — the same `by` key the
    web side uses, so one event log reads the same whichever front end acted.
    `by` names the **admin**, not the Telegram handle.

    **Disabling someone now reaches the bot.** The webhook joins `admin` on
    every update and refuses a chat whose admin row is disabled, so revoking
    a person is not a web-only gesture. Tested: a disabled chat's `/approve`
    left the booking in `awaiting_approval`; the same command from the named
    chat confirmed it and logged `by: justin`.

    Chats bound before this migration still work and fall back to the
    Telegram handle — tested. The tab marks them and says to reconnect.

    `ALTER TABLE ADD COLUMN` has no `IF NOT EXISTS` in SQLite, so re-running
    009 fails with `duplicate column name: admin_id`. That error means it is
    already applied.

24. **A staff account can be edited, and a password can be changed.**
    2026-12-28. `migration 010_admin_contact.sql` adds `email` and `phone`.
    Three gaps were open at once: no way to edit anyone, no way to change
    your own password, and `inviteAdmin` refused a claimed account with
    *"reset it instead"* — **pointing at a reset that did not exist**. A
    forgotten password was unrecoverable.

    Re-inviting someone who already has a password **is** the reset:
    `claimInvite` already overwrote it, so only the 409 had to go, behind an
    explicit `reset: true` so a mistyped username cannot quietly reset a
    colleague. The old password keeps working until the link is claimed, so
    issuing one cannot lock anybody out — tested at both ends.

    `PATCH /api/admin/admins/:id` edits display name, email and phone.
    **Username is deliberately not editable**: it is the login, and it is the
    string already written into every `by` in `event_log`, so changing it
    would quietly rewrite who did what.

    `POST /api/admin/password` changes your own, and only your own, with the
    current one required — a hijacked session must not be able to lock the
    real person out, and resetting someone else is what the link is for. It
    deletes every session of theirs, which is the point of changing it. The
    owner gets a clear refusal: `ADMIN_PASSWORD` is a Worker secret and only
    `wrangler secret put` changes it.

    `email` earns its place because Resend is wired and an invite could be
    emailed rather than copied by hand. **`phone` does nothing functional**
    — it is a roster note. Neither authenticates anyone.

25. **Two prices on the booking page; Home Towers behind a link.** Settled
    2026-12-28. `migration 011_rate_listing.sql`.

    `public` was doing two jobs: *this label may be shown to a customer* and
    *this appears on the public rate cards*. Hiding the Home Towers guest
    bands by setting `public=0` would have been wrong — item 13's swap would
    then have shown a guest "Member session" on their own booking, which is
    not what they are. So `listed` was added and the two meanings split:

    | | `public` | `listed` |
    |---|---|---|
    | General Public R250, Under 18 R150 | 1 | 1 |
    | Home Towers guest bands | 1 | 0 |
    | member bands | 0 | 0 |

    `minors_only` replaces a hardcoded `rateId === 'ht_child_guest'` check in
    `createBooking`, so the new under-18 band needed no second branch. Tested:
    an adult on R150 is refused and named, a mixed party is refused and names
    the adult, and a genuine under-18 books at R150 with `minor=1` on both
    the booking and the rider row.

    **Nothing about Home Towers was unwound.** The bands, `needs_approval`,
    `awaiting_approval`, the Approvals tab, `/approve` and `/pending`, and
    the clause on `/legal` all stand. A member reaches their rates at
    **`/book?group=home-towers`**, which `getRates` honours.

    That link is **not a security control and must not be treated as one**:
    a guest booking lands in `awaiting_approval` and a human approves it in
    the group, so guessing the URL buys a declined booking and a refund.
    Internal member bands are never returned by `getRates` on any path.

    Rate copy is **not shared** — the price appears on `index.html`,
    `rates.html`, `legal.html` §rates and §minors, and `book.html`'s own
    `SHORT`/`BLURB` maps. All were updated together; `/legal` still names
    R200/R150 because the guest policy still applies.

26. **Search, social and analytics.** 2026-12-28. `public/sitemap.xml`
    (nine public pages), `public/robots.txt` (crawlers kept out of `/admin`,
    `/admin-invite`, `/ticket`, `/account` and `/api/`), and a canonical URL
    plus Open Graph and Twitter tags on every public page — the canonical
    matters because each page answers on both `/rates` and `/rates.html`.
    The social image is the 512px square logo; a 1200×630 card would be
    better and needs an image making.

    **Cloudflare Web Analytics is already live and is not in the code.** The
    zone is on Cloudflare with the site on *Automatic setup*, so the edge
    injects the beacon into every HTML response itself. Adding the snippet
    to `nav.js` too would count every visit twice.

    A trap worth knowing: the edge **only injects for a request that looks
    like a browser**. `curl | grep cloudflareinsights` with no `Accept` or
    `User-Agent` header returns nothing and reads as "not installed" — it
    is a false negative. Send browser headers, or read the dashboard.

    **Google Analytics is live**: property `theropes.co.za` (`p571873827`,
    under the *Kiff Analytics* account), stream *The Ropes website*,
    measurement ID **`G-Z5C9FS64XF`** in `GA4_ID` at the top of
    `public/nav.js`. Verified on the wire, not in the source: a real
    `page_view` reached `/g/collect` with a 204, and Realtime showed the
    visit. `nav.js` is the right home
    because the nine public pages and `/account` link it while `/admin`,
    `/admin-invite` and `/ticket` do not — the file you include is the
    consent. When armed it refuses to run on a URL carrying `token` or `t`,
    on `/admin` or `/ticket`, and when the browser sends Do Not Track; ad
    personalisation and Google signals are off.

    **The ads flags do not work and the page no longer claims they do.**
    `allow_ad_personalization_signals: false` was tried both as a `config`
    option and as `gtag('set', …)` before config; the hit still goes out
    with **`npa=0`** either way, checked on the real request. The lines are
    kept for intent but they are not what makes the claim true. What makes
    it true is the property: **Google signals is off** (Admin → Data
    collection, verified by eye) and **no Google Ads account is linked**.
    `/legal#data` says exactly that and no more. Switch either on and that
    clause has to change with it.

    **Search Console is verified and the sitemap is submitted.** Domain
    property, verified by a TXT record on the zone root; the record must
    not be deleted. The manual TXT route was taken over Google's offer to
    authorise itself against the Cloudflare account, which would have given
    Google standing API access to the DNS for no extra proof.

    The sitemap read **"Couldn't fetch"** straight after submission and
    that was a false alarm — 200, `application/xml`, valid, nine URLs,
    fine under a Googlebot user agent, and "Last read" still empty. A live
    inspection answered **"URL is available to Google"**. Details and the
    exact TXT value are in `docs/going-live.md` §5.

27. **The waiver PDF is printed from the waiver page.** 2026-12-29. There is
    no second copy of the clause wording to drift: `public/waiver.html` is the
    one home (item 8), and `docs/the-ropes-waiver.pdf` is that page rendered
    through a `@media print` block to black-on-white A4.

    The page's own styling fights print in ways worth knowing. A clause header
    is blush on near-black with a `+`/`−` affordance, which prints as a solid
    dark bar with an expand marker on a form nobody can expand, so print turns
    it into a plain rule and drops the marker. The condensed italic face
    overhangs its box, so flush at the margin it **clips the first glyph** —
    "1." printed as "f." until 3pt of left padding went on. And a closed
    `<details>` must still print, so the CSS forces `.wbody` visible *and* a
    `beforeprint` handler opens every card; either alone would do, and Chrome
    has been inconsistent about which.

    The last page is a **signing panel that exists only in print**: the six
    participant fields, the declaration naming clause 4, both signature
    blocks, the optional photographs tick (item 32) and a **form version
    line**, which is read from the same `<meta name="waiver-version">` that
    `src/waiver.js` hashes. A signed sheet with no version on it cannot be
    matched to a wording, which is the whole point of keeping the hash.
    (The DocuSign field labels this panel once had to agree with went with
    item 30; there is no e-signature provider to agree with now.)

    **The panel sits outside the `waiver:begin`/`waiver:end` markers**, so
    editing it does not move the document hash and does not invalidate
    signatures already taken. Editing a clause does — verified by byte-
    comparing the hashed region before and after.

    Rebuild instructions are in `docs/going-live.md` section 3a, which now
    carries a headless Chrome one-liner rather than a walk through the print
    dialog. **`--disable-http-cache` is not optional**: without it Chrome
    reprints the copy it already had, and the output is byte-for-byte
    identical to the stale one, which is a silent no-op.

28. ~~**The DocuSign Connect webhook is verified, and fails closed.**~~
    **Superseded by item 30 on 2026-12-29**, one day after it was written.
    `/api/webhooks/docusign`, `verifyConnect`, the HMAC check and
    `DOCUSIGN_WEBHOOK_SECRET` are all gone with `src/docusign.js`.

    The reasoning it rested on is still live and now sits in `src/signing.js`:
    an unverified message must never be able to set a rider to `signed`,
    because that is the one thing the check-in gate exists to prevent. The
    answer is simply different — there is no inbound webhook to forge now, and
    the only way to reach `signed` is a request carrying that rider's own
    token, on a row guarded by a unique index.

29. **The park has its own mailbox now.** 2026-12-29. `tyron@theropes.co.za`,
    forwarded to Tyron's own address by **Cloudflare Email Routing** — free, and
    no mailbox to run.

    It was added for DocuSign, whose signup refused a personal address, but the
    real reason to keep it is that a **production Go-Live request from a generic
    domain gets declined**. Discovering that after building the template would
    have been costly.

    The zone gained root `MX` and an SPF `TXT`, plus a Cloudflare DKIM key. That
    is the dangerous part and it was checked: the site sends **from
    `bookings@theropes.co.za`**, the root domain, but Resend's Return-Path is on
    the `send.` subdomain, so SPF is evaluated there and the new root record
    never applies. `send.`, `resend._domainkey` and `_dmarc` were confirmed
    untouched, and a real sign-in link went through the live site afterwards —
    `/api/account/login-link` answers 503 when mail fails, so a 200 proves it.

    The Search Console TXT (item 26) is still on the root; Email Routing added
    to it rather than replacing it.

    **A destination must be verified by its owner before any rule can use it** —
    the rule form refuses outright until the emailed link is clicked, so this
    one step cannot be done for him. The **catch-all is left disabled** on
    purpose: it would forward everything addressed to the domain, spam included.

    Setup and the record table are in `docs/going-live.md` §6.

30. **The waiver is signed here now, and DocuSign is gone.** 2026-12-29.
    `src/signing.js`, `src/waiver.js`, `public/sign.html`, migration
    `012_signatures.sql`, R2 bucket **`theropes-waivers`** bound as `WAIVERS`.

    **Why.** One envelope per rider, four riders a slot, nine slots a day, six
    days a week: over a thousand a year even at a tenth of capacity, against
    DocuSign's cheapest API tier of $50/month for 40. But the deciding fact was
    legal. An **advanced electronic signature** under ECTA s13(1) must come
    from a provider accredited by the SAAA — LAWtrust or the Post Office, in
    practice. DocuSign is not accredited in South Africa, so its signature on
    this form is an **ordinary electronic signature**, the same legal class as
    the one built here. *Spring Forest Trading v Wilberry* (SCA) confirms s13(1)
    only bites where a **statute** demands a signature, which no statute does
    for a liability waiver. The money bought presentation, not validity.

    **The record.** A rider signs at `/sign?t=<check-in token>` — the same
    token as their ticket, so one link reaches both and it still checks nobody
    in. Each signature row carries the typed name, the drawn mark as an SVG
    path, the rider's identity, IP, user agent, timestamp, the declaration
    verbatim, the CPA s49 acknowledgement, **the waiver version and a SHA-256
    of the exact clause text**, and a `row_hash` over all of it.

    **The hash covers the text, not the markup.** Restyling `waiver.html` does
    not invalidate signatures already taken; changing one word does. Tested
    both ways. This is the one thing the in-house record does *better* than an
    envelope: a signed PDF of a since-edited page cannot say which wording was
    agreed, and clause 4 was edited two days before this was built.

    **Append-only.** Nothing updates a `signature` row. The unique index on
    `(rider_id, role)` is the concurrency guard, so a replay or a double tap
    writes nothing and logs nothing — tested, a replayed submission with a
    different name left the original untouched.

    `scripts/verify-signatures.mjs` recomputes every `row_hash` and names any
    row that no longer matches; exit 1 if any failed. **It does not need the
    Worker**, which is the situation that matters in a claim years from now, so
    keep it with any export. Tested by tampering: the edit was caught and the
    R2 archive still held the original.

    **The archive is not the gallery bucket.** That one is served publicly at
    `/media/<key>`. `WAIVERS` is separate, written once per signature, never
    rewritten. D1 stays canonical; this is redundancy against the nine-year
    minor retention outliving a database. An unbound binding logs
    `waiver_archive_skipped` rather than failing quietly — item 21's lesson.

    **Retention follows.** `signature` has a foreign key onto `rider`, so the
    purge deletes signatures first; verified that the FK genuinely refuses the
    other order. There is no longer a provider console holding copies, so the
    report says plainly that a purge really does destroy the park's evidence.

    **`/legal` was corrected**, not just the code: it said the indemnity was
    handled by an electronic signature provider, which is no longer true, and a
    privacy notice that misdescribes where signatures live is its own problem.

    **Two gaps code cannot close**, both independent of how the form is signed:
    a parent **cannot** waive a minor's own delictual claim, so a rider who was
    12 can still sue in their own name after 18 — and the park takes riders
    from 12; and **CPA s51** voids any exclusion of liability for gross
    negligence while **s49** requires conspicuous notice. The signing page does
    s49 properly. Whether the wording survives s48/s51 is a lawyer's question,
    and it is the open one.

31. **The risk notice moved to before payment.** 2026-12-29. Migration
    `013_notice_ack.sql`, `GET /api/notice`, and a notice card on `/book`.

    CPA **s49** wants a risk, indemnity or exclusion term drawn to the
    consumer's attention conspicuously, and **s49(4)** looks to the point the
    consumer *enters the transaction*. The notice only ever lived on `/sign`,
    which a rider reaches from the confirmation email — **after** paying. The
    money moved before they were told what they were taking on.

    It is now a bordered card directly above the **Pay & confirm** button with
    its own acknowledgement, and `createBooking` refuses the booking without it
    (`noticeAck !== true`, so a truthy string is refused too). The check runs
    **before the Slot hold**, like every other refusal, so a rejected booking
    never locks a seat — tested, two refusals left the slot at 3 of 4, the one
    that got through being the only seat taken.

    **The words are fetched, not copied.** `/api/notice` serves `NOTICE` from
    `src/waiver.js` — the same constant the signing page renders — so the two
    cannot drift. The booking row records `notice_version`, a **SHA-256 of the
    exact text**, the timestamp and the IP: the same shape as a `signature`
    row, so the record says *which wording* was in front of them.

    **It fails closed.** If `/api/notice` cannot be reached the page says so
    and Continue stays disabled. Taking the money without showing the notice is
    the thing this exists to prevent. Tested both ways.

    `NOTICE_VERSION` sits beside the text — **bump it whenever the wording
    changes**, or a hash will be filed under a version it is not.

    The columns are nullable on purpose: bookings taken before this genuinely
    had no acknowledgement, and inventing one would be the opposite of
    evidence.

    Still open: nothing in the admin view surfaces the acknowledgement, and
    whether s49(2) wants each unusual risk initialled separately is one of the
    questions in the attorney brief.

32. **Marketing consent is unbundled from the indemnity.** 2026-12-29.
    Migration `014_marketing_consent.sql`, an optional tick on `/sign`,
    `POST /api/marketing`, and a control on the rider's own ticket page.

    Clause 2.3 used to **be** the consent — *"I consent to The Ropes using my
    image, video or likeness for promotional or marketing purposes"* — inside a
    form nobody can decline and still ride. POPIA consent has to be voluntary
    and specific, and bundling it with a mandatory document is the one shape it
    cannot take. The clause now describes filming for safety, coaching and
    operations, and points at a separate choice. **The number is kept**, so
    nothing after it shifts (item 8).

    **The answer lives on `rider`, never on `signature`.** Consent must stay
    withdrawable and a `signature` row is append-only; the two cannot share a
    row without one losing the property that matters. Three states, and the
    difference is kept: `NULL` never asked, `0` asked and declined, `1` given.
    Only `1` permits use.

    **It is asked per rider, not per booking.** The person paying cannot
    consent for the other three adults in their slot, so the tick sits on the
    signing page, which each rider completes themselves. For an under-18 the
    guardian decides, and `marketing_consent_by` records which of them it was.

    **A replay cannot flip it.** The write is guarded on `written.length`, the
    same guard that stops a replayed submission logging a second
    `waiver_signed` — tested: re-submitting with the opposite answer left a
    standing consent alone.

    **Withdrawal is a button, not an email.** `/ticket?t=…` carries the rider's
    own link already, so there is no account to make first; the toggle calls
    `POST /api/marketing` and takes effect at once. Nothing evidential moves —
    the signature, its hash and the archived copy are untouched.

    The day sheet tags a rider **photos ok** only on an explicit `1`, because
    never-asked and declined both mean do not post it.

    **The waiver version moved to `2026-12-29`.** Changing clause 2.3 changes
    the document hash, which is the system working as intended; production had
    no signatures at the time, so nothing was orphaned.

    **`docs/the-ropes-waiver.pdf` was reprinted** the same day and carries
    the new clause 2.3 and version. Reprinting it showed up something the
    web form had hidden: clause 2.3 now names a separate choice, and the
    paper form had **nothing to make that choice with**. It now has a Yes/No
    tick, with both boxes blank meaning nobody asked — the `NULL` state, not
    a no. See item 27.

33. **A form signed on paper can be recorded now.** 2026-12-29. Migration
    `015_paper_waiver.sql`, `recordPaperSignature` in `src/signing.js`,
    `POST /api/admin/riders/:id/paper-waiver`, and a *Paper form* button on
    every unsigned rider in the admin day sheet.

    The paper fallback (item 4) reached nothing. A rider could complete the
    printed form and still be refused at the water, because
    `rider.indemnity_status` stayed unsigned and `judge()` is right to refuse
    what it cannot see. Staff had no way to tell it otherwise. **`judge()` is
    unchanged** — it reads `indemnity_status` and nothing else, so the fix was
    to give that field a second honest route, not to add a case to the gate.

    **It writes a real `signature` row, not a flag.** Retention, the R2
    archive, `scripts/verify-signatures.mjs` and any future "what evidence do
    we hold" query all already point at that table; a separate `paper_waiver`
    table would have dropped silently out of all four.

    **But it is not the same evidence, and nothing pretends it is.**
    `medium='paper'`, `recorded_by` names the admin who saw the sheet, and
    `paper_ref` says where it was filed. `signature_svg` is **empty** — that
    column holds the drawn mark and for paper there isn't one in the database.
    The day sheet tags the rider *on paper*, the verifier prints `PAPER, filed
    by <name>`, and the event log says `waiver_recorded_on_paper`, never
    `waiver_signed`.

    **`hash_version` is the interesting part.** `row_hash` is recomputed years
    later by a script that must not need the Worker. Appending the three new
    columns to the hash input unconditionally would have silently changed the
    hash of every row already written, and the verifier would have reported
    the whole table as tampered with — the one thing it exists to detect.
    So rows carry their layout version: **v1** is the original fourteen
    fields, **v2** appends `medium`, `recorded_by`, `paper_ref`. Columns are
    appended, never reordered. Tested by writing a row exactly as the old code
    would have, before the migration's defaults: it still verifies, beside v2
    paper and v2 electronic rows. `src/signing.js` and the verifier each
    implement this separately and **must match, version switch included**.

    **It fails closed on the version**, which is what made item 27's printed
    version line load-bearing rather than decorative. A sheet from an old
    stack is refused and named: we hold the text of the current wording and
    can hash it, we do not hold an old printing's, and filing one under
    today's hash would put a signature against words the signer never saw.
    The field is deliberately **not** pre-filled — the point is that somebody
    reads it off the foot of the sheet in their hand.

    A rider who already has a signature is refused too, by the same unique
    index on `(rider_id, role)` that stops a replay. Nothing is overwritten.

    The sheet's photographs tick is recorded, with blank left as `NULL` — the
    three states of item 32 survive the paper route intact.

    **Retention cuts the other way here**, and the report now says so:
    purging a paper record destroys the park's index of a sheet that is still
    sitting in a folder holding the rider's personal information. The note
    says to pull and destroy the sheets too.

    Tested end to end: the gate refused both riders, the sheets were recorded,
    the gate let both in; a stale version, a missing version, a short name, a
    minor with no guardian block, an unknown rider and a replay were all
    refused with **nothing written and the riders left unsigned**; tampering
    with `medium` or `recorded_by` is caught by the verifier and restoring the
    value clears it; and the electronic path still signs, now at v2.

34. **The sheet itself is in the record now.** 2026-12-29. Migration
    `016_paper_photo.sql`, `uploadPaperSheet` and `readPaperSheet` in
    `src/signing.js`, `POST`/`GET /api/admin/riders/:id/paper-sheet`, and a
    camera field in the day sheet's paper panel.

    Item 33 recorded that a named staff member had *seen* a signed form. If
    the folder was lost, the park had an attestation and nothing else. A
    photo puts the actual mark in the record.

    **The digest is what makes it evidence.** The Worker takes a SHA-256 over
    the bytes it stored — never one supplied by the client, which would pin
    nothing — and writes it into the signature row, whose `row_hash` covers
    it. So the row says which image was filed, and swapping the object in the
    bucket afterwards is detectable by anyone holding the row. Tested: a
    swapped photo and a deleted one both fail `--photos` with exit 1, while
    the row hashes still pass, which is the right separation — the row was
    not touched, the picture was.

    **It had to go up before the record, not with it.** A signature row is
    append-only, so there is no later `UPDATE` that could attach a photo to a
    record already written. Hence two calls: the photo first, then the record
    citing it, which reads the digest back off the stored object. The key is
    derived from the rider, so a retry overwrites and an abandoned upload
    leaves at most one object.

    **Metadata is not in the query string.** The gallery puts captions there
    (item 19), but these fields are a rider's name and their guardian's, and
    request URLs are logged. So the photo is the body and the record stays a
    JSON POST — unlike the gallery, which streams `request.body` straight to
    R2 and never buffers. Here the bytes must be read to be hashed, which is
    the entire point; a shrunk one-page photo is small enough for that.

    **The bucket is `theropes-waivers`, not `theropes-gallery`.** That one is
    served to the public at `/media/<key>`. These are read only through the
    admin session gate, `private, no-store`, and a rider's own ticket token
    cannot reach them — it is forwardable. Verified: 401 with no session, 404
    on `/media/`.

    `hash_version` went to **3** (photo_key, photo_sha256), which is the
    mechanism from item 33 doing its job a day later. `photo_bytes` is
    deliberately not hashed: the digest already pins the content.

    **Retention deletes the photos.** This is the one place the purge now
    reaches into R2, and it reads the keys *before* deleting the rows that
    hold them — the other order leaves an unreachable photo of somebody's
    signed indemnity in a bucket with nothing left to say what it is. The
    archive JSON is unchanged and still needs clearing by hand; the report
    says which is which. Tested with the purge armed locally against a
    backdated booking: rows gone, both objects gone, `{"photos":2}` in the
    log, then disarmed again.

    A record with no photo still works and the verifier says so plainly —
    *no photo of the sheet, the attestation is all there is*. The day sheet
    distinguishes the two: **on paper · see sheet** against **on paper, no
    photo**.

    `medium` stays `'paper'`. A photo of a sheet taken by staff is better
    evidence than the attestation alone, and still not a mark made on the
    rider's own device at a link only they were sent.

35. **The gallery warns before it publishes somebody who said no.** 2026-12-29.
    Migration `017_gallery_taken_on.sql`, `consentForDay` in `src/gallery.js`,
    `GET /api/admin/consent-day`, and a guard on every tile in the admin
    gallery tab.

    Item 32 made marketing consent a real, withdrawable, per-rider answer.
    Nothing then **used** it. Photos went up from the Gallery tab with no
    reference to it at all, so the consent was collected honestly and then
    ignored, which is arguably worse than not asking.

    **The limits are the design.** Nothing in this project links a photo to
    the people in it, and the fix for that is not face recognition — that is
    biometric processing under POPIA and a far bigger undertaking than the
    problem needs. So the guard cannot say whether a given rider is in a
    given photo, and it says so on screen, every time: *this does not mean
    they are in this photo — nothing here knows who is.*

    What it can do is name who was on the water when the shutter went. With
    `taken_on` set, the tile reads **"2 of 3 riders on Thursday, 14 January
    2027 have not agreed to appear"** and names them. That turns a question
    nobody could answer into a short list to check. It is a prompt, never a
    clearance, and the wording must stay that way: a guard that reads as a
    verdict is worse than none, because it invites publishing on a tick that
    was never checking the right thing.

    **The three states of item 32 survive.** Only an explicit `1` counts as
    agreement; declined and never-asked are both withheld but reported apart,
    because one of them can still be asked.

    **The date is read from the photo's own EXIF**, in the browser, *before*
    `shrink()` — which re-encodes through a canvas and destroys EXIF
    entirely. A date nobody reads off the file is a date nobody fills in, and
    the guard would then be permanently unable to check anything. The parser
    is about forty lines over the first 128KB: DateTimeOriginal from the Exif
    sub-IFD, falling back to IFD0's DateTime. Tested against real files with
    both, with only IFD0, with no EXIF and with a non-JPEG; the test pulls
    `parseExifDate` straight out of `admin.html`, so what is tested is what
    ships.

    It is always editable, and photos with no EXIF simply say so and check
    nothing. `taken_on` is nullable for the same reason the acknowledgement
    columns are (item 31): photos already in the gallery genuinely have no
    date, and the upload time would be a guess dressed as a fact.

    Not done: the guard is per day, so a photo from a busy Saturday can name
    a dozen riders. Narrowing it to the hour is possible — `booking.slot_hour`
    is right there and EXIF carries the time — and was left out because a
    photo is often taken between sessions.

36. **The park takes the money at the desk, because no provider is live.**
    2026-12-29. Migration `018_pay_on_arrival.sql`, `src/payments/arrival.js`,
    `PAYMENT_PROVIDER = "arrival"`.

    **The site could not take a booking at all.** Yoco is not set up, so
    `createCheckout` had nothing to call: every booking stuck in
    `awaiting_payment` and the five-minute cron swept it to `expired` ten
    minutes later. Item 1 wired the widget to the API and item 2 made the
    database, and the one thing between them and a working booking was a
    merchant account that does not exist yet.

    **It is a provider, not a special case.** `arrival` implements the same
    four methods and is registered beside Yoco and Stripe, so `createBooking`
    still has one branch, not two code paths. The single thing callers may
    read is `collectsOnline` — *when* the money moves. Which provider is live
    stays inside `src/payments`, as it always has. Switching to Yoco later is
    one line in `wrangler.toml` and nothing else.

    **The price does not change.** `amount_cents` still holds the full amount
    and the rates are untouched: this is not a deposit, a discount or a band.
    `payment_method` says `'arrival'` or `'online'`, `paid_at` is NULL until
    somebody takes the money, and `paid_by` names the admin who did.

    **Deliberately not backfilled.** Bookings taken before this have
    `payment_method` NULL, which is the honest answer — they predate the
    choice. "Owes" is `payment_method='arrival' AND paid_at IS NULL`, false
    for every historical row, which is correct for them. Writing `updated_at`
    into `paid_at` would be a guess that looks like evidence (item 31).

    **The gate does not refuse an unpaid rider, and should not.** `judge()`
    exists for the waiver. The booking is valid; the money is simply taken at
    the desk they are standing at. But an `ok` verdict now carries `dueNote`,
    and the bot prints **⚠ COLLECT R550 FOR THIS BOOKING BEFORE THEY RIDE** —
    without it a pay-on-arrival rider walks past the only moment the park had
    to collect. It rides on the yes rather than becoming a no.

    Said in four places, because the customer should know before they commit
    (the s49 reasoning of item 31, applied to money): a bordered card above
    the final button, which now reads **Confirm booking** rather than *Pay &
    Confirm*; the confirmation email, which stays silent on anything already
    paid; the rider's own ticket page; and `/account`, where the amount is
    tagged *due at the park* rather than quietly reading as a receipt.

    The day sheet shows **Owes R250 at the desk** with a *Mark paid* button,
    and counts **To collect** apart from **Booked** — a day sheet that adds
    them together tells staff the till is fuller than it is. `markPaid` is
    guarded on `paid_at IS NULL`, so two staff ringing up the same booking
    record it once, and it logs `paid_at_park` with the actor.

    **A real booking on the live site found the fifth place.** The success
    screen said only that the confirmation was on its way and never named the
    amount — the worst surface to leave it out of, since the customer has just
    committed and is about to stop reading. `/api/bookings/:id` now returns
    `payment_method` and `paid_at` so the panel can say it, which is also why
    that endpoint returns them: nothing else needs them.

    Still open: nothing reconciles a day's takings, and there is no way to
    record a partial payment. Both want a real till, not a booking system.

37. **The nav lost its Book link, and the till is written down inline.**
    2026-12-29.

    The bar carried `Book` and a `Book a Slot` button side by side, and the
    mobile drawer did the same. The link is gone from all ten pages; the
    button and the footer link stay.

    **The 1100px collapse breakpoint did not move, and that was measured
    rather than assumed.** Item 13 raised it 980 → 1100 because a ninth item
    made the bar wrap. Eight items need about **1055px** including the logo,
    the CTA, both gaps and the padding, so dropping back to 980 would bring
    the wrap straight back. Checked at 1110, where the bar is exactly
    `--nav-h` tall and therefore on one line. `brand.css` and `nav.js` are
    both untouched — they still have to change together.

    The day sheet's **Mark paid** was the browser's own `prompt()` box: grey,
    unstyled, and the only thing in the admin that looks nothing like the
    rest of it. It now opens the same kind of inline panel as the paper form
    beside it.

    **The method is a fixed list, not free text.** Nothing reconciles a day's
    takings yet (item 36), and when something does, `payment_note` is the
    column it will have to read. That can only be totalled by method if staff
    are not typing "card", "Card", "card machine" and "cc" into it. An
    optional note is appended after a middot: `Cash · receipt 0041`.

    The amount is **on the button** — *Record R600*, not *Save* — so pressing
    it is the confirmation. That was the one useful thing the prompt box did.

    **Close this day** followed the same day, and gained something the
    prompt box could not do. Closing a day does not cancel what is already
    booked on it; the old flow closed the day and *then* flagged how many
    bookings sat on it. `loadDay` already knows, so the panel says it before
    you press — *2 bookings already sit on it and will not be cancelled* —
    and the button names the day, `Close Sunday, 3 January 2027`.

    Re-opening stays a single click with no panel: one harmless, reversible
    act. Changing the date shuts the panel, so a day cannot be closed while
    the wording in front of you describes a different one.

    There are now **no `prompt()` boxes in the admin at all**. The remaining
    native dialogs are `confirm()` guards on cancel and decline, which are
    destructive and read correctly.

38. **A day's takings are reconciled now.** 2026-12-29. Migration
    `019_payment_kind.sql`, `src/takings.js`, `GET /api/admin/takings`, and a
    **Takings** tab. Item 36 left this open: payments could be recorded one by
    one but nothing added them up.

    **It is keyed on `paid_at`, not `slot_date`, and that is the whole
    design.** They are different days. An online payment lands when the
    booking is made; a pay-on-arrival payment lands on the day, and a late one
    lands after it. A report keyed on the riding day would show money the park
    does not have yet — verified: three payments taken on 29 December against
    bookings riding on 5 January appear under the 29th, and the 5th correctly
    shows R0 collected with R250 still owed.

    So the tab shows **both, never added together**: what came in on this
    date, and what is still owed for riding on it. Adding them is the same
    mistake the day sheet totals were built to avoid (item 36).

    **`payment_kind` is a column because the Takings tab needs to group on
    it.** `payment_note` is free text and holds whatever staff typed. The
    fixed method list added with the inline panel (item 37) existed exactly so
    this would be possible, and parsing the method back out of a note would
    have thrown that away. `markPaid` now validates the kind **server-side**
    against `PAYMENT_KINDS` in `src/takings.js` — one list, used by the panel,
    the API and the grouping — and refuses anything else. Nullable and
    deliberately not backfilled: NULL means nobody recorded a method, which is
    honest for an online payment and for any older row.

    **`PARK_TIMEZONE` finally does something.** It sat in `wrangler.toml`
    unused. A day at the park is a day in SAST, so the window is computed in
    JS from the IANA zone and queried as a UTC range, which keeps the SQL a
    plain index scan on the new `booking_paid_at` index. SAST has no DST, so
    +2 would work today — but a fixed offset is the kind of shortcut that is
    wrong exactly once, years later. Checked against a DST zone.

    The totals row is the day sheet's own `.totals`, reused rather than
    reinvented; `.stats` became dead CSS once already by being a second
    vocabulary for the same thing (item 7).

    Adding a tenth tab pushed the admin tab bar's wrap point from about
    1150px to about **1250px**. It wraps gracefully onto two rows below that.

    Still open: no partial payments, and no way to record a float, a refund or
    a cash-up variance. Those want a real till, not a booking system.

39. **Sessions — the engine stops assuming an hour.** 2027-01-01. Migration
    `020_sessions.sql`, `src/day.js`, `src/session.js`, and the rate model
    written down first in `docs/rate-model.md`.

    Tyron named **eight new rates in one sitting** and each one introduced a
    new *kind* of rule rather than a new price: 15 and 30 minute sessions
    priced flat for up to two riders, a one-on-one beginner package, a
    70-minute group coaching session, Grom Sundays with twelve rider places a
    day, Ladies Thursdays with an eligibility rule, Wake Skate Wednesdays with
    walk-ins, and functions and events that are a DM rather than a band.

    Four assumptions were in every file. All four broke at once: **a slot is an
    hour**, **a slot is shared**, **price is per rider**, **capacity is four**.
    So the model was written to one page and corrected *before* any code —
    building it band by band out of chat messages is how it goes wrong.

    **Reservation moved from one object per hour to one per day.** A 70-minute
    session spans five 15-minute cells. Holding five cells through five
    objects is five separate decisions, so two parties booking overlapping
    spans can interleave and each win some of them — an overlap nobody can
    see, which is the precise failure the old `Slot` object existed to prevent.
    Serialising per hour stopped being enough the moment a session could cross
    an hour boundary. `Day` makes the whole reservation one serialised
    decision and answers a day's availability in **one call where the old shape
    cost nine**, which matters on a 10ms budget. `Slot` is gone; the wrangler
    migration is tag `v2` with `deleted_classes`.

    `Day` owns overlap and the opening window and **nothing else**. Who may
    book what, when, at what price and up to how many riders is the rate's
    business, settled before anything reaches it. Two sessions clash when each
    begins before the other ends — abutting is not clashing, so 08:00–08:30 and
    08:30–09:00 both stand. Starts land on the grid; ends land wherever the
    duration puts them, so the 70-minute session finishes at 09:10 and the next
    start is 09:15, which leaves the changeover rather than modelling it.

    **Every new rule is a column on `rate`, not a branch**: `minutes`,
    `max_riders`, `price_mode`, `includes_gear`, `weekday`, `day_cap`,
    `eligibility`, `walk_in`. The same reasoning as `minors_only` in item 25 —
    that replaced a hardcoded `rateId === 'ht_child_guest'` check, so the band
    that came later needed a row and not a second branch. A ninth rate should
    cost a row. Defaults keep every existing band exactly as it was: 60
    minutes, four riders, per rider.

    `price_mode` is the one that changes money. **'flat' buys the session,
    'per_rider' buys a place in it** — R550 is thirty minutes for two people
    between them, not each. `includes_gear` suppresses the R50 board add-on,
    and a board sent in the request anyway is **dropped rather than charged**:
    the question is not asked, so an answer cannot be smuggled past it.

    **`day_cap` counts riders, not bookings.** Twelve grom places across a
    Sunday means a booking of three children uses three. Checked before the
    session is held, like every other refusal here, so a rejected booking never
    locks the water.

    **Eligibility is a per-rider declaration and deliberately not a gender
    column.** `rider.eligibility_ack` keeps three states, as marketing consent
    does in item 32: NULL never asked, 0 declined, 1 declared. Only 1 permits
    the booking, it is never inferred and never defaulted, and the booking page
    reads the **wording off the rate row** so the record and the sentence the
    rider agreed to cannot drift. The first version of the page sent
    `eligibilityAck: true` unconditionally, which asserted the declaration on
    the rider's behalf and defeated the whole point of asking; it is a real
    tick now, one per rider, unticked, and switching to an unrestricted band
    takes them away. It records that somebody *said they qualified for a band*,
    which is a far smaller thing to hold than a gender against every rider who
    ever books — and it still needs its line on `/legal#data`, which is not
    written yet.

    **Availability is asked per band.** A fifteen-minute gap takes a
    fifteen-minute session and nothing longer, so the answer depends on the
    duration, and the duration comes from the band rather than the query — a
    client cannot ask for an odd length and be told something true about a
    session the park does not sell. Three rules can close a band on a day the
    water is open (its weekday, its day cap, the park being shut) and **each
    answers with its own field**, so the page says *"Grom Sundays runs on
    Sundays only"* or *"all 12 places are taken"* rather than showing an empty
    list the customer has to interpret.

    **`slot_start_min` and `slot_minutes` are the truth.** `slot_hour` stays,
    is now **derived**, and means only the hour a session begins in — it cannot
    tell 08:00–09:00 from 08:15–08:30. Old rows were **backfilled**, unlike the
    nullable columns in items 31 and 18: those were left alone because an older
    booking genuinely had no acknowledgement and no payment method, whereas an
    old booking really was a 60-minute session on the hour. The value was
    recoverable, so it was recovered.

    `src/session.js` holds the one formatter because **six surfaces were each
    doing `hour + 1` arithmetic** that is now wrong: the confirmation email,
    the ticket, the signing page, `/account`, the admin day sheet and the
    Telegram bot. The day sheet groups by **session start** rather than by
    hour, and every `ORDER BY slot_hour` became `slot_start_min` — ordering by
    hour cannot separate two sessions inside one.

    Tested: a cross-hour hold refusing 09:00 and releasing 09:15, abutting
    sessions both standing, off-grid and after-close refused, flat pricing at
    R550 for two riders rather than R1 100, a board dropped on a gear-inclusive
    band, a wrong weekday and an exhausted day cap each refused in their own
    words, a declaration refused when untaken and stamped when made, every
    refusal leaving the day untouched, and a real booking through the page
    reading **14:45–15:15** on the success screen, the day sheet, the ticket and
    the signing page.

    **The bands are seeded — see item 40**, which also closed the
    `/legal#data` line for the declaration and the rate copy. **The walk-in
    desk is built — see item 41.** Nothing from item 39 is still open.

40. **The rate card is seeded, and eight rates became seven rows.** 2027-01-01.
    Migration `021_rate_bands.sql`. Item 39 built the engine; this is the data
    it was built to carry, and **not one band needed a line of code** — which
    was the point of putting the rules on the `rate` table rather than in
    branches.

    **Two of the eight are not rows.** The **R800 Ladies Thursday hour** is
    R200 per person times four riders, which is the same thing written out;
    Tyron confirmed it, and a second Thursday band would have been two prices
    for one product. **Functions and events** have no band at all — the answer
    is "DM us on Instagram", so it is copy on `/rates` and `/book`, with no
    booking path.

    The four open values were settled the same day: **grom sessions are an
    hour**, so the twelve places fill as three sessions; the **R300 and R550
    short sessions still take board rental on top**, unlike the two coached
    bands, which include gear; and the **theme days are one price whatever the
    age** — an under-18 who wants the cheaper rate books the standard R150
    band instead.

    `grom_sunday` is `minors_only`, so every rider must be under 18 on the day;
    with `MIN_RIDER_AGE` at 12 a grom is 12 to 17. Its `day_cap` of 12 counts
    **rider places across the Sunday**, not bookings. `ladies_thursday` is the
    only band with an `eligibility` sentence, and it is the rate row that holds
    the wording, so the sentence on the page and the one behind the rider's
    declaration cannot drift.

    **A theme band is an extra band on its day, not a takeover** — General
    Public and Under 18 still sell on a Sunday, Wednesday or Thursday, which is
    tested.

    **Rate copy is still not shared, so it was four edits.** The booking page's
    cards and blurbs; `/rates` rebuilt into five groups (hourly, short
    sessions, coaching, theme days, rentals) plus a Functions & Events callout;
    `/legal` §3; and the CTA line on six pages, which said *four riders to a
    slot* — true, but silent on the thing that changed, that the session is
    yours and nobody else books into it.

    **`/legal` §14 now declares the eligibility confirmation**, which item 39
    left open: what it is, that each rider gives it for themselves, that **no
    gender is asked for or stored**, that it is used for nothing but allowing
    that booking, and that it is kept for the booking's own three years.

    Tested against every band: flat pricing not multiplying for two riders, a
    board dropped on both gear-inclusive bands, the one-rider ceiling on the
    beginner package, the 70-minute coaching session running 11:00–12:10 and
    refusing 12:00 while releasing 12:15, groms refused on a Tuesday and
    refused for an adult, the twelfth and thirteenth grom places, General
    Public still selling on a Grom Sunday, the declaration refused when one of
    two riders left it untaken, and each theme band refused on the wrong
    weekday in its own words.

    **A note for anyone clearing test data.** Reservation lives in the `Day`
    Durable Object, not in D1, so deleting a `booking` row by hand leaves the
    session still held and the start unbookable. Cancel, decline and the hold
    sweep all release properly; only direct SQL does not. `src/retention.js`
    has the same property and it does not matter there, because it only purges
    dates three years gone and a `Day` object that old is never consulted
    again.

41. **The desk can take a booking, and it is the same booking.** 2027-01-01.
    Migration `022_walkin.sql`, `placeBooking` and `walkIn` in `src/index.js`,
    a `requireAdmin` export from `src/admin.js`, and a **Walk-in** panel in the
    admin day sheet.

    Wake Skate Wednesdays advertises walk-ins and nothing could take one. The
    deeper problem was that **nothing here could take a rider with no booking
    row at all** — the waiver, the check-in gate, the ticket, the day sheet and
    the takings every one of them hang off a booking — so "just let them ride"
    was never a thing the system could express.

    **So a walk-in is not a lighter booking; it is the same booking.**
    `createBooking` was split into a thin HTTP handler and **`placeBooking`**,
    which holds every rule and every write, and the desk calls that. The age
    gate, the band's rider ceiling, its weekday, its day cap, the eligibility
    declaration, flat pricing, gear suppression and the reservation on the
    `Day` object are therefore **one implementation, not two**, and a refusal
    reaches the desk in the same words it reaches the website. That is item
    14's `bookingops.js` rule — the thing that must never be written twice —
    applied to the other end of the lifecycle.

    The handler lives in `src/index.js` because bookings do, and borrows the
    admin view's idea of a session through a new `requireAdmin` export rather
    than a second copy. So **disabling somebody reaches the desk** as it
    reaches everything else (item 23's point, again).

    **`booked_by` is nullable and not backfilled.** NULL means the customer
    booked it themselves, which every booking before this genuinely was — item
    31's reasoning, not item 39's: there was no value to recover, because the
    fact did not exist. It also **qualifies `notice_ip` beside it**: for a desk
    booking that address is the park's own browser, not the customer's, and
    `booked_by` is what says so. Reading a notice acknowledgement without it
    would put the park's IP against the customer's consent and look like
    evidence it is not — the same care taken over `medium='paper'` in item 33.

    **CPA s49 is not changed by the counter.** The notice must be in front of
    the consumer before they enter the transaction, so the panel **prints the
    notice text** rather than summarising it, reads it from `/api/notice` — the
    same constant the signing page renders, so the two cannot drift — and
    **fails closed** if it cannot load. The tick says the rider was shown it.
    The eligibility tick is **never pre-ticked**, for the reason item 39 had to
    learn the hard way.

    **Nobody rides unsigned, and the gate is untouched.** `judge()` reads
    `indemnity_status` and nothing else, so a walk-in is refused at the water
    exactly as anyone else is — verified directly, refused before signing and
    admitted after, with *collect R650* riding on the yes. At a desk the fix is
    the rider's own phone, so the panel hands back **each rider's `/sign` link**:
    the confirmation email may not go anywhere (`RESEND_API_KEY` decides that)
    and the rider is standing there. A rider with no phone gets the printed
    form and the paper panel already on their name.

    The day sheet tags it **taken at the desk by ‹name›**. A walk-in otherwise
    looks like any other booking, which is the point.

    Tested: 401 with no session; a two-rider flat band at R550 and not R1 100;
    a board dropped on the beginner package; three riders on a two-rider band,
    an under-12, a grom on a Tuesday, an undeclared ladies booking, an
    overlapping session, an off-grid start and a missing notice acknowledgement
    all refused in the server's own words; and a real booking through the panel
    reading 13:30–14:00 on the sheet with *Owes R650 at the desk* beside it.

    Still open: nothing records a **partial payment**, so a walk-in who pays
    half is not expressible — that is the same gap items 36 and 38 left, and it
    wants a real till.

## Conventions

- Plain ES modules, no build step, no framework. Keep it that way unless there's
  a real reason. There is exactly one runtime dependency, `qrcode-generator`,
  for the check-in QR; wrangler bundles it. Don't add a second lightly.
- No secrets in the repo. `wrangler secret put` only.
- South African spelling and ZAR throughout. Prices are stored in **cents**.
