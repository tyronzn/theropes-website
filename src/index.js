import { Day } from './day.js';
import { provider } from './payments/index.js';
import { signView, submitSignature, setMarketing } from './signing.js';
import { noticeDoc } from './waiver.js';
import { newToken, qrSvg, checkinLink, ticket as readTicket } from './checkin.js';
import { send, confirmationHtml } from './email.js';
import { handleAccount, verifyLink, sweepAccountTokens } from './account.js';
import { handleTelegramWebhook, notifyAdmins, sweepInvites } from './telegram.js';
import { handleAdmin, requireAdmin } from './admin.js';
import { purge } from './retention.js';
import { publicGallery, serveMedia } from './gallery.js';
import { publicFeed as igFeed, refreshToken as igRefreshToken, refreshFeed as igRefreshFeed } from './instagram.js';
import { hhmm, rangeOf, startOf, lengthOf } from './session.js';

export { Day };

const json = (data, status = 200) => Response.json(data, { status });
const now = () => new Date().toISOString();
const ref = () => 'TR-' + Math.floor(10000 + Math.random() * 89999);

/* 0 = Sunday, matching how rate.weekday is stored and what strftime('%w')
   returns. Read at midday so no timezone can push it onto the wrong day. */
const weekdayOf = date => new Date(`${date}T12:00:00Z`).getUTCDay();

/* Reservation is addressed by DATE, not by hour: one object owns the whole
   day's timeline because a session can cross an hour boundary. slot_key is
   still written on the row as a readable session key for logs and support,
   but it is not what routes anything. */
const askDay = (env, date, body) =>
  env.DAY.get(env.DAY.idFromName(date))
    .fetch('https://day/', { method: 'POST', body: JSON.stringify(body) });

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
  return weekdayOf(date) !== Number(env.CLOSED_WEEKDAY || 1);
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
    ? 'SELECT id,label,cents,needs_approval,minors_only,minutes,max_riders,price_mode,includes_gear,weekday,day_cap,eligibility,walk_in FROM rate WHERE public=1 ORDER BY listed DESC, sort'
    : 'SELECT id,label,cents,needs_approval,minors_only,minutes,max_riders,price_mode,includes_gear,weekday,day_cap,eligibility,walk_in FROM rate WHERE listed=1 ORDER BY sort';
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

/**
 * Availability is asked per BAND, not per day.
 *
 * A fifteen-minute gap takes a fifteen-minute session and nothing longer, so
 * the answer depends on how long the band runs. And three rules can close a
 * band on a day the water is open: the weekday it runs, the day-wide cap on
 * rider places, and the park being shut. Each is a different sentence to the
 * customer, so each is its own field rather than an empty list they are left
 * to interpret.
 */
