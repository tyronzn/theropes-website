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
- `public/the-ropes-film.mp4` is the brand film: white line art on black, so it
  is composited with `mix-blend-mode: screen`. Keep that.
- The nav wordmark is hidden until the page scrolls (`header.nav.stuck`) so it
  doesn't double up with the large hero wordmark.

## Business rules

- **4 riders per one-hour slot.** Capacity is enforced in the `Slot` Durable
  Object, not in D1 — two simultaneous checkouts on the last seat must not both
  succeed.
- Public rates: General Public R250, Home Towers Adult Guest R200, Home Towers
  Guest Child R150. Board rental R50, non-rider day pass R50.
- **Home Towers member rates are deliberately NOT on the public site.** They
  live in `rate` with `public=0`. Don't surface them.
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
src/slot.js      Durable Object — one per slot, owns capacity and holds
src/bookings …   booking lifecycle lives in index.js for now
src/payments/    provider adapters behind one interface
src/admin.js     admin auth (password secret + signed cookie) and admin API
src/docusign.js  JWT grant auth + envelope creation + Connect webhook parsing
src/email.js     Resend
schema.sql       D1 tables and seed rates
```

Booking states: `awaiting_payment → paid → confirmed | awaiting_approval`,
plus `expired` (hold lapsed, swept by cron) and `cancelled`.

A slot is **held for 10 minutes** while the customer pays, then released.

## Payments — provider is undecided

Tyron is choosing between **Yoco** and **Stripe**. Both adapters are written and
expose the same four methods (`createCheckout`, `verifyWebhook`, `parseEvent`,
`name`). Switching is one line in `wrangler.toml`:

```toml
PAYMENT_PROVIDER = "yoco"   # or "stripe"
```

Nothing outside `src/payments/` may know which is live. Keep it that way.

## What still needs doing

1. **Wire the front-end booking widget to the API.** `index.html` still runs the
   client-side prototype with seeded fake availability. Point it at
   `/api/availability`, `/api/bookings`, then redirect to `redirectUrl`.
2. **Create the D1 database** and paste the id into `wrangler.toml`.
3. **Set the secrets** (see README) — none are committed.
4. **DocuSign template.** The waiver PDF needs uploading as a template with tab
   labels: `booking_ref`, `session_slot`, `riders`, `phone`, `dob`,
   `emergency_contact`, and roles `Participant` / `ParentGuardian`.
5. **Gallery.** `public/gallery.html` links out to Instagram and holds the line
   art. A live feed needs the Instagram Basic Display API (long-lived token,
   refreshed ~every 60 days) — cache responses in KV, don't call it per request.
6. ~~**Admin view**~~ — built. `/admin`, served from `public/admin.html`,
   gated by the `ADMIN_PASSWORD` secret; handlers in `src/admin.js`. Approves
   and declines Home Towers guests, closes and re-opens days, and lists a day's
   riders with totals. Declining releases the seat back to the `Slot` object.
   Still missing: editing or cancelling an ordinary booking, and any view of
   `expired`/`cancelled` history.
7. Consider extracting the shared CSS out of `index.html`, `gallery.html` and
   `legal.html` into `public/brand.css`. Three copies now, not two.
8. **The waiver text lives in two places** — inline in `index.html#waiver` and
   again on `legal.html`. Change one and the other goes stale. Pick one home.
9. **Policy gaps.** `legal.html` otherwise states only what the site already
   published. Still unwritten, and Tyron's call: a minimum riding age, and
   alcohol and conduct rules.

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

10. **Nothing enforces retention.** `legal.html#data` now promises deletion
    after three years, and the only `DELETE` anywhere in `src/` reopens a
    closed day. The cron sweep sets bookings to `expired`; it has never
    removed a row. Honour the promise by hand, or build the purge — carefully,
    because it deletes customer data irreversibly against production D1.
    An under-18 record must survive to age 21, so a purge keyed only on
    `slot_date` would breach the policy it is meant to keep. `booking.dob`
    is nullable, so age is not always knowable; `minor` is the flag to trust.

## Conventions

- Plain ES modules, no build step, no framework. Keep it that way unless there's
  a real reason.
- No secrets in the repo. `wrangler secret put` only.
- South African spelling and ZAR throughout. Prices are stored in **cents**.
