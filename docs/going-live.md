# Going live: the three keys, in order

Written 2026-12-27. Everything below is set with `npx wrangler secret put NAME`,
run from the project folder. Wrangler prompts for the value; **nothing is typed
on the command line and nothing is committed.**

The order matters. Yoco first, because without it nobody can pay and nothing
else gets exercised. Resend second, because it unlocks sign-in and the ticket
links. DocuSign last, because it is the longest and the check-in gate already
refuses anyone unsigned, so a delay there is safe — it just means nobody can
be checked in yet.

---

## 1. Payment — the park takes it at the desk for now

`PAYMENT_PROVIDER = "arrival"` in `wrangler.toml`. Nothing is charged online:
the booking confirms as soon as the customer finishes, and the full amount is
collected at the park before they ride.

That is not a workaround, it is the live setting, and it is there because no
provider account exists yet. Before it, `createCheckout` had nothing to call,
so every booking sat in `awaiting_payment` until the cron swept it to
`expired` — the site could not take a booking at all.

**What staff do.** The day sheet shows **Owes R250 at the desk** on any
booking still outstanding, with a **Mark paid** button that asks how it was
paid and records who took it. The **To collect** total is counted apart from
**Booked**, so the day sheet never implies money is in the till that is not.
Scanning a rider's QR still checks them in, and the bot prints a loud
**⚠ COLLECT R550 …** line on the way through — the gate is for the waiver, not
the money, so it lets them in and tells you.

The customer is told four times before they can forget: a card above the
final button on `/book`, the confirmation email, their ticket page, and
`/account`.

### Switching it to a real provider

One line, once the account is live and its secrets are set:

```toml
PAYMENT_PROVIDER = "yoco"    # or "stripe"
```

Nothing else changes. Bookings taken while `arrival` was live keep
`payment_method = 'arrival'` and are unaffected. Section 1a is the Yoco key
problem, which is what blocks that switch today.

## 1a. Yoco — the one that is actually broken

`YOCO_SECRET_KEY` is set but **rejected**. A live checkout returns:

```
yoco checkout 401: { "path": "/checkouts", "status": 401, "error": "Unauthorized" }
```

The code sends `Authorization: Bearer ${YOCO_SECRET_KEY}` to
`https://payments.yoco.com/api/checkouts`, which is what Yoco documents. So the
request shape is right and the key value is wrong — almost certainly a **public**
key (`pk_…`) where a **secret** key (`sk_…`) belongs.

1. Sign in at <https://portal.yoco.com>.
2. **Sell → Payment gateway → API keys** (older accounts: Settings → API keys).
3. Copy the key labelled **Secret key**. It starts `sk_test_` or `sk_live_`.
   The one starting `pk_` is the public key and will keep returning 401.
4. Set it:

   ```
   npx wrangler secret put YOCO_SECRET_KEY
   ```

5. Register the webhook so a paid booking comes back and confirms. Yoco needs
   the URL:

   ```
   https://theropes.co.za/api/webhooks/payment
   ```

   Copy the signing secret it gives you and set it:

   ```
   npx wrangler secret put YOCO_WEBHOOK_SECRET
   ```

   Without this the customer pays, Yoco redirects them back, and the booking
   sits on `awaiting_payment` until the hold lapses. The money is taken and the
   seat is released — the worst of both.

**Test with `sk_test_` first.** A test booking goes all the way through without
moving real money. Swap to `sk_live_` when you are happy.

> Nothing else needs changing to switch to Stripe later. `PAYMENT_PROVIDER` in
> `wrangler.toml` is the only line, and both adapters are already written.

---

## 2. Resend — mail

`theropes.co.za` was added to the Resend account `tyronzn` on 2026-12-27,
region **Ireland (eu-west-1)** — the closest Resend offers to KZN. Click and
open tracking are **off** and should stay off: click tracking rewrites every
link through a tracking domain, which would mangle the per-rider ticket links.

### 2a. The DNS records

They are waiting at **Resend → Domains → theropes.co.za**. Four records, all on
subdomains, so none of them touch your existing mail or the website:

| Type | Name | What it is |
|---|---|---|
| TXT | `resend._domainkey` | DKIM — signs your mail so it is not forged |
| CNAME | `rsend` | SPF / return path |
| CNAME | `send` | SPF / return path |
| TXT | `_dmarc` | `v=DMARC1; p=none;` — monitoring only, changes nothing |