async function getAvailability(env, url) {
  const date = url.searchParams.get('date');
  if (!date) return json({ error: 'date required' }, 400);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: 'date must be YYYY-MM-DD' }, 400);

  // Duration comes from the band where one is named, so a client cannot ask
  // for an odd length and be told something true about a session the park
  // does not sell.
  let rate = null;
  const rateId = url.searchParams.get('rateId');
  if (rateId) {
    rate = await env.DB.prepare(
      'SELECT id,label,minutes,max_riders,weekday,day_cap FROM rate WHERE id=? AND public=1')
      .bind(rateId).first();
    if (!rate) return json({ error: 'unknown rate' }, 400);
  }
  const minutes = Number(rate?.minutes || env.SLOT_MINUTES || 60);
  const shape = { date, minutes, rate: rate?.id || null };

  const closed = await env.DB.prepare('SELECT day,reason FROM closure WHERE day=?').bind(date).first();
  if (closed || !isOpen(env, date)) {
    return json({ ...shape, open: false, starts: [], busy: [], reason: closed?.reason || null });
  }

  if (rate && rate.weekday !== null && rate.weekday !== undefined
      && weekdayOf(date) !== Number(rate.weekday)) {
    return json({ ...shape, open: true, onItsDay: false, runsOn: Number(rate.weekday), starts: [], busy: [] });
  }

  // Rider places the band has left today, counted as riders rather than rows.
  let placesLeft = null;
  if (rate && rate.day_cap !== null && rate.day_cap !== undefined) {
    const row = await env.DB.prepare(
      `SELECT COALESCE(SUM(riders),0) AS taken FROM booking
        WHERE slot_date=? AND rate_id=?
          AND status IN ('awaiting_payment','paid','confirmed','awaiting_approval')`)
      .bind(date, rate.id).first();
    placesLeft = Math.max(0, Number(rate.day_cap) - Number(row.taken));
  }

  const r = await askDay(env, date, { action: 'starts', minutes });
  const { starts, busy, step, opens, closes } = await r.json();

  return json({
    ...shape,
    open: true,
    onItsDay: true,
    step, opens, closes,
    maxRiders: Math.min(Number(env.SLOT_CAPACITY || 4), Number(rate?.max_riders || 4)),
    starts: (placesLeft === 0 ? [] : starts)
      .map(s => ({ start: s, label: hhmm(s), ends: hhmm(s + minutes) })),
    busy: busy.map(h => ({ ...h, label: hhmm(h.start), ends: hhmm(h.start + h.minutes) })),
    ...(placesLeft === null ? {} : { placesLeft, dayCap: Number(rate.day_cap) }),
  });
}

async function createBooking(env, request) {
  return placeBooking(env, await request.json(), {
    ip: request.headers.get('CF-Connecting-IP') || null,
  });
}

/* Every rule a booking must pass, and the writes that follow, in one place.
   The public form and the admin walk-in desk both come through here: the
   rules about who may ride what, at what price, up to how many riders, on
   which day and with which declaration are not things a second front end gets
   its own copy of. That is the lesson src/bookingops.js exists for (item 14),
   applied to the other end of the lifecycle.

   ctx.ip is whose address is recorded against the risk-notice acknowledgement,
   and ctx.bookedBy names the admin when it was taken at the desk -- which is
   also what says the address is the park's and not the customer's. */
