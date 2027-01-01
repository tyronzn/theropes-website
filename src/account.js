/**
 * Customer accounts — sign in by emailed link.
 *
 * There is no password anywhere in this file, and that is the point: the
 * park sells a handful of sessions a year to any one person, so a password
 * is something they would forget and then message Tyron about. A link is
 * also one less secret to store: a stolen database contains no credential
 * that can be replayed, because only the SHA-256 of each token is kept.
 *
 * Bookings are not re-keyed onto an account. `booking.email` already exists
 * and is indexed, so signing in surfaces every booking ever made with that
 * address, including ones made long before accounts existed. The customer
 * row holds the person, not the bookings.
 *
 * Sessions live in D1 rather than in a self-signed cookie so that signing
 * out, and deleting an account, actually revoke access rather than waiting
 * for an expiry to pass.
 */

import { send, loginLinkHtml } from './email.js';
import { createInvite } from './telegram.js';

const enc = new TextEncoder();
const COOKIE = 'tr_customer';
const LINK_MINUTES = 15;           // how long an emailed link stays usable
const SESSION_DAYS = 30;
const MAX_PER_EMAIL = 5;           // link requests per address per hour
const MAX_PER_IP = 20;             // and per IP, so one person cannot spray
const RATE_WINDOW_MIN = 60;

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });

const now = () => new Date().toISOString();
const plus = ms => new Date(Date.now() + ms).toISOString();

async function log(env, kind, detail) {
  await env.DB.prepare('INSERT INTO event_log (booking_id,kind,detail,created_at) VALUES (?,?,?,?)')
    .bind(null, kind, detail ? JSON.stringify(detail) : null, now()).run();
}

/* ----------------------------------------------------------------- tokens */

const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const newToken = () => b64url(crypto.getRandomValues(new Uint8Array(32)));

async function hash(token) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(token));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** Lowercased and trimmed; this is the join key onto booking.email. */
const normalise = e => String(e || '').trim().toLowerCase();
const looksLikeEmail = e => /^[^@\s]+@[^@\s.]+\.[^@\s]+$/.test(e);

function readCookie(request, name) {
  const raw = request.headers.get('Cookie') || '';
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return null;
}

// SameSite=Lax, not Strict: the session is established by following a link
// out of a mail client, which is a cross-site navigation.
const setCookie = value =>
  `${COOKIE}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}`;