**Use the copy button on each row.** The DKIM value is a ~216-character public
key and retyping it is how an afternoon disappears.

Two things to get right in Cloudflare:

- **Proxy status must be DNS only** (grey cloud) on both CNAMEs. Orange-cloud
  them and mail stops. Resend's own table says `DNS Only` for exactly this
  reason.
- **If a `_dmarc` record already exists, do not add a second one.** Two DMARC
  records is the same as none. Leave the existing one alone.

Resend's **Go to Cloudflare** button opens the right zone. There is also an
*Auto configure* option that signs into Cloudflare and writes the records for
you — it needs an OAuth grant over your DNS, which is your call to give.

Then press **I've already added the records**. Verification is usually minutes.

### 2b. The key

Once the domain shows **Verified**:

1. **Resend → API keys → Create API key**.
2. Permission **Sending access**, domain `theropes.co.za`. It does not need
   full access.
3. Copy it — Resend shows it once — and set it:

   ```
   npx wrangler secret put RESEND_API_KEY
   ```

Mail goes out as `The Ropes <bookings@theropes.co.za>` (`src/email.js`). If you
want a different address, change it there; it must stay on the verified domain.

**What this unblocks.** Right now `send()` returns `false` and
`/api/account/login-link` answers **503** on purpose — a sign-in link that
vanishes is a locked door with no error on it. With the key set:

- customers can sign in to `/account`
- booking confirmations arrive, carrying one ticket link per rider
- riders can reach their check-in QR at all

Until then the check-in gate works but you cannot hand anyone their ticket.

---

## 3. The indemnity — signed here, no provider to set up

**There is nothing to buy and no secret to set.** This section used to be the
longest in this file: seven secrets, an RSA key pair, a JWT consent grant, a
template with six tabs, and an HMAC webhook. All of it is gone.

DocuSign was dropped on 2026-12-29 after the arithmetic: one envelope per
rider, four riders a slot, nine slots a day, six days a week. Even at a tenth
of capacity that is well over a thousand envelopes a year, and DocuSign's
cheapest API tier is $50/month for **40 a month**. The next tier is roughly
$3,600 a year for 1,200.

The decisive part was legal, not financial. An **advanced electronic
signature** under ECTA s13(1) has to come from a provider accredited by the
South African Accreditation Authority — in practice LAWtrust or the Post
Office. DocuSign is not accredited here, so a DocuSign signature on this
waiver is an **ordinary electronic signature**: the same legal class as the
one the site now produces itself. The money bought presentation, not validity.

### How it works

A rider signs at **`/sign?t=<their check-in token>`** — the same token as
their ticket, so one link in the confirmation email reaches both. The page
makes them read the risk notice, scroll the full form, type their name and
draw a signature; an under-18 gets a second block for a parent or guardian,
who also gives their relationship.

`src/signing.js` records it, `src/waiver.js` reads and hashes the wording from
`public/waiver.html`, and the check-in gate is unchanged — it still refuses
anyone whose `indemnity_status` is not `signed`.

### What is recorded, and why

| Field | Why it is there |
|---|---|
| typed name, drawn signature | the mark itself |
| rider name, DOB, booking, email, phone | identifies the signer (ECTA s15(3)) |
| IP address, user agent | identifies the device it came from |
| timestamp | when |
| **waiver version + SHA-256 of the exact clause text** | proves *which wording* was agreed |
| the declaration, verbatim | what they actually agreed to, not a reference to it |
| acknowledgement flag | the CPA s49 notice was shown and ticked |
| `row_hash` over all of the above | a later edit is detectable, not silent |

The hash covers the clause **text**, not the page markup, so restyling the
waiver does not invalidate every signature already taken while changing a
single word does. That property was tested both ways.

### Checking the records

```
node scripts/verify-signatures.mjs            # local
node scripts/verify-signatures.mjs --remote   # production
node scripts/verify-signatures.mjs --booking TR-12345
```

It recomputes every `row_hash` and names any row that no longer matches. Exit
code 1 if anything failed, so it can be run on a schedule. **Keep this script
with any export of the data** — it does not need the Worker, which is the
situation that matters in a claim years from now.

