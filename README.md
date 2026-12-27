# The Ropes — website & booking system

Static site plus booking API for **The Ropes Cable Wake Park**, Ballito Lakes, KZN.
Cloudflare Workers + D1 + Durable Objects. No build step.

Live: <https://theropes.co.za> · Instagram: [@theropes.co](https://www.instagram.com/theropes.co)

## Run it

```bash
npm install
npx wrangler d1 create theropes        # paste database_id into wrangler.toml
npm run db:init:local                  # seed schema + rates locally
npm run dev                            # http://localhost:8787
```

Deploy: `npm run deploy` — or just push to `main`, which Cloudflare builds
and deploys automatically.

## Secrets

None are committed. Set each with `npx wrangler secret put NAME`.
Step-by-step, in the order worth doing them: [docs/going-live.md](docs/going-live.md).

| Secret | Needed for |
|---|---|
| `YOCO_SECRET_KEY`, `YOCO_WEBHOOK_SECRET` | payments, if `PAYMENT_PROVIDER=yoco` |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | payments, if `PAYMENT_PROVIDER=stripe` |
| `DOCUSIGN_INTEGRATION_KEY`, `DOCUSIGN_USER_ID`, `DOCUSIGN_ACCOUNT_ID`, `DOCUSIGN_PRIVATE_KEY`, `DOCUSIGN_TEMPLATE_ID`, `DOCUSIGN_BASE_URI` | indemnity forms |
| `RESEND_API_KEY` | confirmation email |
| `ADMIN_PASSWORD` | the admin view at `/admin` |

DocuSign also needs a one-time consent grant — see the comment at the top of
`src/docusign.js`.

## API

| Method | Path | Does |
|---|---|---|
| GET | `/api/rates` | public rate card |
| GET | `/api/availability?date=YYYY-MM-DD` | free seats per slot |
| POST | `/api/bookings` | create booking, hold the seat, return checkout URL |
| GET | `/api/bookings/:id` | booking status |
| POST | `/api/webhooks/payment` | Yoco/Stripe → marks paid, sends indemnity |
| POST | `/api/webhooks/docusign` | DocuSign Connect → marks indemnity signed |

Admin, all behind the session cookie:

| Method | Path | Does |
|---|---|---|
| POST | `/api/admin/login` | password in, session cookie out |
| POST | `/api/admin/logout` | clears the cookie |
| GET | `/api/admin/pending` | Home Towers guest bookings awaiting approval |
| POST | `/api/admin/bookings/:id/approve` | → `confirmed` |
| POST | `/api/admin/bookings/:id/decline` | → `cancelled`, seat released |
| GET | `/api/admin/day?date=` | every booking on a day, plus totals |
| GET/POST/DELETE | `/api/admin/closures` | list, close and re-open days |
| GET | `/api/admin/retention` | what is past its retention date, and what is held back and why |

A cron trigger sweeps holds that lapsed without payment.

## Admin

`/admin` — approve Home Towers guest bookings, close and re-open days, and see
who is riding on any given day.

```bash
npx wrangler secret put ADMIN_PASSWORD     # make it long; it is the only key
```

There is no user table and no password hash stored anywhere. The session cookie
carries its own expiry plus an HMAC of that expiry signed with the password
itself, so changing the secret signs everyone out. Sessions last 12 hours.

## Riding age

`/legal#whocanride` says riders must be 12 or older and able to swim, and that
an under-18 needs a parent or guardian at the park for the session.

The age half is enforced. `MIN_RIDER_AGE` and `ADULT_AGE` sit at the top of
`src/index.js` next to `ageOn()`, which reckons age **on the slot date** so a
rider who turns 12 before the day qualifies. `POST /api/bookings` requires
`dob` and rejects:

| Response | When |
|---|---|
| `dob required` | missing or empty |
| `date of birth invalid` | unparseable, or in the future |
| `under minimum age` | under 12 on the slot date (carries `minimumAge`) |
| `child rate is under 18 only` | `ht_child_guest` with an adult date of birth |

`minor` is **derived server-side** and a client-supplied value is ignored,
because that flag decides whether a parent counter-signs the waiver and
whether the retention purge holds the record to 21.

Changing the published age means changing both the constant and `legal.html`.

## Retention

`src/retention.js` applies the periods published on `/legal#data`: booking
records for three years, and a waiver signed for an under-18 until that rider
turns 21. A daily cron (`15 1 * * *`, 03:15 SAST) runs it, separate from the
five-minute hold sweep.

It is **dry by default**:

```toml
RETENTION_DRY_RUN = "true"    # "false" arms it
```

A dry run deletes nothing and writes `retention_dry_run` to `event_log` with
what it would have done. The **Retention** tab in `/admin` shows the same
report — read it before arming anything, because the live run deletes
customer data from production D1 and cannot be undone.

Two things it deliberately will not do:

- It never deletes a row flagged `minor` until `dob` + 21 years has passed,
  and never at all if that row has no usable `dob`. A purge keyed on the slot
  date alone would destroy the records the policy exists to protect.
- It cannot delete the signed PDFs. Those live with the e-signature provider;
  removing the booking row here leaves the envelope there. That needs a
  retention rule set in their console.

**Until `ADMIN_PASSWORD` is set, `/admin` and every `/api/admin/*` route
return 404.** That is deliberate: a half-configured deploy is shut, not open.

Ten wrong passwords from one IP inside fifteen minutes locks that IP out for
the rest of the window — including the right password. The throttle reads the
`event_log` table, so failed attempts are auditable.

For local work, put `ADMIN_PASSWORD=...` in `.dev.vars` (gitignored).

## Rates

R250 general public · R200 Home Towers adult guest · R150 Home Towers guest
child · R50 board rental · R50 non-rider day pass. Four riders per one-hour slot.

Home Towers member rates are intentionally not published on the site.

See `CLAUDE.md` for brand rules, business logic and what's still outstanding.
