/**
 * Admin — approve Home Towers guest bookings, open and close days, and see
 * who is riding.
 *
 * Auth is deliberately small: one owner, one password, held as the
 * ADMIN_PASSWORD secret. There is no user table and the password is never
 * stored anywhere — the session cookie carries its own expiry plus an HMAC
 * of that expiry signed with the password itself, so rotating the secret
 * invalidates every live session at once.
 *
 * If ADMIN_PASSWORD is unset, every admin route 404s. A half-configured
 * deploy is therefore shut, not open.
 */

import { assess } from './retention.js';
import { decideBooking, cancelBooking } from './bookingops.js';
import { createInvite, registerWebhook } from './telegram.js';

const enc = new TextEncoder();
const COOKIE = 'tr_admin';
const SESSION_HOURS = 12;
const MAX_FAILS = 10;              // per IP, per quarter hour
const FAIL_WINDOW_MIN = 15;

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });

const now = () => new Date().toISOString();

async function log(env, bookingId, kind, detail) {
  await env.DB.prepare('INSERT INTO event_log (booking_id,kind,detail,created_at) VALUES (?,?,?,?)')
    .bind(bookingId, kind, detail ? JSON.stringify(detail) : null, now()).run();
}

const slotKey = (date, hour) => `${date}T${String(hour).padStart(2, '0')}`;
const askSlot = (env, key, body) =>
  env.SLOT.get(env.SLOT.idFromName(key))
    .fetch('https://slot/', { method: 'POST', body: JSON.stringify(body) });

/* ----------------------------------------------------------------- crypto */

const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
}

/**
 * Compare without leaking length or position through timing: both sides are
 * run through an HMAC under a key generated for this one comparison, then the
 * fixed-width digests are compared with no early exit.
 */
async function safeEqual(a, b) {
  const k = crypto.getRandomValues(new Uint8Array(32));
  const key = await crypto.subtle.importKey('raw', k, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const [x, y] = await Promise.all([
    crypto.subtle.sign('HMAC', key, enc.encode(a)),
    crypto.subtle.sign('HMAC', key, enc.encode(b)),
  ]);
  const xa = new Uint8Array(x), ya = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < xa.length; i++) diff |= xa[i] ^ ya[i];
  return diff === 0;
}

async function issueSession(env) {
  const exp = Date.now() + SESSION_HOURS * 3600_000;
  return `${exp}.${await hmac(env.ADMIN_PASSWORD, 'admin:' + exp)}`;
}

async function sessionValid(env, token) {
  if (!token) return false;
  const dot = token.lastIndexOf('.');
  if (dot < 1) return false;
  const exp = token.slice(0, dot), sig = token.slice(dot + 1);
  if (!/^\d+$/.test(exp) || Number(exp) < Date.now()) return false;
  return safeEqual(sig, await hmac(env.ADMIN_PASSWORD, 'admin:' + exp));
}

function readCookie(request, name) {
  const raw = request.headers.get('Cookie') || '';
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return null;
}

const setCookie = value =>
  `${COOKIE}=${value}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_HOURS * 3600}`;
const clearCookie = () => `${COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`;

/* ------------------------------------------------------------------ routes */