### The archive bucket

Every signature is also written once to the R2 bucket **`theropes-waivers`**
(binding `WAIVERS`), and never rewritten. D1 stays canonical; this is
redundancy against the risk that actually matters over the nine years a
12-year-old's waiver has to be kept — a lost database, a closed account, a
mistaken delete. It is deliberately **not** the gallery bucket, which is
served to the public at `/media/<key>`.

If the binding is ever missing, signing still works and logs
`waiver_archive_skipped` against the booking. A backup nobody knows is missing
is worse than no backup.

### Paper fallback

`docs/the-ropes-waiver.pdf` is still `public/waiver.html` printed, and the
print-only panel at the foot of that page is still a signable form. Use it for
a flat battery or a walk-up. **A form signed on paper does not reach the
signature table by itself** — and until it does, the check-in gate refuses
that rider, which is the gate working, not a bug.

Staff record it from the **day sheet**: the rider's line carries a *Paper
form* button, which asks for the name as signed, the guardian for an under-18,
the version printed on the sheet, where it was filed, and the photographs
tick. It writes a real signature row — not a flag — so the record is retained,
archived and verified like any other, and the rider goes to *signed* and can
be checked in.

Two things it will refuse, both on purpose:

- **A sheet from an old printing.** The version typed in must match the
  current form. We hold the text of today's wording and can hash it; we do not
  hold the text of an old printing, and filing one under today's hash would
  put a signature against words the signer never saw. Reprint the stack.
- **A rider who already has a signature**, however it was taken. Nothing is
  overwritten; the record is append-only.

It is recorded as `medium = 'paper'` against the name of the staff member who
filed it, everywhere it is shown — the day sheet, the verifier, the event log.
A paper record is a named person attesting that they saw a signed sheet, which
is weaker than a mark drawn on the rider's own device, and nothing in this
project pretends otherwise.

#### Photograph the sheet

The panel has a **Photo of the sheet** field, which opens the back camera on a
phone. Use it. Without a photo the record is the attestation and nothing else,
and if the folder is lost the park has a staff member's word; with one, the
actual signature is in the record and the day sheet shows *see sheet* beside
that rider.

The photo goes in the private **`theropes-waivers`** bucket — never the
gallery bucket, which is served to anyone at `/media/<key>`. It is read back
only through the admin session gate, uncached, and a rider's own ticket link
cannot reach it either; that link is forwardable.

The Worker takes a **SHA-256 of the bytes it stored** and writes it into the
signature row, whose own `row_hash` covers it. So the row pins which image was
filed, and swapping the object in the bucket afterwards is detectable:

```powershell
node scripts/verify-signatures.mjs --remote --photos
```

That pulls each filed sheet and checks it against its digest. Without
`--photos` the run only checks the rows, which is faster and what you want on
a schedule.

**Keep the paper too.** The photo is a copy; the sheet is the original, and it
is the one a court would ask for. When a record is purged, the photo goes with
it automatically — the sheet in the folder does not.

The printed panel carries the **form version**, read from the same
`<meta name="waiver-version">` that `src/waiver.js` hashes, so a sheet signed
months ago can still be matched to a wording. It also carries the **optional
photographs and video tick**, because clause 2.3 names a separate choice and a
form that names a choice it does not offer is worse than one that never
mentions it. Both boxes left blank means nobody asked — the same as the `NULL`
a `rider` row starts with, and not the same as a no.

#### Reprinting it

Whenever a clause changes, reprint. The panel lives **outside** the
`waiver:begin`/`waiver:end` markers, so changing the panel alone does not move
the document hash and does not invalidate signatures already taken; changing a
clause does, which is the point.

Serve `public/` and print it headlessly — no print dialog, no manual page
setup, and the `@page` A4 size and margins come from the page's own CSS:

```powershell
python -m http.server 8899 --bind 127.0.0.1 --directory public
```

```powershell
& "C:\Program Files\Google\Chrome\Application\chrome.exe" --headless=new --disable-gpu --disable-http-cache --no-pdf-header-footer --virtual-time-budget=8000 --print-to-pdf="docs\the-ropes-waiver.pdf" "http://127.0.0.1:8899/waiver.html"
```

