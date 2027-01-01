/**
 * Admin — approve Home Towers guest bookings, open and close days, and see
 * who is riding.
 *
 * Auth is per person. Each admin is a row in `admin` with their own
 * PBKDF2 password hash, and sessions live in `admin_session` in D1 rather
 * than in a signed cookie, so disabling someone revokes them mid-shift
 * instead of waiting out the expiry. Every action they take is logged
 * against their name, which is the whole point: approvals and cancellations
 * move money.
 *
 * Nobody ever types a password on someone else's behalf. A new admin is
 * invited with a one-time link and sets their own, the same pattern the
 * customer magic link and the Telegram deep link already use.
 *
 * ADMIN_PASSWORD remains as the break-glass owner login and is the only way
 * to mint the first invite, so there is no state in which the park is locked
 * out of its own admin. It logs in as a real `admin` row (id 'owner') so the
 * event log always names an actor.
 *
 * If ADMIN_PASSWORD is unset, every admin route 404s. A half-configured
 * deploy is therefore shut, not open.
 */

import { assess } from './retention.js';
import { decideBooking, cancelBooking } from './bookingops.js';
import { createInvite, registerWebhook, webhookStatus } from './telegram.js';
import { listGallery, uploadPhoto, deletePhoto, movePhoto, updatePhoto,
         consentForDay } from './gallery.js';
import { takingsForDay, PAYMENT_KINDS } from './takings.js';
import { recordPaperSignature, uploadPaperSheet, readPaperSheet } from './signing.js';
import { connectUrl as igConnect, callback as igCallback, status as igStatus,
         disconnect as igDisconnect, refreshToken as igRefreshToken,
         refreshFeed as igRefreshFeed } from './instagram.js';

const enc = new TextEncoder();
const COOKIE = 'tr_admin';
const SESSION_HOURS = 12;
const MAX_FAILS = 10;              // per IP, per quarter hour
const FAIL_WINDOW_MIN = 15;
const INVITE_HOURS = 48;           // long enough to hand over in person
const MIN_PASSWORD = 12;
const OWNER_ID = 'owner';

/**
 * PBKDF2 rounds. Deliberately below the OWASP figure of 600k: this Worker is
 * on Cloudflare's free plan, which allows **10ms of CPU per request**, and
 * key derivation is pure CPU — exceed it and the response is killed, so too
 * high a count here means nobody can log in at all.
 *
 * Measured locally: 10k ≈ 3ms, 50k ≈ 9ms, 600k ≈ 90ms. 20k leaves room for
 * the rest of the request rather than spending the whole budget on hashing.
 * The floor of 12 characters on the password is what carries the weight here;
 * at that length the iteration count is not what an attacker is defeated by.
 *
 * `iterations` is stored per row, so moving to the paid plan allows a higher
 * count to be adopted for new passwords without invalidating existing ones.
 */
const PBKDF2_ITERATIONS = 20000;

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });

const now = () => new Date().toISOString();

/**
 * `by` is folded into the detail JSON rather than given its own column, so
 * this needs no migration on event_log and old rows stay readable — they
 * simply have no `by`, which is honestly what they mean: taken when there
 * was only one shared password and no way to tell who it was.
 */
/**
 * Record money taken at the desk.
 *
 * The one place a pay-on-arrival booking stops being outstanding. It writes
 * who took it and how, because reconciling a till later needs a name, and
 * because "paid" with nobody attached is exactly the gap item 17 closed for
 * approvals.
 *
 * Guarded on `paid_at IS NULL`, so two staff ringing the same booking up at
 * once record it once. It does not touch the booking's status: the seat and
 * the waiver were never what the money was about.
 */