async function placeBooking(env, b, ctx = {}) {
  const need = ['date', 'rateId', 'riders', 'name', 'email', 'phone'];
  for (const k of need) if (!b[k]) return json({ error: `${k} required` }, 400);

  // Minutes from midnight, not an hour: a session can start at 08:15. Checked
  // as an integer rather than through the falsy list above, because 0 is a
  // number the list would have thrown out.
  const start = Number(b.start);
  if (!Number.isInteger(start)) return json({ error: 'start required' }, 400);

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
  // The band's own ceiling, never wider than the park's. One rider on the
  // beginner package, two on the short sessions, four on the hour.
  const capacity = Math.min(Number(env.SLOT_CAPACITY || 4), Number(rate.max_riders || 4));
  if (b.riders.length > capacity) {
    return json({ error: 'too many riders for this rate', capacity, rate: rate.label }, 400);
  }

  // A band may run on one weekday only. This narrows the BAND, not the day:
  // the ordinary hourly rates still sell on a Grom Sunday.
  if (rate.weekday !== null && rate.weekday !== undefined
      && weekdayOf(b.date) !== Number(rate.weekday)) {
    return json({ error: 'that rate does not run on that day', rate: rate.label }, 400);
  }

  // Every age is reckoned on the day they ride, and every check runs before
  // the session is held, so a refused booking never locks the water.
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
    // A restricted band is declared per rider, by them, and only an explicit
    // true counts. Never asked stays distinct from declined: the column is
    // NULL when the band carries no restriction, which is not the same fact as
    // somebody saying no. Three states, as with marketing consent.
    let ack = null;
    if (rate.eligibility) {
      if (r.eligibilityAck !== true) {
        return json({
          error: 'eligibility not declared', ...at, name, eligibility: rate.eligibility,
        }, 400);
      }
      ack = 1;
    }

    people.push({
      name, dob: r.dob, minor: age < ADULT_AGE ? 1 : 0,
      emergency: String(r.emergency || b.emergency || '').trim() || null,
      eligibilityAck: ack,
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
  const minutes = Number(rate.minutes || env.SLOT_MINUTES || 60);

  // A band can run out for a whole day while the water stands empty. The
  // twelve grom places are twelve RIDERS across the Sunday, not twelve
  // bookings, so a booking of three children uses three of them. Checked
  // before the session is held, like every other refusal here.
  if (rate.day_cap !== null && rate.day_cap !== undefined) {
    const row = await env.DB.prepare(
      `SELECT COALESCE(SUM(riders),0) AS taken FROM booking
        WHERE slot_date=? AND rate_id=?
          AND status IN ('awaiting_payment','paid','confirmed','awaiting_approval')`)
      .bind(b.date, rate.id).first();
    const left = Number(rate.day_cap) - Number(row.taken);
    if (riders > left) {
      return json({
        error: 'no places left on that rate that day', rate: rate.label,
        placesLeft: Math.max(0, left), dayCap: Number(rate.day_cap),
      }, 409);
    }
  }

  // A gear-inclusive band is not offered a board, so a board smuggled into the
  // request is dropped rather than charged for.
  const boards = rate.includes_gear
    ? 0
    : Math.max(0, Math.min(riders, Number(b.boards || 0)));
  const passes = Math.max(0, Number(b.dayPasses || 0));
  const member = b.rateId.startsWith('ht_member');

  // 'flat' buys the session, 'per_rider' buys a place in it: R550 is thirty
  // minutes for two people between them, not each.
  const base = rate.price_mode === 'flat' ? Number(rate.cents) : Number(rate.cents) * riders;
  const amount = base + (member ? 0 : boards * 5000) + passes * 5000;

  const id = ref();
  const key = `${b.date}T${hhmm(start).replace(':', '')}`;  // readable in logs; routes nothing

  const held = await askDay(env, b.date, { action: 'hold', bookingId: id, start, minutes, riders });
  if (!held.ok) {
    const why = await held.json();
    return json({
      error: why.reason === 'outside_hours' ? 'session outside opening hours' : 'session taken',
      ...why,
    }, 409);
  }
  const { holdExpires } = await held.json();

  const booking = {
    id, status: 'awaiting_payment', slot_key: key, slot_date: b.date,
    // Derived from the start, and only ever the hour the session begins in.
    // Anything printing a time range reads slot_start_min and slot_minutes.
    slot_hour: Math.floor(start / 60), slot_start_min: start, slot_minutes: minutes,
    rate_id: b.rateId, riders, boards, day_passes: passes, amount_cents: amount,
    name: b.name, email: b.email, phone: b.phone, dob: people[0].dob,
    emergency: b.emergency || null, experience: b.experience || null, notes: b.notes || null,
    minor: isMinor ? 1 : 0, hold_expires_at: new Date(holdExpires).toISOString(),
    created_at: now(), updated_at: now(),
    notice_version: notice.version, notice_hash: notice.hash, notice_ack_at: now(),
    notice_ip: ctx.ip || null,
    // NULL means the customer booked it themselves. Set, it names the admin
    // at the desk -- and says the notice_ip above is the park's, not theirs.
    booked_by: ctx.bookedBy || null,
  };

  await env.DB.prepare(`INSERT INTO booking
    (id,status,slot_key,slot_date,slot_hour,slot_start_min,slot_minutes,
     rate_id,riders,boards,day_passes,amount_cents,
     name,email,phone,dob,emergency,experience,notes,minor,hold_expires_at,created_at,updated_at,
     notice_version,notice_hash,notice_ack_at,notice_ip,booked_by)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(...Object.values(booking)).run();

  const stamp = now();
  await env.DB.batch(people.map((p, i) => env.DB.prepare(
    `INSERT INTO rider (id,booking_id,position,name,dob,minor,emergency,checkin_token,
                        eligibility_ack,eligibility_ack_at,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(`${id}-r${i + 1}`, id, i + 1, p.name, p.dob, p.minor, p.emergency,
          newToken(), p.eligibilityAck, p.eligibilityAck === null ? null : stamp,
          stamp, stamp)));

  await log(env, id, 'created',
    { rate: b.rateId, riders, amount, minors: people.filter(p => p.minor).length,
      ...(ctx.bookedBy ? { at: 'desk', by: ctx.bookedBy } : {}) });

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

/* The desk. Somebody walks up without a booking and staff make them one.

   It is NOT a lighter booking. Everything downstream hangs off a booking row
   -- the waiver, the check-in gate, the ticket, the day sheet and the takings
   -- so a walk-in that skipped any of it would be a rider the park cannot
   sign, cannot check in and cannot charge. So this calls placeBooking, which
   means the age gate, the band's rider ceiling, its weekday, its day cap, the
   eligibility declaration, flat pricing, gear suppression and the reservation
   on the Day object are all the same code the public form goes through, and a
   refusal comes back in the same words.

   What it adds is who took it, and the links staff need to hand over: a
   walk-in has no confirmation email worth waiting for, and the rider is
   standing there with a phone. */
async function walkIn(env, request, actor) {
  const res = await placeBooking(env, await request.json(), {
    ip: request.headers.get('CF-Connecting-IP') || null,
    bookedBy: actor.username,
  });
  if (res.status !== 200) return res;

  const out = await res.json();
  const riders = await env.DB.prepare(
    `SELECT position,name,checkin_token FROM rider WHERE booking_id=? ORDER BY position`)
    .bind(out.bookingId).all();

  return json({
    ...out,
    // Nobody rides unsigned, and at the desk the fix is a phone, not an
    // inbox. Staff read these out or show the QR; a rider with no phone gets
    // the printed form and the paper-waiver panel beside this one.
    riders: (riders.results || []).map(r => ({
      position: r.position, name: r.name,
      signUrl: `${env.PUBLIC_ORIGIN}/sign?t=${r.checkin_token}`,
      ticketUrl: `${env.PUBLIC_ORIGIN}/ticket?t=${r.checkin_token}`,
    })),
  });
}

/** Payment cleared (or wasn't needed): confirm the seat, send the indemnity. */
async function finalise(env, bookingId) {
  const b = await env.DB.prepare('SELECT * FROM booking WHERE id=?').bind(bookingId).first();
  if (!b || ['confirmed', 'awaiting_approval'].includes(b.status)) return;

  const ok = await askDay(env, b.slot_date, {
    action: 'confirm', bookingId, riders: b.riders,
    start: startOf(b), minutes: lengthOf(b),
  });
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
        `${b.id} - ${b.slot_date} at ${rangeOf(b)}\n` +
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
        // A walk-in is a booking, and bookings live here, so the handler
        // does too -- it only borrows the admin view's idea of a session.
        if (p === '/api/admin/walkin' && request.method === 'POST') {
          const actor = await requireAdmin(env, request);
          if (!actor) return json({ error: 'unauthorised' }, 401);
          return await walkIn(env, request, actor);
        }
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
            'SELECT id,status,slot_date,slot_hour,slot_start_min,slot_minutes,riders,amount_cents,indemnity_status,'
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
      "SELECT id,slot_date,riders FROM booking WHERE status='awaiting_payment' AND hold_expires_at < ?")
      .bind(now()).all();
    for (const b of results) {
      await askDay(env, b.slot_date, { action: 'release', bookingId: b.id });
      await env.DB.prepare("UPDATE booking SET status='expired',updated_at=? WHERE id=?")
        .bind(now(), b.id).run();
      await log(env, b.id, 'expired');
    }
  },
};