`--disable-http-cache` matters: without it Chrome will happily reprint the
copy it already had and the file size will not even change. Check the last
page shows the version you expect before committing.

By hand instead: open `/waiver`, Ctrl+P, destination **Save as PDF**, paper
**A4**, margins **Default**, and **Headers and footers off** — the page sets
its own margins and a browser header would print a URL across the form.

### What is still worth an attorney's hour

Two things the code cannot fix, both independent of how the form is signed:

1. **A parent cannot waive a minor's own claim.** The guardian block binds the
   guardian. A rider who was 12 can still sue in their own name after turning
   18. The park takes riders from 12.
2. **CPA s51 voids any term excluding liability for gross negligence**, and
   **s49** requires the indemnity to be brought conspicuously to the
   consumer's attention. The signing page does the s49 part properly; whether
   the *wording* survives s48/s51 is a lawyer's question.

## 4. Instagram feed (optional)

This one is optional — the gallery works without it, and nothing else on the
site depends on it.

**The API the project originally planned for no longer exists.** Meta shut the
Instagram Basic Display API down on **4 December 2024** and did not replace it
for consumer apps. What follows uses the *Instagram API with Instagram Login*,
which has one hard requirement:

> **@theropes.co must be a professional account** — Business or Creator. A
> personal account cannot be read by any Instagram API at all. Switch it in the
> Instagram app: Settings → Account type and tools → Switch to professional
> account. It is free and nothing about the public profile changes.

### Make the app

1. Go to <https://developers.facebook.com/apps> and **Create app**.
2. Use case: **Other** → type **Business**.
3. In the app, add the product **Instagram** → *Set up*, and choose
   **API setup with Instagram login**.
4. Under **Business login settings**, set the **Redirect URI** to exactly:

   ```
   https://theropes.co.za/api/admin/instagram/callback
   ```

   The admin view's **Instagram** tab prints this same string — copy it from
   there rather than typing it. A trailing slash or `http` instead of `https`
   makes the callback fail with a mismatch error and nothing else.
5. Note the **Instagram app ID** and **Instagram app secret** from that page.
   These are *not* the Facebook app id and secret at the top of the dashboard;
   taking the wrong pair is the usual mistake.

### Set the two secrets

```
npx wrangler secret put IG_APP_ID
npx wrangler secret put IG_APP_SECRET
```

These two do not rotate. The *access* token does — every 60 days — which is
why it is kept in D1 and not as a secret: a Worker secret cannot be read back
or updated from code.

### Connect

**/admin → Instagram → Connect Instagram.** A tab opens, Instagram asks you to
allow it, and it comes back saying connected. Press **Refresh now** and the tab
should show a post count. The feed then appears under *See it all on Instagram*
on `/gallery`.

While the app is in development mode only accounts listed as testers in the
Meta app can be read, which is fine — it is your own account. You only need App
Review if you ever want to read someone else's.

### What runs by itself afterwards

- The feed refreshes **hourly**, lazily: the first visitor after the hour
  triggers it behind the response, so nobody waits on Instagram.
- The token is renewed on the **daily 03:15 cron**, once it is over a day old
  and within 10 days of expiry. Each renewal buys another 60 days.
- If the token ever does lapse — the park goes quiet for two months — the
  Instagram tab says so and **Connect** again fixes it. The gallery photos are
  unaffected either way.

## 5. Search and analytics — done, with one thing to watch

All of this is already set up. It is written down because the DNS record
must not be deleted and one clause on `/legal` depends on two settings.

**Google Search Console** — domain property `theropes.co.za`, verified by
DNS on 2026-12-28. Verification is this TXT record on the zone root:

```
TXT  @  google-site-verification=fNjyloOJo_M8WCQiTiM-zRiGcMfs54X7z2JfKHMmoFU
```

**Do not delete it.** Google re-checks periodically and removing it
un-verifies the property.

The manual TXT route was chosen on purpose. Google offered to verify
automatically by having you authorise it against the Cloudflare account,
which would have given Google standing API access to the DNS. A TXT record
proves the same thing and grants nothing.