async function markPaid(env, request, id, actor) {
  const b = await env.DB.prepare(
    'SELECT id,status,amount_cents,payment_method,paid_at FROM booking WHERE id=?').bind(id).first();
  if (!b) return json({ error: 'no such booking' }, 404);
  if (b.paid_at) return json({ error: 'That booking is already down as paid.' }, 409);
  if (b.payment_method !== 'arrival') {
    return json({ error: 'That booking was not taken as pay-on-arrival.' }, 400);
  }

  const body = await request.json().catch(() => ({}));
  /* The method is checked here and not only in the browser: it is the column
     the Takings tab groups on, and a free-typed value would land in a bucket
     of its own and quietly go missing from every total. */
  const kind = PAYMENT_KINDS.includes(body.kind) ? body.kind : null;
  if (!kind) {
    return json({ error: 'Say how it was paid: ' + PAYMENT_KINDS.join(', ') + '.' }, 400);
  }
  const note = String(body.note || '').trim().slice(0, 60) || null;

  const { meta } = await env.DB.prepare(
    `UPDATE booking SET paid_at=?, paid_by=?, payment_kind=?, payment_note=?, updated_at=?
      WHERE id=? AND paid_at IS NULL`)
    .bind(now(), actor.username, kind, note, now(), id).run();
  if (!meta.changes) return json({ error: 'Somebody else just recorded it.' }, 409);

  await log(env, id, 'paid_at_park', { amount: b.amount_cents, kind, note }, actor);
  return json({ ok: true, amount_cents: b.amount_cents });
}

async function log(env, bookingId, kind, detail, actor) {
  const d = actor ? { ...(detail || {}), by: actor.username } : detail;
  await env.DB.prepare('INSERT INTO event_log (booking_id,kind,detail,created_at) VALUES (?,?,?,?)')
    .bind(bookingId, kind, d ? JSON.stringify(d) : null, now()).run();
}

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

/** Tokens are stored as hashes only; the raw value exists in the cookie or
 *  the invite link and nowhere else. */
async function sha256(value) {
  return b64url(await crypto.subtle.digest('SHA-256', enc.encode(value)));
}

const newToken = () => b64url(crypto.getRandomValues(new Uint8Array(32)));

/** PBKDF2-HMAC-SHA256. Salt is per user, iterations are per row. */
async function hashPassword(password, salt, iterations) {
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: enc.encode(salt), iterations, hash: 'SHA-256' }, key, 256);
  return b64url(bits);
}

async function issueSession(env, adminId, ip) {
  const token = newToken();
  const expires = new Date(Date.now() + SESSION_HOURS * 3600_000).toISOString();
  await env.DB.prepare(
    'INSERT INTO admin_session (token_hash,admin_id,expires_at,created_at,ip) VALUES (?,?,?,?,?)')
    .bind(await sha256(token), adminId, expires, now(), ip || null).run();
  return token;
}

/**
 * Resolves a cookie to the person holding it, or null. A disabled admin
 * fails here rather than at each route, so switching someone off takes
 * effect on their very next request.
 */
async function whoami(env, token) {
  if (!token) return null;
  const row = await env.DB.prepare(
    `SELECT a.id, a.username, a.display_name, a.disabled, s.expires_at
       FROM admin_session s JOIN admin a ON a.id = s.admin_id
      WHERE s.token_hash = ?`).bind(await sha256(token)).first();
  if (!row || row.disabled || row.expires_at <= now()) return null;
  return { id: row.id, username: row.username, name: row.display_name };
}

/** The owner row exists so that break-glass logins have a name in the log. */
async function ensureOwner(env) {
  await env.DB.prepare(
    `INSERT INTO admin (id,username,display_name,disabled,created_at)
     VALUES (?,?,?,0,?) ON CONFLICT(id) DO NOTHING`)
    .bind(OWNER_ID, OWNER_ID, 'Owner (break-glass)', now()).run();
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
  const username = (typeof body.username === 'string' ? body.username : '').trim();
  const given = typeof body.password === 'string' ? body.password : '';

  // One message for every failure, so the form never confirms that a
  // username exists. Timing still differs between a missing user and a wrong
  // password, because hashing a dummy would cost a second derivation and the
  // CPU budget here is 10ms; with two admins that is a trade worth making.
  const no = async reason => {
    await log(env, null, 'admin_login_failed', { ip, username: username || null, reason });
    return json({ error: 'wrong username or password' }, 401);
  };

  // Break-glass: no username, the shared owner secret. Kept so the park can
  // always get in, and so the very first invite has someone to come from.
  if (!username || username.toLowerCase() === OWNER_ID) {
    if (!(await safeEqual(given, env.ADMIN_PASSWORD))) return no('owner password');
    await ensureOwner(env);
    await env.DB.prepare('UPDATE admin SET last_login_at=? WHERE id=?').bind(now(), OWNER_ID).run();
    await log(env, null, 'admin_login', { ip, owner: true }, { username: OWNER_ID });
    return json({ ok: true, username: OWNER_ID, name: 'Owner (break-glass)', owner: true },
                200, { 'Set-Cookie': setCookie(await issueSession(env, OWNER_ID, ip)) });
  }

  const a = await env.DB.prepare(
    `SELECT id,username,display_name,password_hash,password_salt,iterations,disabled
       FROM admin WHERE lower(username) = lower(?)`).bind(username).first();

  // A row with no hash is an invite that was never claimed. It must not be a
  // way in, and it must not read differently from a wrong password.
  if (!a || !a.password_hash) return no('no such admin');
  if (a.disabled) return no('disabled');

  const attempt = await hashPassword(given, a.password_salt, a.iterations);
  if (!(await safeEqual(attempt, a.password_hash))) return no('wrong password');

  await env.DB.prepare('UPDATE admin SET last_login_at=? WHERE id=?').bind(now(), a.id).run();
  await log(env, null, 'admin_login', { ip }, { username: a.username });
  return json({ ok: true, username: a.username, name: a.display_name },
              200, { 'Set-Cookie': setCookie(await issueSession(env, a.id, ip)) });
}

