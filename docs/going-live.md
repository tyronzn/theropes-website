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

**Templates → New template.** Upload the waiver PDF from
`~/Downloads/The Ropes/`.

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

### 3d. Set the six values

```
npx wrangler secret put DOCUSIGN_INTEGRATION_KEY
npx wrangler secret put DOCUSIGN_USER_ID
npx wrangler secret put DOCUSIGN_ACCOUNT_ID
npx wrangler secret put DOCUSIGN_PRIVATE_KEY
npx wrangler secret put DOCUSIGN_TEMPLATE_ID
npx wrangler secret put DOCUSIGN_BASE_URI
```

`DOCUSIGN_BASE_URI` is `https://demo.docusign.net` while you are testing and
`https://xxx.docusign.net` once live — the exact host is on the Apps and Keys
page. The code picks the matching auth host from it automatically, so there is
no separate demo switch to remember.

### 3e. The Connect webhook

The envelope asks for its own notifications, so there is nothing to configure
in the DocuSign console for this to work. Signed and declined events land at:

```
https://theropes.co.za/api/webhooks/docusign
```

That is what moves a rider from `sent` to `signed`, which is what the check-in
gate reads.

### 3f. Retention — the bit the console owns

Signed PDFs live with DocuSign, not in D1. Deleting a booking row here does
**not** delete the envelope over there, and `/legal#data` promises both. The
retention report says so whenever a row that is due still has an envelope.
Set a matching retention rule in the DocuSign console: three years, except an
indemnity signed for an under-18, which is kept until that rider turns 21.

---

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