async function login(env, request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  const since = new Date(Date.now() - FAIL_WINDOW_MIN * 60_000).toISOString();

  // Throttle per IP rather than globally, so a stranger hammering the form
  // cannot lock Tyron out of his own park.
  const recent = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM event_log
      WHERE kind='admin_login_failed' AND created_at > ? AND json_extract(detail,'$.ip') = ?`)
    .bind(since, ip).first();
  if (recent && recent.n >= MAX_FAILS) return json({ error: 'too many attempts' }, 429);

  const body = await request.json().catch(() => ({}));
  const given = typeof body.password === 'string' ? body.password : '';
  if (!(await safeEqual(given, env.ADMIN_PASSWORD))) {
    await log(env, null, 'admin_login_failed', { ip });
    return json({ error: 'wrong password' }, 401);
  }
  await log(env, null, 'admin_login', { ip });
  return json({ ok: true }, 200, { 'Set-Cookie': setCookie(await issueSession(env)) });
}

/** Every booking on one day, with the slot grid and the day's closure state. */
async function day(env, url) {
  const date = url.searchParams.get('date');
  if (!date) return json({ error: 'date required' }, 400);

  const { results: bookings } = await env.DB.prepare(
    `SELECT b.id,b.status,b.slot_hour,b.riders,b.boards,b.day_passes,b.amount_cents,
            b.name,b.email,b.phone,b.emergency,b.experience,b.notes,b.minor,
            b.indemnity_status,r.label AS rate_label
       FROM booking b JOIN rate r ON r.id = b.rate_id
      WHERE b.slot_date = ?
        AND b.status IN ('awaiting_payment','paid','awaiting_approval','confirmed')
      ORDER BY b.slot_hour, b.created_at`).bind(date).all();

  // Who is actually riding, and whether each of them has signed. The day
  // sheet is what staff read at the gate, so a count is not enough.
  if (bookings.length) {
    const marks = bookings.map(() => '?').join(',');
    const { results: people } = await env.DB.prepare(
      `SELECT booking_id,position,name,dob,minor,indemnity_status
         FROM rider WHERE booking_id IN (${marks})
        ORDER BY booking_id,position`).bind(...bookings.map(b => b.id)).all();
    const byBooking = new Map();
    for (const r of people) {
      if (!byBooking.has(r.booking_id)) byBooking.set(r.booking_id, []);
      byBooking.get(r.booking_id).push(r);
    }
    for (const b of bookings) b.riderList = byBooking.get(b.id) || [];
  }

  const closed = await env.DB.prepare('SELECT day,reason FROM closure WHERE day=?').bind(date).first();
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();

  const riders = bookings.filter(b => b.status === 'confirmed')
    .reduce((n, b) => n + b.riders, 0);
  const takings = bookings.filter(b => ['confirmed', 'paid'].includes(b.status))
    .reduce((n, b) => n + b.amount_cents, 0);

  const unsigned = bookings
    .filter(b => ['confirmed', 'paid', 'awaiting_approval'].includes(b.status))
    .reduce((n, b) => n + (b.riderList || []).filter(r => r.indemnity_status !== 'signed').length, 0);

  return json({
    date,
    closed: closed || null,
    weeklyClosed: weekday === Number(env.CLOSED_WEEKDAY || 1),
    bookings,
    totals: { riders, takings_cents: takings, bookings: bookings.length, unsigned },
  });
}

const STATUSES = ['awaiting_payment', 'paid', 'awaiting_approval',
                  'confirmed', 'cancelled', 'expired'];

/**
 * Every booking, across every date — the searchable history the day sheet
 * cannot give you, because it is keyed on one date and hides anything that
 * did not survive to be ridden.
 *
 * Deliberately includes `cancelled` and `expired`. They are most of the
 * reason to look: a customer ringing about a booking that vanished is
 * holding a reference that the day sheet will never show.
 *
 * `q` matches reference, name, email or phone. `%` and `_` in it are escaped,
 * so a search for "%" finds the bookings containing a percent sign rather
 * than silently returning the whole table.
 */
async function bookings(env, url) {
  const q = (url.searchParams.get('q') || '').trim();
  const status = url.searchParams.get('status') || '';
  const from = url.searchParams.get('from') || '';
  const to = url.searchParams.get('to') || '';
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), 100);
  const offset = Math.max(Number(url.searchParams.get('offset')) || 0, 0);

  if (status && !STATUSES.includes(status)) return json({ error: 'unknown status' }, 400);
  for (const [name, v] of [['from', from], ['to', to]]) {
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return json({ error: `${name} must be YYYY-MM-DD` }, 400);
  }

  // Everything but the status filter, so the tally below can count each
  // status within the same search rather than within its own.
  const where = [], args = [];
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, c => '\\' + c)}%`;
    where.push(`(b.id LIKE ?1 ESCAPE '\\' OR b.name LIKE ?1 ESCAPE '\\'
              OR b.email LIKE ?1 ESCAPE '\\' OR b.phone LIKE ?1 ESCAPE '\\')`);
    args.push(like);
  }
  if (from) { where.push(`b.slot_date >= ?${args.length + 1}`); args.push(from); }
  if (to)   { where.push(`b.slot_date <= ?${args.length + 1}`); args.push(to); }
  const base = where.length ? 'WHERE ' + where.join(' AND ') : '';

  const { results: tally } = await env.DB.prepare(
    `SELECT b.status, COUNT(*) AS n FROM booking b ${base} GROUP BY b.status`).bind(...args).all();
  const counts = Object.fromEntries(STATUSES.map(s => [s, 0]));
  let matched = 0;
  for (const row of tally) { counts[row.status] = row.n; matched += row.n; }

  const full = status ? `${base}${base ? ' AND' : 'WHERE'} b.status = ?${args.length + 1}` : base;
  const fullArgs = status ? [...args, status] : args;
  const total = status ? (counts[status] || 0) : matched;

  // Newest slot first: the thing being looked up is nearly always recent.
  const { results } = await env.DB.prepare(
    `SELECT b.id,b.status,b.slot_date,b.slot_hour,b.riders,b.boards,b.day_passes,
            b.amount_cents,b.name,b.email,b.phone,b.minor,b.notes,
            b.indemnity_status,b.payment_provider,b.payment_ref,b.created_at,
            r.label AS rate_label
       FROM booking b JOIN rate r ON r.id = b.rate_id
       ${full}
      ORDER BY b.slot_date DESC, b.slot_hour DESC, b.created_at DESC
      LIMIT ?${fullArgs.length + 1} OFFSET ?${fullArgs.length + 2}`)
    .bind(...fullArgs, limit, offset).all();

  if (results.length) {
    const marks = results.map(() => '?').join(',');
    const { results: people } = await env.DB.prepare(
      `SELECT booking_id,position,name,minor,indemnity_status,checked_in_at
         FROM rider WHERE booking_id IN (${marks})
        ORDER BY booking_id,position`).bind(...results.map(b => b.id)).all();
    const byBooking = new Map();
    for (const r of people) {
      if (!byBooking.has(r.booking_id)) byBooking.set(r.booking_id, []);
      byBooking.get(r.booking_id).push(r);
    }
    for (const b of results) b.riderList = byBooking.get(b.id) || [];
  }

  return json({
    bookings: results, counts, total, limit, offset,
    returned: results.length,
    more: offset + results.length < total,
  });
}