/* ------------------------------------------------------------ admin users */

/** Everyone who can get in, and whether they ever have. */
async function listAdmins(env) {
  const { results } = await env.DB.prepare(
    `SELECT a.id,a.username,a.display_name,a.email,a.phone,a.disabled,a.created_at,a.created_by,
            a.last_login_at, (a.password_hash IS NOT NULL) AS claimed,
            (SELECT COUNT(*) FROM admin_session s
              WHERE s.admin_id = a.id AND s.expires_at > ?) AS sessions,
            (SELECT MIN(i.expires_at) FROM admin_invite i
              WHERE i.admin_id = a.id AND i.used_at IS NULL AND i.expires_at > ?) AS invite_expires
       FROM admin a ORDER BY (a.id = ?) DESC, lower(a.username)`)
    .bind(now(), now(), OWNER_ID).all();
  return json({ admins: results, owner: OWNER_ID });
}

/**
 * Create the person and hand back a one-time link. The link is returned once
 * and never stored, so it has to be copied now — the same contract as the
 * Telegram invite.
 */
async function inviteAdmin(env, request, url, actor) {
  const body = await request.json().catch(() => ({}));
  const username = (typeof body.username === 'string' ? body.username : '').trim();
  const name = (typeof body.name === 'string' ? body.name : '').trim() || username;

  if (!/^[a-z0-9._-]{2,32}$/i.test(username))
    return json({ error: 'username must be 2-32 letters, numbers, dot, dash or underscore' }, 400);
  if (username.toLowerCase() === OWNER_ID)
    return json({ error: 'owner is reserved for the break-glass login' }, 400);

  const existing = await env.DB.prepare(
    'SELECT id,password_hash FROM admin WHERE lower(username)=lower(?)').bind(username).first();

  let id = existing?.id;
  // Re-inviting someone who already has a password IS the reset — claimInvite
  // overwrites it. The old password keeps working until the link is claimed,
  // so issuing one cannot lock anybody out, and `reset` has to be meant: it
  // stops a typo'd username quietly resetting a colleague.
  if (existing && existing.password_hash && body.reset !== true)
    return json({ error: 'that person already has a password', code: 'exists', id: existing.id }, 409);

  if (!id) {
    id = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO admin (id,username,display_name,disabled,created_at,created_by)
       VALUES (?,?,?,0,?,?)`).bind(id, username, name, now(), actor.username).run();
  }

  // Any earlier unclaimed invite for this person stops working now, so a
  // link that went astray cannot be used after a fresh one is issued.
  await env.DB.prepare('DELETE FROM admin_invite WHERE admin_id=? AND used_at IS NULL')
    .bind(id).run();

  const token = newToken();
  const expires = new Date(Date.now() + INVITE_HOURS * 3600_000).toISOString();
  await env.DB.prepare(
    `INSERT INTO admin_invite (token_hash,admin_id,expires_at,created_at,created_by)
     VALUES (?,?,?,?,?)`).bind(await sha256(token), id, expires, now(), actor.username).run();

  await log(env, null, existing?.password_hash ? 'admin_reset' : 'admin_invited',
            { username, name }, actor);
  const origin = env.PUBLIC_ORIGIN || url.origin;
  return json({ ok: true, username, name, expires_at: expires,
                url: `${origin}/admin-invite?t=${token}`, hours: INVITE_HOURS });
}

/**
 * Claim an invite. Unauthenticated by design — the token is the credential,
 * which is why it is single use and short lived.
 */
async function claimInvite(env, request) {
  const body = await request.json().catch(() => ({}));
  const token = typeof body.token === 'string' ? body.token : '';
  const password = typeof body.password === 'string' ? body.password : '';

  if (password.length < MIN_PASSWORD)
    return json({ error: `password must be at least ${MIN_PASSWORD} characters` }, 400);

  const inv = await env.DB.prepare(
    `SELECT i.token_hash, i.admin_id, a.username, a.display_name
       FROM admin_invite i JOIN admin a ON a.id = i.admin_id
      WHERE i.token_hash = ? AND i.used_at IS NULL AND i.expires_at > ?`)
    .bind(await sha256(token), now()).first();
  if (!inv) return json({ error: 'this link has expired or has already been used' }, 404);

  // Burn first, conditionally. Two tabs on the same link must not both set a
  // password, and a link prefetched by a chat client must not be spendable.
  const burn = await env.DB.prepare(
    'UPDATE admin_invite SET used_at=? WHERE token_hash=? AND used_at IS NULL')
    .bind(now(), inv.token_hash).run();
  if (!burn.meta.changes) return json({ error: 'this link has already been used' }, 409);

  const salt = newToken();
  const hash = await hashPassword(password, salt, PBKDF2_ITERATIONS);
  await env.DB.prepare(
    'UPDATE admin SET password_hash=?, password_salt=?, iterations=?, disabled=0 WHERE id=?')
    .bind(hash, salt, PBKDF2_ITERATIONS, inv.admin_id).run();

  await log(env, null, 'admin_claimed', { username: inv.username }, { username: inv.username });
  return json({ ok: true, username: inv.username, name: inv.display_name });
}

/**
 * Edit a person's details. Username is deliberately not editable: it is the
 * login, and it is the string already written into every `by` in the event
 * log, so changing it would quietly rewrite who did what.
 */
async function updateAdmin(env, id, request, actor) {
  const a = await env.DB.prepare('SELECT id,username FROM admin WHERE id=?').bind(id).first();
  if (!a) return json({ error: 'no such admin' }, 404);

  const body = await request.json().catch(() => ({}));
  const str = (v, max) => {
    if (v === null) return null;
    if (typeof v !== 'string') return undefined;
    const t = v.trim();
    return t ? t.slice(0, max) : null;
  };

  const name  = str(body.name, 80);
  const email = str(body.email, 160);
  const phone = str(body.phone, 40);

  if (name === '') return json({ error: 'a name cannot be empty' }, 400);
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
    return json({ error: 'that does not look like an email address' }, 400);

  const sets = [], vals = [];
  if (name  !== undefined && name !== null) { sets.push('display_name=?'); vals.push(name); }
  if (email !== undefined) { sets.push('email=?'); vals.push(email); }
  if (phone !== undefined) { sets.push('phone=?'); vals.push(phone); }
  if (!sets.length) return json({ error: 'nothing to change' }, 400);

  vals.push(id);
  await env.DB.prepare(`UPDATE admin SET ${sets.join(',')} WHERE id=?`).bind(...vals).run();
  await log(env, null, 'admin_edited',
            { username: a.username, fields: sets.map(x => x.split('=')[0]) }, actor);
  return json({ ok: true });
}

/**
 * Change your own password. Only your own, and only with the current one:
 * a hijacked session should not be able to lock the real person out, and
 * resetting someone else is what the one-time link is for.
 */
async function changeOwnPassword(env, request, actor) {
  if (actor.id === OWNER_ID)
    return json({ error: 'the break-glass password is a Worker secret — change it with ' +
                         'wrangler secret put ADMIN_PASSWORD' }, 400);

  const body = await request.json().catch(() => ({}));
  const current = typeof body.current === 'string' ? body.current : '';
  const next    = typeof body.next === 'string' ? body.next : '';
  if (next.length < MIN_PASSWORD)
    return json({ error: `password must be at least ${MIN_PASSWORD} characters` }, 400);

  const row = await env.DB.prepare(
    'SELECT password_hash,password_salt,iterations FROM admin WHERE id=?').bind(actor.id).first();
  if (!row?.password_hash) return json({ error: 'no password is set on this account' }, 400);

  const got = await hashPassword(current, row.password_salt, row.iterations);
  if (got !== row.password_hash) return json({ error: 'that is not your current password' }, 403);

  const salt = newToken();
  const hash = await hashPassword(next, salt, PBKDF2_ITERATIONS);
  await env.DB.prepare(
    'UPDATE admin SET password_hash=?, password_salt=?, iterations=? WHERE id=?')
    .bind(hash, salt, PBKDF2_ITERATIONS, actor.id).run();

  // Every other session of theirs goes, which is the point of changing it.
  await env.DB.prepare('DELETE FROM admin_session WHERE admin_id=?').bind(actor.id).run();
  await log(env, null, 'admin_password_changed', { username: actor.username }, actor);
  return json({ ok: true, signedOut: true });
}

/** Switch someone off without destroying the trail of what they did. */
async function setAdminDisabled(env, id, disabled, actor) {
  if (id === OWNER_ID) return json({ error: 'the break-glass owner cannot be disabled' }, 400);
  const a = await env.DB.prepare('SELECT username FROM admin WHERE id=?').bind(id).first();
  if (!a) return json({ error: 'no such admin' }, 404);

  await env.DB.prepare('UPDATE admin SET disabled=? WHERE id=?').bind(disabled ? 1 : 0, id).run();
  if (disabled) await env.DB.prepare('DELETE FROM admin_session WHERE admin_id=?').bind(id).run();
  await log(env, null, disabled ? 'admin_disabled' : 'admin_enabled', { username: a.username }, actor);
  return json({ ok: true });
}

/** Remove the person. Sessions and invites go with them, the log does not. */
async function deleteAdmin(env, id, actor) {
  if (id === OWNER_ID) return json({ error: 'the break-glass owner cannot be removed' }, 400);
  if (id === actor.id) return json({ error: 'you cannot remove yourself' }, 400);
  const a = await env.DB.prepare('SELECT username FROM admin WHERE id=?').bind(id).first();
  if (!a) return json({ error: 'no such admin' }, 404);

  // Foreign keys point at admin(id), so the children go first.
  await env.DB.batch([
    env.DB.prepare('DELETE FROM admin_session WHERE admin_id=?').bind(id),
    env.DB.prepare('DELETE FROM admin_invite WHERE admin_id=?').bind(id),
    env.DB.prepare('DELETE FROM admin WHERE id=?').bind(id),
  ]);
  await log(env, null, 'admin_removed', { username: a.username }, actor);
  return json({ ok: true });
}

/** Every booking on one day, with the slot grid and the day's closure state. */
async function day(env, url) {
  const date = url.searchParams.get('date');
  if (!date) return json({ error: 'date required' }, 400);

  const { results: bookings } = await env.DB.prepare(
    `SELECT b.id,b.status,b.slot_hour,b.slot_start_min,b.slot_minutes,b.riders,b.boards,b.day_passes,b.amount_cents,
            b.name,b.email,b.phone,b.emergency,b.experience,b.notes,b.minor,
            b.indemnity_status,b.payment_method,b.paid_at,b.paid_by,b.payment_kind,b.payment_note,
            b.booked_by,
            r.label AS rate_label
       FROM booking b JOIN rate r ON r.id = b.rate_id
      WHERE b.slot_date = ?
        AND b.status IN ('awaiting_payment','paid','awaiting_approval','confirmed')
      ORDER BY b.slot_start_min, b.created_at`).bind(date).all();

  // Who is actually riding, and whether each of them has signed. The day
  // sheet is what staff read at the gate, so a count is not enough.
  if (bookings.length) {
    const marks = bookings.map(() => '?').join(',');
    const { results: people } = await env.DB.prepare(
      `SELECT r.id,r.booking_id,r.position,r.name,r.dob,r.minor,r.indemnity_status,
              r.marketing_consent,r.checked_in_at,
              (SELECT s.medium FROM signature s
                WHERE s.rider_id = r.id AND s.role = 'participant') AS sig_medium,
              (SELECT s.photo_key FROM signature s
                WHERE s.rider_id = r.id AND s.role = 'participant') AS sig_photo
         FROM rider r WHERE r.booking_id IN (${marks})
        ORDER BY r.booking_id,r.position`).bind(...bookings.map(b => b.id)).all();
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
  const rideable = bookings.filter(b => ['confirmed', 'paid'].includes(b.status));
  const takings = rideable.reduce((n, b) => n + b.amount_cents, 0);
  // Money still to collect at the desk. Counted apart from takings, because a
  // day sheet that adds them together tells staff the till is fuller than it
  // is and nobody chases what is outstanding.
  const owed = rideable
    .filter(b => b.payment_method === 'arrival' && !b.paid_at)
    .reduce((n, b) => n + b.amount_cents, 0);

  const unsigned = bookings
    .filter(b => ['confirmed', 'paid', 'awaiting_approval'].includes(b.status))
    .reduce((n, b) => n + (b.riderList || []).filter(r => r.indemnity_status !== 'signed').length, 0);

  return json({
    date,
    closed: closed || null,
    weeklyClosed: weekday === Number(env.CLOSED_WEEKDAY || 1),
    bookings,
    totals: { riders, takings_cents: takings, owed_cents: owed,
              bookings: bookings.length, unsigned },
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
    `SELECT b.id,b.status,b.slot_date,b.slot_hour,b.slot_start_min,b.slot_minutes,b.riders,b.boards,b.day_passes,
            b.amount_cents,b.name,b.email,b.phone,b.minor,b.notes,
            b.indemnity_status,b.payment_provider,b.payment_ref,b.created_at,
            b.payment_method,b.paid_at,b.paid_by,b.payment_kind,b.payment_note,
            r.label AS rate_label
       FROM booking b JOIN rate r ON r.id = b.rate_id
       ${full}
      ORDER BY b.slot_date DESC, b.slot_start_min DESC, b.created_at DESC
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
    `SELECT b.id,b.slot_date,b.slot_hour,b.slot_start_min,b.slot_minutes,b.riders,b.boards,b.day_passes,b.amount_cents,
            b.name,b.email,b.phone,b.emergency,b.notes,b.minor,
            b.indemnity_status,b.created_at,r.label AS rate_label
       FROM booking b JOIN rate r ON r.id = b.rate_id
      WHERE b.status='awaiting_approval'
      ORDER BY b.slot_date, b.slot_start_min`).all();
  return json({ bookings: results });
}

