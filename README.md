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

| Secret | Needed for |
|---|---|
| `YOCO_SECRET_KEY`, `YOCO_WEBHOOK_SECRET` | payments, if `PAYMENT_PROVIDER=yoco` |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | payments, if `PAYMENT_PROVIDER=stripe` |
| `DOCUSIGN_INTEGRATION_KEY`, `DOCUSIGN_USER_ID`, `DOCUSIGN_ACCOUNT_ID`, `DOCUSIGN_PRIVATE_KEY`, `DOCUSIGN_TEMPLATE_ID`, `DOCUSIGN_BASE_URI` | indemnity forms |
| `RESEND_API_KEY` | confirmation email |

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

A cron trigger sweeps holds that lapsed without payment.

## Rates

R250 general public · R200 Home Towers adult guest · R150 Home Towers guest
child · R50 board rental · R50 non-rider day pass. Four riders per one-hour slot.

Home Towers member rates are intentionally not published on the site.

See `CLAUDE.md` for brand rules, business logic and what's still outstanding.
