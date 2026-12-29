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

## 1. Yoco — the one that is actually broken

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

## 3. DocuSign — the indemnity

The longest of the three, and six values rather than one. Nothing rides on it
being quick: the check-in gate refuses an unsigned rider by default, so a
delay here is a park that cannot check anyone in, not a park letting unsigned
people onto the water.

Do all of it in the **demo** environment first
(<https://developers.docusign.com>). Demo envelopes are free and real ones are
not.

### 3a. Build the template

**Templates → New template.** Upload **`docs/the-ropes-waiver.pdf`**.

That file is generated from `public/waiver.html`, the one web home of the
waiver, so the signed form and the published page carry the same words and
cannot drift apart. It is five pages: the risk notice, clauses 1 to 6, the
parent/guardian consent, and a final signing page with the six fields below
and both signature blocks. **Clause 4's under-the-influence declaration is
already in it** — that was the outstanding amendment.

To rebuild it after editing the waiver page, serve the site and print the
page to PDF:

```powershell
npx wrangler dev --port 8808 --local
```

```powershell
& "C:\Program Files\Google\Chrome\Application\chrome.exe" --headless --disable-gpu --no-pdf-header-footer --virtual-time-budget=12000 --print-to-pdf="$PWD\docs\the-ropes-waiver.pdf" "http://127.0.0.1:8808/waiver"
```

The `@media print` block in `public/waiver.html` is what turns the dark site
page into a black-on-white A4 form; the signing page exists only in print.

Two signing roles, named exactly:

- `Participant`
- `ParentGuardian`

Six text tabs, labelled exactly — the code fills these by label, so a typo
means an empty field on a signed indemnity:

```
booking_ref        session_slot       riders
phone              dob                emergency_contact
```

One envelope goes out **per rider**, so `dob` and `emergency_contact` carry
that rider's own values while `riders` is the size of the party. A rider under
18 gets the `ParentGuardian` signer added automatically from their own `minor`
flag.

> `docs/waiver-amendment-2026-12-27.md` holds clause 4's under-the-influence
> wording, which is on the website but **not yet in the PDF**. Fold it in
> before you upload, and delete that file afterwards. No clause is renumbered,
> so 5, 6 and the guardian block still match already-signed forms and no new
> tab is needed.

Copy the **Template ID** from the template's own page.

### 3b. The app and the key pair

**Settings → Apps and Keys.**

1. **Add App and Integration Key.** Copy the **Integration Key** (a GUID).
2. Under **Authentication**, choose the **JWT** flow.
3. **Generate RSA** key pair. Copy the **private** key — DocuSign shows it once.
   Keep the `-----BEGIN RSA PRIVATE KEY-----` header and footer: the code
   strips them itself (`pemToPkcs8`).
4. Add a redirect URI. It is never used by the JWT flow but the form demands
   one: `https://theropes.co.za/`
5. On the same page, copy your **User ID** (the API Username GUID — *not* your
   email) and your **API Account ID**.

### 3c. Grant consent — easy to miss

JWT impersonation fails with `consent_required` until you approve it once, by
hand, in a browser. Open this with your integration key substituted in:

```
https://account-d.docusign.com/oauth/auth?response_type=code
  &scope=signature%20impersonation
  &client_id=YOUR_INTEGRATION_KEY
  &redirect_uri=https://theropes.co.za/
```

Sign in, approve. The redirect will land on a page that does nothing — that is
fine, the consent is recorded. For production, the same URL on
`account.docusign.com`.

### 3d. Set the seven values

```
npx wrangler secret put DOCUSIGN_INTEGRATION_KEY
npx wrangler secret put DOCUSIGN_USER_ID
npx wrangler secret put DOCUSIGN_ACCOUNT_ID
npx wrangler secret put DOCUSIGN_PRIVATE_KEY
npx wrangler secret put DOCUSIGN_TEMPLATE_ID
npx wrangler secret put DOCUSIGN_BASE_URI
npx wrangler secret put DOCUSIGN_WEBHOOK_SECRET
```

`DOCUSIGN_WEBHOOK_SECRET` is yours to invent — a long random string. Generate
one and keep it to paste into the DocuSign console in 3e:

```powershell
python -c "import secrets; print(secrets.token_urlsafe(32))"
```

`DOCUSIGN_BASE_URI` is `https://demo.docusign.net` while you are testing and
`https://xxx.docusign.net` once live — the exact host is on the Apps and Keys
page. The code picks the matching auth host from it automatically, so there is
no separate demo switch to remember.

### 3e. The Connect webhook — and it must be signed

Signed and declined events land at:

```
https://theropes.co.za/api/webhooks/docusign
```

That is what moves a rider from `sent` to `signed`, and `signed` is the only
thing the check-in gate will accept. So this route decides who gets on the
water, and **it refuses anything it cannot verify.**

In the DocuSign console, under **Settings → Connect**, add an **HMAC key**
whose value is the same string you set as `DOCUSIGN_WEBHOOK_SECRET`.

There is no Connect *configuration* to create: this app asks for its own
notifications per envelope (`eventNotification` on the envelope create call),
not through an account-level Connect configuration. The HMAC **secret** is
still account-level, which is why it is set on that screen. The envelope asks
for the signature with `includeHMAC: 'true'`, which `src/docusign.js` sends on
every envelope — DocuSign does not document what that flag defaults to for a
per-envelope notification, so it is set explicitly rather than assumed.

Both halves are needed: the account must have an HMAC key, and the envelope
must ask for it. One without the other means unsigned deliveries.

> This **fails closed, including when the secret is unset.** Until both sides
> have the key, every delivery is refused with 403 and logged as
> `indemnity_webhook_refused` with the reason. If riders stay `sent` after
> they have plainly signed, look there first — the two keys do not match, or
> HMAC is not switched on.
>
> The reason it fails closed rather than open: without a signature check,
> anyone who can post JSON to that URL can mark any rider as signed, and the
> gate would then wave through somebody who has signed nothing. A refused
> delivery costs a re-send; a forged one costs the indemnity.

### 3f. Retention — the bit the console owns

Signed PDFs live with DocuSign, not in D1. Deleting a booking row here does
**not** delete the envelope over there, and `/legal#data` promises both. The
retention report says so whenever a row that is due still has an envelope.
Set a matching retention rule in the DocuSign console: three years, except an
indemnity signed for an under-18, which is kept until that rider turns 21.

---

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