async function decide(env, bookingId, approve, actor) {
  const r = await decideBooking(env, bookingId, approve);
  if (!r.ok) return json({ error: r.error }, r.code);
  await log(env, bookingId, approve ? 'admin_approved' : 'admin_declined', null, actor);
  return json({ ok: true, id: r.id, status: r.status });
}

async function closures(env) {
  const today = new Date().toISOString().slice(0, 10);
  const { results } = await env.DB.prepare(
    'SELECT day,reason FROM closure WHERE day >= ? ORDER BY day').bind(today).all();
  return json({ closures: results });
}

async function closeDay(env, request, actor) {
  const { day: d, reason } = await request.json().catch(() => ({}));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d || '')) return json({ error: 'day must be YYYY-MM-DD' }, 400);

  // Closing a day does not cancel what is already booked; say what is there
  // so the closure is not made blind.
  const booked = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM booking
      WHERE slot_date=? AND status IN ('confirmed','awaiting_approval','paid')`).bind(d).first();

  await env.DB.prepare('INSERT OR REPLACE INTO closure (day,reason) VALUES (?,?)')
    .bind(d, reason || null).run();
  await log(env, null, 'day_closed', { day: d, reason: reason || null, existing: booked?.n || 0 }, actor);
  return json({ ok: true, day: d, existingBookings: booked?.n || 0 });
}

async function openDay(env, url, actor) {
  const d = url.searchParams.get('day');
  if (!d) return json({ error: 'day required' }, 400);
  await env.DB.prepare('DELETE FROM closure WHERE day=?').bind(d).run();
  await log(env, null, 'day_opened', { day: d }, actor);
  return json({ ok: true, day: d });
}

/* ---------------------------------------------------------------- dispatch */

/* The one way another module asks "is this request a signed-in admin, and
   who?". The walk-in desk needs it: a walk-in is an ordinary booking, so it
   is made by the booking code in src/index.js rather than by a second copy of
   the rules here, but it still has to be a named member of staff making it.
   Exported rather than duplicated so there is one idea of an admin session,
   and so disabling somebody reaches the desk as it reaches everything else. */
export async function requireAdmin(env, request) {
  return whoami(env, readCookie(request, COOKIE));
}

export async function handleAdmin(env, request, url) {
  if (!env.ADMIN_PASSWORD) return json({ error: 'not found' }, 404);
  const p = url.pathname, m = request.method;

  if (p === '/api/admin/login' && m === 'POST') return login(env, request);
  if (p === '/api/admin/logout' && m === 'POST') {
    const token = readCookie(request, COOKIE);
    if (token) await env.DB.prepare('DELETE FROM admin_session WHERE token_hash=?')
      .bind(await sha256(token)).run();
    return json({ ok: true }, 200, { 'Set-Cookie': clearCookie() });
  }

  // Instagram sends the browser back here. It carries no admin cookie of its
  // own; the state nonce minted at connect time is what proves it is ours.
  if (p === '/api/admin/instagram/callback' && m === 'GET') return igCallback(env, url);

  // Claiming an invite happens before any session exists: the token is the
  // credential. Kept above the session gate for that reason.
  if (p === '/api/admin/invite/claim' && m === 'POST') return claimInvite(env, request);

  // ---- everything past here needs a live session
  const actor = await whoami(env, readCookie(request, COOKIE));
  if (!actor) return json({ error: 'unauthorised' }, 401);

  if (p === '/api/admin/session' && m === 'GET')
    return json({ ok: true, username: actor.username, name: actor.name,
                  owner: actor.id === OWNER_ID });

  if (p === '/api/admin/admins' && m === 'GET') return listAdmins(env);
  if (p === '/api/admin/admins' && m === 'POST') return inviteAdmin(env, request, url, actor);
  if (p === '/api/admin/password' && m === 'POST') return changeOwnPassword(env, request, actor);

  const edit = p.match(/^\/api\/admin\/admins\/([^/]+)$/);
  if (edit && m === 'PATCH') return updateAdmin(env, edit[1], request, actor);

  if (p === '/api/admin/instagram' && m === 'GET') return igStatus(env);
  if (p === '/api/admin/instagram/connect' && m === 'POST') {
    const r = await igConnect(env);
    return r.error ? json({ error: r.error }, 503) : json(r);
  }
  if (p === '/api/admin/instagram/refresh' && m === 'POST') {
    const t = await igRefreshToken(env, true);
    const f = await igRefreshFeed(env);
    return json({ token: t, feed: f });
  }
  if (p === '/api/admin/instagram' && m === 'DELETE') {
    await log(env, null, 'instagram_disconnected', null, actor);
    return igDisconnect(env);
  }

  // Who was at the park on a day, and who has not agreed to appear. Read
  // by the gallery tab before a photo from that day is published.
  if (p === '/api/admin/consent-day' && m === 'GET') return consentForDay(env, url);
  if (p === '/api/admin/takings' && m === 'GET') return takingsForDay(env, url);
  if (p === '/api/admin/gallery' && m === 'GET') return listGallery(env);
  if (p === '/api/admin/gallery' && m === 'POST') return uploadPhoto(env, request, url, actor);

  const photo = p.match(/^\/api\/admin\/gallery\/([^/]+)$/);
  if (photo && m === 'DELETE') return deletePhoto(env, photo[1], actor);
  if (photo && m === 'PATCH') return updatePhoto(env, photo[1], request);

  const shift = p.match(/^\/api\/admin\/gallery\/([^/]+)\/(up|down)$/);
  if (shift && m === 'POST') return movePhoto(env, shift[1], shift[2]);

  const flip = p.match(/^\/api\/admin\/admins\/([^/]+)\/(disable|enable)$/);
  if (flip && m === 'POST') return setAdminDisabled(env, flip[1], flip[2] === 'disable', actor);

  const drop = p.match(/^\/api\/admin\/admins\/([^/]+)$/);
  if (drop && m === 'DELETE') return deleteAdmin(env, drop[1], actor);
  if (p === '/api/admin/day' && m === 'GET') return day(env, url);

  // Recording a form signed on paper. It lives in src/signing.js with the
  // electronic path, so there is still exactly one place that knows how to
  // write a signature row and roll a rider up to signed.
  const paid = p.match(/^\/api\/admin\/bookings\/([\w-]+)\/paid$/);
  if (paid && m === 'POST') return markPaid(env, request, paid[1], actor);

  const paper = p.match(/^\/api\/admin\/riders\/([\w-]+)\/paper-waiver$/);
  if (paper && m === 'POST') return recordPaperSignature(env, request, paper[1], actor);

  // The photograph of the sheet. POST puts it in the private WAIVERS bucket
  // and must happen before the record that cites it; GET reads it back, and
  // only here — it is never served from /media/<key> like a gallery photo.
  const sheet = p.match(/^\/api\/admin\/riders\/([\w-]+)\/paper-sheet$/);
  if (sheet && m === 'POST') return uploadPaperSheet(env, request, sheet[1], actor);
  if (sheet && m === 'GET') return readPaperSheet(env, sheet[1]);
  if (p === '/api/admin/pending' && m === 'GET') return pending(env);
  if (p === '/api/admin/bookings' && m === 'GET') return bookings(env, url);
  if (p === '/api/admin/retention' && m === 'GET') return json(await assess(env));
  if (p === '/api/admin/closures' && m === 'GET') return closures(env);
  if (p === '/api/admin/closures' && m === 'POST') return closeDay(env, request, actor);
  if (p === '/api/admin/closures' && m === 'DELETE') return openDay(env, url, actor);

  if (p === '/api/admin/telegram/link' && m === 'POST') {
    // Bound to whoever is signed in and pressing the button. That is the whole
    // identity: the chat inherits a named admin without anyone typing a phone
    // number or an email into a chat.
    const r = await createInvite(env, 'admin', null, actor.id);
    if (!r.error) await log(env, null, 'telegram_invited', { for: actor.username }, actor);
    return r.error ? json({ error: r.error }, 503) : json({ ...r, who: actor.name || actor.username });
  }
  if (p === '/api/admin/telegram/chats' && m === 'GET') {
    const { results } = await env.DB.prepare(
      `SELECT l.chat_id, l.role, l.username, l.created_at, l.last_seen_at, c.email,
              l.admin_id, a.username AS admin_username, a.display_name AS admin_name,
              a.disabled AS admin_disabled
         FROM telegram_link l
         LEFT JOIN customer c ON c.id = l.customer_id
         LEFT JOIN admin a    ON a.id = l.admin_id
        ORDER BY l.role, l.created_at`).all();
    return json({ chats: results });
  }
  if (p === '/api/admin/telegram/chats' && m === 'DELETE') {
    const id = url.searchParams.get('chat');
    if (!id) return json({ error: 'chat required' }, 400);
    await env.DB.prepare('DELETE FROM telegram_link WHERE chat_id=?').bind(id).run();
    await log(env, null, 'telegram_unlinked', { chat: id }, actor);
    return json({ ok: true });
  }
  if (p === '/api/admin/telegram/setup' && m === 'GET') {
    const r = await webhookStatus(env);
    return r.ok ? json(r) : json({ error: r.error }, 503);
  }

  if (p === '/api/admin/telegram/setup' && m === 'POST') {
    const r = await registerWebhook(env);
    return r.ok ? json(r) : json({ error: r.error }, 503);
  }

  const decision = p.match(/^\/api\/admin\/bookings\/([^/]+)\/(approve|decline)$/);
  if (decision && m === 'POST') return decide(env, decision[1], decision[2] === 'approve', actor);

  const kill = p.match(/^\/api\/admin\/bookings\/([^/]+)\/cancel$/);
  if (kill && m === 'POST') {
    const r = await cancelBooking(env, kill[1]);
    if (r.ok) await log(env, kill[1], 'admin_cancelled', null, actor);
    return r.ok ? json({ ok: true, id: r.id, status: r.status }) : json({ error: r.error }, r.code);
  }

  return json({ error: 'not found' }, 404);
}