/** Home Towers guest bookings waiting on a thumbs up in the group. */
async function pending(env) {
  const { results } = await env.DB.prepare(
    `SELECT b.id,b.slot_date,b.slot_hour,b.riders,b.boards,b.day_passes,b.amount_cents,
            b.name,b.email,b.phone,b.emergency,b.notes,b.minor,
            b.indemnity_status,b.created_at,r.label AS rate_label
       FROM booking b JOIN rate r ON r.id = b.rate_id
      WHERE b.status='awaiting_approval'
      ORDER BY b.slot_date, b.slot_hour`).all();
  return json({ bookings: results });
}

async function decide(env, bookingId, approve) {
  const r = await decideBooking(env, bookingId, approve);
  if (!r.ok) return json({ error: r.error }, r.code);
  return json({ ok: true, id: r.id, status: r.status });
}

async function closures(env) {
  const today = new Date().toISOString().slice(0, 10);
  const { results } = await env.DB.prepare(
    'SELECT day,reason FROM closure WHERE day >= ? ORDER BY day').bind(today).all();
  return json({ closures: results });
}

async function closeDay(env, request) {
  const { day: d, reason } = await request.json().catch(() => ({}));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d || '')) return json({ error: 'day must be YYYY-MM-DD' }, 400);

  // Closing a day does not cancel what is already booked; say what is there
  // so the closure is not made blind.
  const booked = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM booking
      WHERE slot_date=? AND status IN ('confirmed','awaiting_approval','paid')`).bind(d).first();

  await env.DB.prepare('INSERT OR REPLACE INTO closure (day,reason) VALUES (?,?)')
    .bind(d, reason || null).run();
  await log(env, null, 'day_closed', { day: d, reason: reason || null, existing: booked?.n || 0 });
  return json({ ok: true, day: d, existingBookings: booked?.n || 0 });
}

async function openDay(env, url) {
  const d = url.searchParams.get('day');
  if (!d) return json({ error: 'day required' }, 400);
  await env.DB.prepare('DELETE FROM closure WHERE day=?').bind(d).run();
  await log(env, null, 'day_opened', { day: d });
  return json({ ok: true, day: d });
}

/* ---------------------------------------------------------------- dispatch */

export async function handleAdmin(env, request, url) {
  if (!env.ADMIN_PASSWORD) return json({ error: 'not found' }, 404);
  const p = url.pathname, m = request.method;

  if (p === '/api/admin/login' && m === 'POST') return login(env, request);
  if (p === '/api/admin/logout' && m === 'POST')
    return json({ ok: true }, 200, { 'Set-Cookie': clearCookie() });

  // ---- everything past here needs a live session
  if (!(await sessionValid(env, readCookie(request, COOKIE))))
    return json({ error: 'unauthorised' }, 401);

  if (p === '/api/admin/session' && m === 'GET') return json({ ok: true });
  if (p === '/api/admin/day' && m === 'GET') return day(env, url);
  if (p === '/api/admin/pending' && m === 'GET') return pending(env);
  if (p === '/api/admin/bookings' && m === 'GET') return bookings(env, url);
  if (p === '/api/admin/retention' && m === 'GET') return json(await assess(env));
  if (p === '/api/admin/closures' && m === 'GET') return closures(env);
  if (p === '/api/admin/closures' && m === 'POST') return closeDay(env, request);
  if (p === '/api/admin/closures' && m === 'DELETE') return openDay(env, url);

  if (p === '/api/admin/telegram/link' && m === 'POST') {
    const r = await createInvite(env, 'admin');
    return r.error ? json({ error: r.error }, 503) : json(r);
  }
  if (p === '/api/admin/telegram/chats' && m === 'GET') {
    const { results } = await env.DB.prepare(
      `SELECT l.chat_id,l.role,l.username,l.created_at,l.last_seen_at,c.email
         FROM telegram_link l LEFT JOIN customer c ON c.id = l.customer_id
        ORDER BY l.role, l.created_at`).all();
    return json({ chats: results });
  }
  if (p === '/api/admin/telegram/chats' && m === 'DELETE') {
    const id = url.searchParams.get('chat');
    if (!id) return json({ error: 'chat required' }, 400);
    await env.DB.prepare('DELETE FROM telegram_link WHERE chat_id=?').bind(id).run();
    await log(env, null, 'telegram_unlinked', { chat: id });
    return json({ ok: true });
  }
  if (p === '/api/admin/telegram/setup' && m === 'POST') {
    const r = await registerWebhook(env);
    return r.ok ? json(r) : json({ error: r.error }, 503);
  }

  const decision = p.match(/^\/api\/admin\/bookings\/([^/]+)\/(approve|decline)$/);
  if (decision && m === 'POST') return decide(env, decision[1], decision[2] === 'approve');

  const kill = p.match(/^\/api\/admin\/bookings\/([^/]+)\/cancel$/);
  if (kill && m === 'POST') {
    const r = await cancelBooking(env, kill[1]);
    return r.ok ? json({ ok: true, id: r.id, status: r.status }) : json({ error: r.error }, r.code);
  }

  return json({ error: 'not found' }, 404);
}