`https://theropes.co.za/sitemap.xml` is submitted. It read **"Couldn't
fetch"** immediately after submission, which was a false alarm: the file
returns 200 as `application/xml`, parses, lists nine URLs, and fetches
fine under a Googlebot user agent, while "Last read" was still empty — the
status is pessimistic until Google's first read. A live URL inspection of
the homepage returned **"URL is available to Google"**, and indexing was
requested. If it still says "Couldn't fetch" days later, that is real;
check Cloudflare's bot settings first.

**Google Analytics** — property `theropes.co.za` (`p571873827`, *Kiff
Analytics* account), stream *The Ropes website*, measurement ID
`G-Z5C9FS64XF`, set in `public/nav.js`.

**Cloudflare Web Analytics** is also running and is deliberately *not* in
the code: the zone is on Automatic setup so the edge injects the beacon
itself. Adding it to `nav.js` would double every visit.

> A trap: checking for the beacon with a plain `curl` finds nothing,
> because the edge only injects for requests that look like a browser.
> Send an `Accept` and `User-Agent` header, or read the dashboard.

**The clause at `/legal#data` depends on two settings.** It says Google's
advertising features are not switched on. That is true because **Google
signals is off** (Analytics → Admin → Data collection) and **no Google Ads
account is linked** — not because of the flags in `nav.js`, which do not
work: the hit still goes out with `npa=0` whichever way they are set.
Switch either setting on and that clause must change with it.

## 6. The park's own mailbox — `tyron@theropes.co.za`

Set up 2026-12-29 with **Cloudflare Email Routing**, which is free and needs no
mailbox: it forwards to an address you already read.

Why it exists: DocuSign's signup was refused on a personal address, and more
importantly a **production Go-Live request from a generic domain (gmail,
outlook) gets declined**. Building the whole template on a personal address and
finding that out at the end is the expensive way round. An address on the park's
own domain avoids it.

It is also simply useful — `bookings@`, `info@` and the rest are now one routing
rule each.

### What was added to the zone

| Type | Name | Value |
|---|---|---|
| MX | `theropes.co.za` | `route1/2/3.mx.cloudflare.net` (94 / 33 / 13) |
| TXT | `theropes.co.za` | `v=spf1 include:_spf.mx.cloudflare.net ~all` |
| TXT | `cf2024-1._domainkey` | Cloudflare's DKIM key |

The records are **locked** by Email Routing — the DNS tab will not let you edit
them while routing is on.

### Why this did not break Resend

The site sends **from `bookings@theropes.co.za`**, the root domain, so a new root
SPF record is exactly the kind of change that quietly ruins deliverability.

It does not here, because Resend's Return-Path is on the **`send.theropes.co.za`
subdomain**, which keeps its own MX and SPF. SPF is evaluated against the
envelope sender, not the `From:` header, so the root record never enters into it;
DMARC still aligns on the `resend._domainkey` DKIM signature. `send.`,
`resend._domainkey` and `_dmarc` were all confirmed untouched afterwards, and a
real sign-in link was sent through the live site and accepted — the endpoint
answers 503 when Resend fails, so a 200 is proof and not a guess.

The root also still carries the **Search Console verification TXT** (section 5).
Email Routing added to it rather than replacing it. Do not delete it.

### The one step that cannot be automated

A destination address must be **verified by its owner** before any rule can use
it: Cloudflare emails a link and the rule form refuses with *"No verified
destination addresses found"* until it is clicked.

So: click the link in the Cloudflare mail that arrived at the destination, then
add the rule — **Routing rules → Create routing rule**, pattern `tyron`, domain
`theropes.co.za`, action *Send to an email*, destination the verified address.

The **catch-all is deliberately left disabled**. Enabling it would forward mail
addressed to anything at all on the domain, including the spam that follows a
domain being published.

## Once all three are in

Run a real booking end to end and watch it:

```
npx wrangler tail
```

What should happen: checkout opens → payment → webhook → booking `confirmed` →
one indemnity per rider → confirmation email with a ticket link each. Sign one,
then scan that rider's QR from your staff Telegram chat. It should say
**CHECKED IN**. Scan the unsigned one and it should refuse.

Two things that are deliberately still off:

- `RETENTION_DRY_RUN = "true"` in `wrangler.toml`. Read the admin **Retention**
  tab before you ever set it to `"false"`; it deletes customer data for real.
- Refunds are not automated anywhere. `/legal#cancellations` is a promise you
  keep by hand.
