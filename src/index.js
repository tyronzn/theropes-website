import { Slot } from './slot.js';
import { provider } from './payments/index.js';
import { signView, submitSignature, setMarketing } from './signing.js';
import { noticeDoc } from './waiver.js';
import { newToken, qrSvg, checkinLink, ticket as readTicket } from './checkin.js';
import { send, confirmationHtml } from './email.js';
import { handleAccount, verifyLink, sweepAccountTokens } from './account.js';
import { handleTelegramWebhook, notifyAdmins, sweepInvites } from './telegram.js';
import { handleAdmin } from './admin.js';
import { purge } from './retention.js';
import { publicGallery, serveMedia } from './gallery.js';
import { publicFeed as igFeed, refreshToken as igRefreshToken, refreshFeed as igRefreshFeed } from './instagram.js';

export { Slot };

const json = (data, status = 200) => Response.json(data, { status });
const now = () => new Date().toISOString();
const slotKey = (date, hour) => `${date}T${String(hour).padStart(2, '0')}`;
const ref = () => 'TR-' + Math.floor(10000 + Math.random() * 89999);

const slotStub = (env, key) => env.SLOT.get(env.SLOT.idFromName(key));
const askSlot = (env, key, body) =>
  slotStub(env, key).fetch('https://slot/', { method: 'POST', body: JSON.stringify(body) });

async function log(env, bookingId, kind, detail) {
  await env.DB.prepare('INSERT INTO event_log (booking_id,kind,detail,created_at) VALUES (?,?,?,?)')
    .bind(bookingId, kind, detail ? JSON.stringify(detail) : null, now()).run();
}

/* Age is reckoned on the day they ride, not the day they book: someone who
   turns 12 next week is 12 for next week's slot. Both numbers are published
   at /legal#whocanride and /legal#minors — change them together. */
const MIN_RIDER_AGE = 12;
const ADULT_AGE = 18;

/** Whole years old on `onDate`, or null if the date of birth is unusable. */
function ageOn(dob, onDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dob || ''))) return null;
  const b = new Date(dob + 'T00:00:00Z'), d = new Date(onDate + 'T00:00:00Z');
  if (isNaN(b.getTime()) || isNaN(d.getTime()) || b > d) return null;
  let age = d.getUTCFullYear() - b.getUTCFullYear();
  const m = d.getUTCMonth() - b.getUTCMonth();
  if (m < 0 || (m === 0 && d.getUTCDate() < b.getUTCDate())) age--;
  return age;
}

function isOpen(env, date) {
  const d = new Date(`${date}T12:00:00Z`);
  return d.getUTCDay() !== Number(env.CLOSED_WEEKDAY || 1);
}

/* ------------------------------------------------------------------ routes */

/**
 * The public booking page shows two prices. The Home Towers guest bands are
 * real, bookable and still need group approval — they are simply not on the
 * cards, and come back for anyone who arrives with ?group=home-towers.
 *
 * That link is not a security control and is not meant to be one: a Home
 * Towers guest booking lands in `awaiting_approval` and is approved by a
 * human in the group, so guessing the URL buys nothing but a declined
 * booking and a refund. Internal member bands are never returned here.
 */
async function getRates(env, url) {
  const group = (url?.searchParams.get('group') || '').toLowerCase();
  const sql = group === 'home-towers'
    ? 'SELECT id,label,cents,needs_approval,minors_only FROM rate WHERE public=1 ORDER BY listed DESC, sort'
    : 'SELECT id,label,cents,needs_approval,minors_only FROM rate WHERE listed=1 ORDER BY sort';
  const { results } = await env.DB.prepare(sql).all();
  // Whether the money moves online or at the desk. The booking page needs it
  // to label its own button honestly; it is a fact about timing, not about
  // which provider is live, which stays inside src/payments.
  let payAtPark = false;
  try { payAtPark = provider(env).collectsOnline === false; } catch { /* misconfigured: assume online */ }

  return json({
    rates: results,
    group: group === 'home-towers' ? 'home-towers' : null,
    payAtPark,
  });
}

async function getAvailability(env, url) {
  const date = url.searchParams.get('date');
  if (!date) return json({ error: 'date required' }, 400);

  const closed = await env.DB.prepare('SELECT day FROM closure WHERE day=?').bind(date).first();
  if (closed || !isOpen(env, date)) return json({ date, open: false, slots: [] });

  const open = Number(env.OPEN_HOUR || 8), last = Number(env.LAST_SLOT_HOUR || 16);
  const hours = Array.from({ length: last - open + 1 }, (_, i) => open + i);
  const slots = await Promise.all(hours.map(async hour => {
    const r = await askSlot(env, slotKey(date, hour), { action: 'free' });
    const { free, capacity } = await r.json();
    return { hour, label: `${String(hour).padStart(2, '0')}:00`, free, capacity };
  }));
  return json({ date, open: true, slots });
}