const clearCookie = () => `${COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;

/* ---------------------------------------------------------------- session */

async function currentCustomer(env, request) {
  const token = readCookie(request, COOKIE);
  if (!token) return null;
  const row = await env.DB.prepare(
    `SELECT c.id, c.email, c.name, c.phone, c.created_at
       FROM customer_session s JOIN customer c ON c.id = s.customer_id
      WHERE s.token_hash = ? AND s.expires_at > ?`).bind(await hash(token), now()).first();
  return row || null;
}

async function startSession(env, customerId) {
  const token = newToken();
  await env.DB.prepare(
    'INSERT INTO customer_session (token_hash,customer_id,expires_at,created_at) VALUES (?,?,?,?)')
    .bind(await hash(token), customerId, plus(SESSION_DAYS * 86400_000), now()).run();
  return token;
}

/* ------------------------------------------------------------------ login */

async function requestLink(env, request, url) {
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  const body = await request.json().catch(() => ({}));
  const email = normalise(body.email);

  // One answer for every outcome. Whether an address has an account, or any
  // bookings, is not something a stranger gets to probe for.
  const ok = () => json({ ok: true });
  if (!looksLikeEmail(email)) return json({ error: 'that does not look like an email address' }, 400);

  const since = new Date(Date.now() - RATE_WINDOW_MIN * 60_000).toISOString();
  const counts = await env.DB.prepare(
    `SELECT
       SUM(CASE WHEN json_extract(detail,'$.email') = ? THEN 1 ELSE 0 END) AS by_email,
       SUM(CASE WHEN json_extract(detail,'$.ip')    = ? THEN 1 ELSE 0 END) AS by_ip
       FROM event_log WHERE kind='login_link_sent' AND created_at > ?`)
    .bind(email, ip, since).first();
  if ((counts?.by_email || 0) >= MAX_PER_EMAIL || (counts?.by_ip || 0) >= MAX_PER_IP) {
    await log(env, 'login_link_throttled', { email, ip });
    return ok();                                   // throttled, still indistinguishable
  }

  const token = newToken();
  await env.DB.prepare(
    'INSERT INTO login_token (token_hash,email,expires_at,used_at,created_at) VALUES (?,?,?,NULL,?)')
    .bind(await hash(token), email, plus(LINK_MINUTES * 60_000), now()).run();

  const link = `${env.PUBLIC_ORIGIN || url.origin}/account/verify?token=${encodeURIComponent(token)}`;
  const sent = await send(env, {
    to: email,
    subject: 'The Ropes — your sign-in link',
    html: loginLinkHtml(link, LINK_MINUTES, env.PUBLIC_ORIGIN),
  });

  // A confirmation email that silently vanishes is a nuisance; a sign-in
  // link that silently vanishes is a locked door with no error on it. Say so.
  if (!sent) {
    // Nothing was delivered, so leave no usable token behind.
    await env.DB.prepare('DELETE FROM login_token WHERE token_hash=?').bind(await hash(token)).run();
    await log(env, 'login_link_failed', { email, reason: 'mail not configured or rejected' });
    return json({ error: 'email is not set up yet, so sign-in links cannot be sent' }, 503);
  }

  await log(env, 'login_link_sent', { email, ip });
  return ok();
}

/**
 * GET /account/verify?token=… — the link itself. Redirects either way, so
 * the token never stays in the address bar, and carries no referrer.
 */
export async function verifyLink(env, request, url) {
  const home = env.PUBLIC_ORIGIN || url.origin;
  const bounce = (to, headers = {}) =>
    new Response(null, {
      status: 302,
      headers: { Location: to, 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store', ...headers },
    });

  const token = url.searchParams.get('token');
  if (!token) return bounce(`${home}/account?error=link`);

  const row = await env.DB.prepare(
    'SELECT token_hash,email,expires_at,used_at FROM login_token WHERE token_hash=?')
    .bind(await hash(token)).first();
  if (!row || row.used_at || row.expires_at <= now()) return bounce(`${home}/account?error=link`);

  // Burn it first. Two clicks on the same link — a mail client prefetching,
  // say — must not both mint a session.
  const burn = await env.DB.prepare('UPDATE login_token SET used_at=? WHERE token_hash=? AND used_at IS NULL')
    .bind(now(), row.token_hash).run();
  if (!burn.meta.changes) return bounce(`${home}/account?error=link`);

  let customer = await env.DB.prepare('SELECT id FROM customer WHERE email=?').bind(row.email).first();
  if (!customer) {
    // Carry across whatever they last told us, so the account is not blank.
    const last = await env.DB.prepare(
      'SELECT name,phone FROM booking WHERE lower(email)=? ORDER BY created_at DESC LIMIT 1')
      .bind(row.email).first();
    const id = 'cus_' + b64url(crypto.getRandomValues(new Uint8Array(9)));
    await env.DB.prepare(
      'INSERT INTO customer (id,email,name,phone,created_at,last_seen_at) VALUES (?,?,?,?,?,?)')
      .bind(id, row.email, last?.name || null, last?.phone || null, now(), now()).run();
    await log(env, 'account_created', { email: row.email });
    customer = { id };
  } else {
    await env.DB.prepare('UPDATE customer SET last_seen_at=? WHERE id=?').bind(now(), customer.id).run();
  }

  await log(env, 'account_login', { email: row.email });
  return bounce(`${home}/account`, { 'Set-Cookie': setCookie(await startSession(env, customer.id)) });
}

/* --------------------------------------------------------------- the self */

async function myBookings(env, me) {
  const { results } = await env.DB.prepare(
    // A non-public rate label (the Home Towers member bands) must never reach
    // a customer-facing surface. It is swapped for a neutral one here in SQL
    // rather than in the template, so the label never leaves the database and
    // a later caller of this query cannot leak it by accident.
    `SELECT b.id,b.status,b.slot_date,b.slot_hour,b.slot_start_min,b.slot_minutes,b.riders,b.boards,b.day_passes,
            b.amount_cents,b.indemnity_status,b.created_at,
            b.payment_method,b.paid_at,
            CASE WHEN r.public = 1 THEN r.label ELSE 'Member session' END AS rate_label
       FROM booking b JOIN rate r ON r.id = b.rate_id
      WHERE lower(b.email) = ?
      ORDER BY b.slot_date DESC, b.slot_start_min DESC`).bind(me.email).all();

  // Each rider's own check-in code. The confirmation email carries these too,
  // but a customer who has lost that email can still get to them here.
  if (results.length) {
    const marks = results.map(() => '?').join(',');
    const { results: people } = await env.DB.prepare(
      `SELECT booking_id,position,name,minor,indemnity_status,checked_in_at,checkin_token
         FROM rider WHERE booking_id IN (${marks})
        ORDER BY booking_id,position`).bind(...results.map(b => b.id)).all();
    const by = new Map();
    for (const r of people) {
      if (!by.has(r.booking_id)) by.set(r.booking_id, []);
      by.get(r.booking_id).push(r);
    }
    for (const b of results) b.riderList = by.get(b.id) || [];
  }

  return json({ bookings: results });
}

/**
 * Deleting an account removes the person and their sessions. It does not
 * delete their bookings: those are kept for the period published at
 * /legal#data, which exists for reasons — a signed indemnity is evidence —
 * that outlive somebody's wish to close an account. The page says so.
 */
async function deleteAccount(env, me) {
  await env.DB.prepare('DELETE FROM telegram_link WHERE customer_id=?').bind(me.id).run();
  await env.DB.prepare('DELETE FROM customer_session WHERE customer_id=?').bind(me.id).run();
  await env.DB.prepare('DELETE FROM login_token WHERE email=?').bind(me.email).run();
  await env.DB.prepare('DELETE FROM customer WHERE id=?').bind(me.id).run();
  await log(env, 'account_deleted', { email: me.email });
  return json({ ok: true }, 200, { 'Set-Cookie': clearCookie() });
}

/* ---------------------------------------------------------------- dispatch */

export async function handleAccount(env, request, url) {
  const p = url.pathname, m = request.method;

  if (p === '/api/account/login-link' && m === 'POST') return requestLink(env, request, url);

  if (p === '/api/account/logout' && m === 'POST') {
    const token = readCookie(request, COOKIE);
    if (token) await env.DB.prepare('DELETE FROM customer_session WHERE token_hash=?')
      .bind(await hash(token)).run();
    return json({ ok: true }, 200, { 'Set-Cookie': clearCookie() });
  }

  const me = await currentCustomer(env, request);
  if (!me) return json({ error: 'not signed in' }, 401);

  if (p === '/api/me' && m === 'GET')
    return json({ email: me.email, name: me.name, phone: me.phone, since: me.created_at });
  if (p === '/api/me/bookings' && m === 'GET') return myBookings(env, me);
  if (p === '/api/me/telegram-link' && m === 'POST') {
    const r = await createInvite(env, 'customer', me.id);
    return r.error ? json({ error: r.error }, 503) : json(r);
  }
  if (p === '/api/me/telegram' && m === 'DELETE') {
    await env.DB.prepare('DELETE FROM telegram_link WHERE customer_id=?').bind(me.id).run();
    return json({ ok: true });
  }
  if (p === '/api/me/telegram' && m === 'GET') {
    const row = await env.DB.prepare(
      'SELECT username,created_at FROM telegram_link WHERE customer_id=?').bind(me.id).first();
    return json({ connected: !!row, username: row?.username || null });
  }
  if (p === '/api/me' && m === 'DELETE') return deleteAccount(env, me);

  return json({ error: 'not found' }, 404);
}

/** Housekeeping for the five-minute cron: drop what has lapsed. */
export async function sweepAccountTokens(env) {
  const t = now();
  const a = await env.DB.prepare('DELETE FROM login_token WHERE expires_at < ?').bind(t).run();
  const b = await env.DB.prepare('DELETE FROM customer_session WHERE expires_at < ?').bind(t).run();
  return { tokens: a.meta.changes || 0, sessions: b.meta.changes || 0 };
}
