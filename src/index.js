import { Slot } from './slot.js';
import { provider } from './payments/index.js';
import { sendIndemnity, parseConnectEvent } from './docusign.js';
import { send, confirmationHtml } from './email.js';
import { handleAccount, verifyLink, sweepAccountTokens } from './account.js';
import { handleTelegramWebhook, notifyAdmins, sweepInvites } from './telegram.js';
import { handleAdmin } from './admin.js';
import { purge } from './retention.js';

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

async function getRates(env) {
  const { results } = await env.DB
    .prepare('SELECT id,label,cents,needs_approval FROM rate WHERE public=1 ORDER BY sort').all();
  return json({ rates: results });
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
  const need = ['date', 'hour', 'rateId', 'riders', 'name', 'email', 'phone', 'dob'];
  for (const k of need) if (!b[k]) return json({ error: `${k} required` }, 400);

  const rate = await env.DB.prepare('SELECT * FROM rate WHERE id=?').bind(b.rateId).first();
  if (!rate) return json({ error: 'unknown rate' }, 400);
  if (!isOpen(env, b.date)) return json({ error: 'park closed that day' }, 400);

  // Checked here and not only in the form: the flag decides whether a parent
  // counter-signs the waiver and whether retention holds the record to 21,
  // so it is derived from the date of birth rather than taken on trust.
  const age = ageOn(b.dob, b.date);
  if (age === null) return json({ error: 'date of birth invalid' }, 400);
  if (age < MIN_RIDER_AGE) return json({ error: 'under minimum age', minimumAge: MIN_RIDER_AGE }, 400);
  const isMinor = age < ADULT_AGE;

  // The child rate is published as under-18 only (/legal#rates). Checked on
  // the lead rider's date of birth, which is the only one a booking carries —
  // see the note in CLAUDE.md about multi-rider bookings.
  if (b.rateId === 'ht_child_guest' && !isMinor) {
    return json({ error: 'child rate is under 18 only', adultAge: ADULT_AGE }, 400);
  }

  const riders = Math.max(1, Math.min(Number(env.SLOT_CAPACITY || 4), Number(b.riders)));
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
    name: b.name, email: b.email, phone: b.phone, dob: b.dob,
    emergency: b.emergency || null, experience: b.experience || null, notes: b.notes || null,
    minor: isMinor ? 1 : 0, hold_expires_at: new Date(holdExpires).toISOString(),
    created_at: now(), updated_at: now(),
  };

  await env.DB.prepare(`INSERT INTO booking
    (id,status,slot_key,slot_date,slot_hour,rate_id,riders,boards,day_passes,amount_cents,
     name,email,phone,dob,emergency,experience,notes,minor,hold_expires_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(...Object.values(booking)).run();
  await log(env, id, 'created', { rate: b.rateId, riders, amount });

  // Free rate (female Home Towers members) skips checkout entirely.
  if (amount === 0) {
    await finalise(env, id);
    return json({ bookingId: id, amount: 0, redirectUrl: `${env.PUBLIC_ORIGIN}/book?booked=${id}` });
  }

  const pay = provider(env);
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

  try {
    const envelopeId = await sendIndemnity(env, b);
    await env.DB.prepare('UPDATE booking SET envelope_id=?,indemnity_status=?,updated_at=? WHERE id=?')
      .bind(envelopeId, 'sent', now(), bookingId).run();
    await log(env, bookingId, 'indemnity_sent', { envelopeId });
  } catch (e) {
    await log(env, bookingId, 'indemnity_failed', { message: String(e) });
  }

  await send(env, { to: b.email, subject: `The Ropes — booking ${b.id}`, html: confirmationHtml({ ...b, status }) });
}

async function paymentWebhook(env, request) {
  const raw = await request.text();
  const pay = provider(env);
  if (!(await pay.verifyWebhook(env, request, raw))) return json({ error: 'bad signature' }, 401);
  const { paid, bookingId } = pay.parseEvent(JSON.parse(raw));
  if (paid && bookingId) {
    await env.DB.prepare("UPDATE booking SET status='paid',updated_at=? WHERE id=? AND status='awaiting_payment'")
      .bind(now(), bookingId).run();
    await log(env, bookingId, 'paid');
    await finalise(env, bookingId);
  }
  return json({ received: true });
}

async function docusignWebhook(env, request) {
  const body = await request.json();
  const { envelopeId, signed, declined } = parseConnectEvent(body);
  if (!envelopeId) return json({ received: true });
  const status = signed ? 'signed' : declined ? 'declined' : 'sent';
  await env.DB.prepare('UPDATE booking SET indemnity_status=?,updated_at=? WHERE envelope_id=?')
    .bind(status, now(), envelopeId).run();
  await log(env, null, `indemnity_${status}`, { envelopeId });
  return json({ received: true });
}

/* ----------------------------------------------------------------- worker */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;

    if (p.startsWith('/api/')) {
      try {
        if (p.startsWith('/api/admin/')) return await handleAdmin(env, request, url);
        if (p.startsWith('/api/account/') || p === '/api/me' || p.startsWith('/api/me/'))
          return await handleAccount(env, request, url);
        if (p === '/api/rates' && request.method === 'GET') return await getRates(env);
        if (p === '/api/availability' && request.method === 'GET') return await getAvailability(env, url);
        if (p === '/api/bookings' && request.method === 'POST') return await createBooking(env, request);
        if (p === '/api/webhooks/payment' && request.method === 'POST') return await paymentWebhook(env, request);
        if (p === '/api/webhooks/docusign' && request.method === 'POST') return await docusignWebhook(env, request);
        if (p === '/api/webhooks/telegram' && request.method === 'POST') return await handleTelegramWebhook(env, request);
        if (p.startsWith('/api/bookings/') && request.method === 'GET') {
          const b = await env.DB.prepare(
            'SELECT id,status,slot_date,slot_hour,riders,amount_cents,indemnity_status FROM booking WHERE id=?')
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

    return env.ASSETS.fetch(request);
  },

  // Two schedules share this handler: the five-minute hold sweep, and a daily
  // retention pass. event.cron says which one fired.
  async scheduled(event, env, ctx) {
    if (event.cron === '15 1 * * *') {
      const r = await purge(env);
      console.log('retention', r.dryRun ? '(dry run)' : '(live)', JSON.stringify(r.counts));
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