async function createBooking(env, request) {
  const b = await request.json();
  const need = ['date', 'hour', 'rateId', 'riders', 'name', 'email', 'phone'];
  for (const k of need) if (!b[k]) return json({ error: `${k} required` }, 400);

  // CPA s49 wants the risk notice in front of the consumer before they enter
  // the transaction. Until now it was only shown on the signing page, which a
  // rider reaches AFTER paying, so the money moved before they were told what
  // they were taking on. The booking is refused without the acknowledgement,
  // and the exact words they were shown are recorded on the row.
  if (b.noticeAck !== true) return json({ error: 'risk notice not acknowledged' }, 400);
  const notice = await noticeDoc();

  const rate = await env.DB.prepare('SELECT * FROM rate WHERE id=?').bind(b.rateId).first();
  if (!rate) return json({ error: 'unknown rate' }, 400);
  if (!isOpen(env, b.date)) return json({ error: 'park closed that day' }, 400);

  // One entry per rider, not a count. A count with a single date of birth let
  // four people ride on one twelve-year-old's details and one waiver; every
  // rider is now named, aged and signed for in their own right.
  if (!Array.isArray(b.riders) || !b.riders.length) {
    return json({ error: 'riders must be a list with one entry per rider' }, 400);
  }
  const capacity = Number(env.SLOT_CAPACITY || 4);
  if (b.riders.length > capacity) {
    return json({ error: 'too many riders for one slot', capacity }, 400);
  }

  // Every age is reckoned on the day they ride, and every check runs before
  // the Slot hold, so a refused booking never locks a seat.
  const people = [];
  for (let i = 0; i < b.riders.length; i++) {
    const r = b.riders[i] || {};
    const at = { rider: i + 1 };
    const name = String(r.name || '').trim();
    if (!name) return json({ error: 'each rider needs a name', ...at }, 400);

    const age = ageOn(r.dob, b.date);
    if (age === null) return json({ error: 'date of birth invalid', ...at, name }, 400);
    if (age < MIN_RIDER_AGE) {
      return json({ error: 'under minimum age', ...at, name, minimumAge: MIN_RIDER_AGE }, 400);
    }
    people.push({
      name, dob: r.dob, minor: age < ADULT_AGE ? 1 : 0,
      emergency: String(r.emergency || b.emergency || '').trim() || null,
    });
  }

  // An under-18 rate is published as under-18 only (/legal#rates) and is
  // charged per rider, so it needs every rider on the booking to be under 18.
  // Driven by the rate's own flag, so a new band is data, not another branch.
  if (rate.minors_only) {
    const grown = people.find(p => !p.minor);
    if (grown) {
      return json({ error: 'that rate is under 18 only', name: grown.name, adultAge: ADULT_AGE }, 400);
    }
  }

  const riders = people.length;
  const isMinor = people.some(p => p.minor);          // any minor: a parent must be at the park
  const boards = Math.max(0, Math.min(riders, Number(b.boards || 0)));
  const passes = Math.max(0, Number(b.dayPasses || 0));
  const member = b.rateId.startsWith('ht_member');
  const amount = rate.cents * riders + (member ? 0 : boards * 5000) + passes * 5000;

  const id = ref();
  const key = slotKey(b.date, b.hour);

  const held = await askSlot(env, key, { action: 'hold', bookingId: id, riders });
  if (!held.ok) return json({ error: 'slot full', ...(await held.json()) }, 409);
  const { holdExpires } = await held.json();

  const booking = {
    id, status: 'awaiting_payment', slot_key: key, slot_date: b.date, slot_hour: Number(b.hour),
    rate_id: b.rateId, riders, boards, day_passes: passes, amount_cents: amount,
    name: b.name, email: b.email, phone: b.phone, dob: people[0].dob,
    emergency: b.emergency || null, experience: b.experience || null, notes: b.notes || null,
    minor: isMinor ? 1 : 0, hold_expires_at: new Date(holdExpires).toISOString(),
    created_at: now(), updated_at: now(),
    notice_version: notice.version, notice_hash: notice.hash, notice_ack_at: now(),
    notice_ip: request.headers.get('CF-Connecting-IP') || null,
  };

  await env.DB.prepare(`INSERT INTO booking
    (id,status,slot_key,slot_date,slot_hour,rate_id,riders,boards,day_passes,amount_cents,
     name,email,phone,dob,emergency,experience,notes,minor,hold_expires_at,created_at,updated_at,
     notice_version,notice_hash,notice_ack_at,notice_ip)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(...Object.values(booking)).run();

  const stamp = now();
  await env.DB.batch(people.map((p, i) => env.DB.prepare(
    `INSERT INTO rider (id,booking_id,position,name,dob,minor,emergency,checkin_token,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .bind(`${id}-r${i + 1}`, id, i + 1, p.name, p.dob, p.minor, p.emergency,
          newToken(), stamp, stamp)));

  await log(env, id, 'created',
    { rate: b.rateId, riders, amount, minors: people.filter(p => p.minor).length });

  // Free rate (female Home Towers members) skips checkout entirely.
  if (amount === 0) {
    await env.DB.prepare("UPDATE booking SET payment_method='online',paid_at=? WHERE id=?")
      .bind(now(), id).run();
    await finalise(env, id);
    return json({ bookingId: id, amount: 0, redirectUrl: `${env.PUBLIC_ORIGIN}/book?booked=${id}` });
  }

  const pay = provider(env);

  // Some providers take the money at the desk rather than online. The only
  // thing read here is WHEN the money moves, never which provider is live —
  // that stays inside src/payments. The booking settles now and the amount
  // stays outstanding until staff record it.
  if (pay.collectsOnline === false) {
    await env.DB.prepare("UPDATE booking SET payment_method='arrival',updated_at=? WHERE id=?")
      .bind(now(), id).run();
    await finalise(env, id);
    await log(env, id, 'pay_on_arrival', { amount });
    return json({
      bookingId: id, amount, dueOnArrival: amount,
      redirectUrl: `${env.PUBLIC_ORIGIN}/book?booked=${id}`,
    });
  }

  const checkout = await pay.createCheckout(env, {
    booking,
    // The booking widget, and showReturn() that reads these, live on /book.
    // The home page is a landing page and carries no booking JS.
    successUrl: `${env.PUBLIC_ORIGIN}/book?booked=${id}`,
    cancelUrl: `${env.PUBLIC_ORIGIN}/book?cancelled=${id}`,
  });
  await env.DB.prepare('UPDATE booking SET payment_provider=?,payment_ref=?,updated_at=? WHERE id=?')
    .bind(pay.name, checkout.ref, now(), id).run();

  return json({ bookingId: id, amount, redirectUrl: checkout.redirectUrl, holdExpires });
}

/** Payment cleared (or wasn't needed): confirm the seat, send the indemnity. */
async function finalise(env, bookingId) {
  const b = await env.DB.prepare('SELECT * FROM booking WHERE id=?').bind(bookingId).first();
  if (!b || ['confirmed', 'awaiting_approval'].includes(b.status)) return;

  const ok = await askSlot(env, b.slot_key, { action: 'confirm', bookingId, riders: b.riders });
  if (!ok.ok) { await log(env, bookingId, 'oversold', await ok.json()); return; }

  const rate = await env.DB.prepare('SELECT needs_approval FROM rate WHERE id=?').bind(b.rate_id).first();
  const status = rate?.needs_approval ? 'awaiting_approval' : 'confirmed';
  await env.DB.prepare('UPDATE booking SET status=?,hold_expires_at=NULL,updated_at=? WHERE id=?')
    .bind(status, now(), bookingId).run();
  await log(env, bookingId, status);

  // A Home Towers guest cannot ride until somebody says yes, so the people
  // who say yes should not have to go looking. Best effort: a bot that is
  // not set up, or is down, must never block a paid booking from settling.
  if (status === 'awaiting_approval') {
    try {
      await notifyAdmins(env,
        `New Home Towers guest booking to approve\n\n` +
        `${b.id} - ${b.slot_date} at ${String(b.slot_hour).padStart(2, '0')}:00\n` +
        `${b.riders} rider(s) - ${b.name} - ${b.phone}\n\n` +
        `/approve ${b.id}  or  /decline ${b.id}`);
    } catch (e) {
      await log(env, bookingId, 'telegram_notify_failed', { message: String(e) });
    }
  }

  // The waiver is signed in place now, on the rider's own device, from the
  // link below — src/signing.js owns that. There is no envelope to send and
  // nothing here can fail on its own, which is most of why it replaced
  // DocuSign. An unsigned rider is still stopped at check-in rather than
  // here, because the money is already taken and refunds are not automated.
  const riders = (await env.DB.prepare(
    `SELECT id,position,name,dob,minor,emergency,checkin_token,indemnity_status
       FROM rider WHERE booking_id=? ORDER BY position`)
    .bind(bookingId).all()).results || [];

  // Backfilled riders from before check-in existed have no token yet.
  for (const r of riders) {
    if (r.checkin_token) continue;
    r.checkin_token = newToken();
    await env.DB.prepare('UPDATE rider SET checkin_token=?,updated_at=? WHERE id=?')
      .bind(r.checkin_token, now(), r.id).run();
  }

  // One signing link and one ticket per rider. The same token serves both:
  // it reads a ticket and it opens that rider's own waiver, and it still
  // checks nobody in — only a bound staff chat does that.
  const tickets = riders.map(r => ({
    name: r.name, position: r.position,
    url: `${env.PUBLIC_ORIGIN}/ticket?t=${r.checkin_token}`,
    signUrl: `${env.PUBLIC_ORIGIN}/sign?t=${r.checkin_token}`,
    signed: r.indemnity_status === 'signed',
  }));

  // send() reports whether the mail actually left. A confirmation that
  // vanishes silently is a customer with no reference, no ticket and no way
  // to reach their waiver, and Resend's dashboard was the only witness — so
  // it is logged here.
  const delivered = await send(env, {
    to: b.email, subject: `The Ropes — booking ${b.id}`,
    html: confirmationHtml({ ...b, status }, tickets, env.PUBLIC_ORIGIN) });

  // `sent` means the rider has been told where to sign. If the mail never
  // left, that is not true, so the row stays at `none` — which the ticket
  // page and the admin day sheet both report as such, rather than showing a
  // rider waiting on an email nobody sent. That mistake is item 21.
  if (delivered) {
    await env.DB.prepare(
      `UPDATE rider SET indemnity_status='sent',updated_at=?
        WHERE booking_id=? AND indemnity_status='none'`).bind(now(), bookingId).run();
  }

  await log(env, bookingId, delivered ? 'confirmation_sent' : 'confirmation_failed',
            { to: b.email, riders: riders.length });
}

async function paymentWebhook(env, request) {
  const raw = await request.text();
  const pay = provider(env);
  if (!(await pay.verifyWebhook(env, request, raw))) return json({ error: 'bad signature' }, 401);
  const { paid, bookingId } = pay.parseEvent(JSON.parse(raw));
  if (paid && bookingId) {
    await env.DB.prepare(
      "UPDATE booking SET status='paid',payment_method='online',paid_at=?,updated_at=? WHERE id=? AND status='awaiting_payment'")
      .bind(now(), now(), bookingId).run();
    await log(env, bookingId, 'paid');
    await finalise(env, bookingId);
  }
  return json({ received: true });
}

/* ----------------------------------------------------------------- worker */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;

    if (p.startsWith('/api/')) {
      try {
        if (p === '/api/gallery' && request.method === 'GET') return await publicGallery(env);
        if (p === '/api/instagram' && request.method === 'GET') return await igFeed(env, ctx);
        if (p.startsWith('/api/admin/')) return await handleAdmin(env, request, url);
        if (p.startsWith('/api/account/') || p === '/api/me' || p.startsWith('/api/me/'))
          return await handleAccount(env, request, url);
        if (p === '/api/rates' && request.method === 'GET') return await getRates(env, url);
        // The booking page renders the risk notice from here rather than
        // carrying its own copy, so the words it shows and the words the
        // signing page shows cannot drift apart.
        if (p === '/api/notice' && request.method === 'GET') return json(await noticeDoc());
        if (p === '/api/availability' && request.method === 'GET') return await getAvailability(env, url);
        if (p === '/api/bookings' && request.method === 'POST') return await createBooking(env, request);
        // The waiver, signed in place. Same rider token as the ticket: it
        // opens that rider's own form and nobody else's, and it still checks
        // nobody in. See src/signing.js.
        if (p === '/api/sign' && request.method === 'GET')
          return await signView(env, url.searchParams.get('t'));
        if (p === '/api/sign' && request.method === 'POST')
          return await submitSignature(env, request, url.searchParams.get('t'));
        // Withdrawing has to be as easy as giving, or it was never consent.
        // Same token as the ticket, so there is no account to make first.
        if (p === '/api/marketing' && request.method === 'POST')
          return await setMarketing(env, request, url.searchParams.get('t'));

        if (p === '/api/ticket' && request.method === 'GET') {
          const t = await readTicket(env, url.searchParams.get('t'));
          return t ? json(t) : json({ error: 'no such ticket' }, 404);
        }
        if (p === '/api/ticket/qr' && request.method === 'GET') {
          const tok = url.searchParams.get('t') || '';
          const t = await readTicket(env, tok);
          if (!t) return new Response('no such ticket', { status: 404 });
          return new Response(qrSvg(t.link), {
            headers: {
              'Content-Type': 'image/svg+xml; charset=utf-8',
              // The token is the secret, so the picture of it must not be shared.
              'Cache-Control': 'private, max-age=600',
              'Referrer-Policy': 'no-referrer',
            },
          });
        }
        if (p === '/api/webhooks/payment' && request.method === 'POST') return await paymentWebhook(env, request);
        if (p === '/api/webhooks/telegram' && request.method === 'POST') return await handleTelegramWebhook(env, request);
        if (p.startsWith('/api/bookings/') && request.method === 'GET') {
          const b = await env.DB.prepare(
            'SELECT id,status,slot_date,slot_hour,riders,amount_cents,indemnity_status,'
            + 'payment_method,paid_at FROM booking WHERE id=?')
            .bind(p.split('/').pop()).first();
          return b ? json(b) : json({ error: 'not found' }, 404);
        }
        return json({ error: 'not found' }, 404);
      } catch (e) {
        console.error(e);                 // detail belongs in the logs, not the response
        return json({ error: 'server error' }, 500);
      }
    }

    // The sign-in link. Not an asset — it mints a session and redirects, so
    // the token never settles in the address bar or a browser history entry.
    if (p === '/account/verify') {
      try {
        return await verifyLink(env, request, url);
      } catch (e) {
        console.error(e);
        return Response.redirect(`${env.PUBLIC_ORIGIN || url.origin}/account?error=link`, 302);
      }
    }

    // /admin is the same asset as /admin.html; the data behind it is what is
    // gated, and it 404s outright when no ADMIN_PASSWORD is configured.
    if (p === '/admin' || p === '/admin/' || p === '/admin.html') {
      if (!env.ADMIN_PASSWORD) return new Response('Not found', { status: 404 });
      // Ask the asset binding for the canonical path: requesting /admin.html
      // would earn a 307 back to /admin and bounce between the two.
      return env.ASSETS.fetch(new Request(new URL('/admin', request.url), request));
    }

    // Gallery photos, straight out of R2. Above the asset fallthrough so a
    // key can never collide with a file in public/.
    if (p.startsWith('/media/')) {
      const key = decodeURIComponent(p.slice('/media/'.length));
      if (!key || key.includes('/')) return new Response('not found', { status: 404 });
      return serveMedia(env, request, key);
    }

    return env.ASSETS.fetch(request);
  },

  // Two schedules share this handler: the five-minute hold sweep, and a daily
  // retention pass. event.cron says which one fired.
  async scheduled(event, env, ctx) {
    if (event.cron === '15 1 * * *') {
      const r = await purge(env);
      console.log('retention', r.dryRun ? '(dry run)' : '(live)', JSON.stringify(r.counts));

      // The Instagram token dies after 60 days and cannot be revived once it
      // has, so this runs daily rather than close to the wire. Both are
      // wrapped: a social feed must never be able to break the purge job.
      try { console.log('ig token', JSON.stringify(await igRefreshToken(env))); }
      catch (e) { console.log('ig token failed', e.message); }
      try { console.log('ig feed', JSON.stringify(await igRefreshFeed(env))); }
      catch (e) { console.log('ig feed failed', e.message); }
      return;
    }

    // Lapsed sign-in links and sessions go the same way as lapsed holds.
    // Not a retention matter — pure housekeeping, so it runs dry-run or not.
    await sweepAccountTokens(env);
    await sweepInvites(env);

    const { results } = await env.DB.prepare(
      "SELECT id,slot_key,riders FROM booking WHERE status='awaiting_payment' AND hold_expires_at < ?")
      .bind(now()).all();
    for (const b of results) {
      await askSlot(env, b.slot_key, { action: 'release', bookingId: b.id });
      await env.DB.prepare("UPDATE booking SET status='expired',updated_at=? WHERE id=?")
        .bind(now(), b.id).run();
      await log(env, b.id, 'expired');
    }
  },
};
