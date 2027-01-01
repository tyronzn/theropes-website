/**
 * Telegram bot — staff manage the day, riders see and question their own
 * bookings.
 *
 * Nobody types a password into a chat window. Both roles bind the same way:
 * a one-time deep link, generated from a page they are already signed in to
 * (/admin for staff, /account for a rider), carries a token that says which
 * role it grants. The bot burns the token and remembers the chat. A chat
 * that has never been bound can do nothing but ask for help.
 *
 * A chat can hold both at once. Binding a rider account never costs a chat
 * its staff role, and being made staff never costs it its account — the
 * owner runs the park and rides it from the same chat, and a silent
 * demotion would take away /approve with nothing said.
 *
 * The bot is not a second source of truth. Approving, declining and
 * cancelling call the same functions as the admin web view, so the rule that
 * matters — a declined or cancelled seat goes back to the Slot object — is
 * written once.
 *
 * Refunds are deliberately NOT automated. /legal#cancellations is a promise
 * about money; a rider asking to cancel raises it with staff rather than
 * moving it. The bot tells both sides exactly that.
 */

import { decideBooking, cancelBooking } from './bookingops.js';
import { checkIn } from './checkin.js';
import { hhmm, rangeOf, startOf } from './session.js';

const enc = new TextEncoder();
const INVITE_MINUTES = 15;
const API = 'https://api.telegram.org/bot';

const now = () => new Date().toISOString();
const plus = ms => new Date(Date.now() + ms).toISOString();

const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function sha256hex(s) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function log(env, bookingId, kind, detail) {
  await env.DB.prepare('INSERT INTO event_log (booking_id,kind,detail,created_at) VALUES (?,?,?,?)')
    .bind(bookingId, kind, detail ? JSON.stringify(detail) : null, now()).run();
}

/* -------------------------------------------------------------- bot API */

async function tg(env, method, body) {
  const res = await fetch(`${API}${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const j = await res.json().catch(() => ({}));
  if (!j.ok) console.error('telegram', method, res.status, JSON.stringify(j).slice(0, 300));
  return j;
}

const say = (env, chatId, text) =>
  tg(env, 'sendMessage', { chat_id: chatId, text, disable_web_page_preview: true });

/**
 * Telegram is told to stamp every delivery with this, and anything without it
 * is not Telegram. Derived from the bot token so there is no second secret to
 * set and forget.
 */
export const webhookSecret = env => sha256hex('tr-telegram:' + env.TELEGRAM_BOT_TOKEN);

let cachedUsername = null;
async function botUsername(env) {
  if (cachedUsername) return cachedUsername;
  const me = await tg(env, 'getMe', {});
  cachedUsername = me?.result?.username || null;
  return cachedUsername;
}

/* ------------------------------------------------------------- invites */

/** A one-time deep link that binds whichever chat follows it. */
export async function createInvite(env, role, customerId = null, adminId = null) {
  if (!env.TELEGRAM_BOT_TOKEN) return { error: 'the bot is not set up yet' };
  const user = await botUsername(env);
  if (!user) return { error: 'the bot token was rejected by Telegram' };

  const token = b64url(crypto.getRandomValues(new Uint8Array(24)));   // 32 chars, fits ?start=
  await env.DB.prepare(
    `INSERT INTO telegram_invite (token_hash,role,customer_id,admin_id,expires_at,used_at,created_at)
     VALUES (?,?,?,?,?,NULL,?)`)
    .bind(await sha256hex(token), role, customerId, role === 'admin' ? adminId : null,
          plus(INVITE_MINUTES * 60_000), now()).run();

  return { url: `https://t.me/${user}?start=${token}`, minutes: INVITE_MINUTES };
}

async function redeem(env, chatId, username, token) {
  const hash = await sha256hex(token);
  const inv = await env.DB.prepare(
    'SELECT token_hash,role,customer_id,admin_id,expires_at,used_at FROM telegram_invite WHERE token_hash=?')
    .bind(hash).first();
  if (!inv || inv.used_at || inv.expires_at <= now()) return null;

  const burn = await env.DB.prepare(
    'UPDATE telegram_invite SET used_at=? WHERE token_hash=? AND used_at IS NULL')
    .bind(now(), hash).run();
  if (!burn.meta.changes) return null;

  // One chat can be both. Staff is never given up by connecting a rider
  // account, and an account is never given up by being made staff: the owner
  // runs the park and rides it from the same chat.
  await env.DB.prepare(
    `INSERT INTO telegram_link (chat_id,role,customer_id,admin_id,username,created_at,last_seen_at)
     VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(chat_id) DO UPDATE SET
       role        = CASE WHEN excluded.role = 'admin' THEN 'admin' ELSE telegram_link.role END,
       customer_id = COALESCE(excluded.customer_id, telegram_link.customer_id),
       admin_id    = COALESCE(excluded.admin_id, telegram_link.admin_id),
       username    = excluded.username,
       last_seen_at= excluded.last_seen_at`)
    .bind(String(chatId), inv.role, inv.customer_id, inv.admin_id, username || null, now(), now()).run();

  const link = await env.DB.prepare('SELECT role,customer_id,admin_id FROM telegram_link WHERE chat_id=?')
    .bind(String(chatId)).first();

  await log(env, null, 'telegram_linked',
    { granted: inv.role, chat: String(chatId), role: link?.role, account: !!link?.customer_id,
      admin: link?.admin_id || null });
  return { ...inv, link: link || { role: inv.role, customer_id: inv.customer_id } };
}

/* ----------------------------------------------------------- formatting */

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function shortDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return `${DAYS[dt.getUTCDay()]} ${d} ${MONTHS[m - 1]} ${y}`;
}
const slotOf = b => `${shortDate(b.slot_date)}, ${rangeOf(b)}`;
const rand = c => c ? 'R' + (c / 100).toFixed(0) : 'no charge';
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');

const STATUS = {
  confirmed: 'confirmed', paid: 'paid', awaiting_approval: 'awaiting approval',
  awaiting_payment: 'payment not finished', cancelled: 'cancelled',
  expired: 'expired', held: 'holding',
};

function bookingLine(b) {
  const bits = [b.rate_label, `${b.riders} rider${b.riders === 1 ? '' : 's'}`];
  if (b.boards) bits.push(`${b.boards} board${b.boards === 1 ? '' : 's'}`);
  if (b.day_passes) bits.push(`${b.day_passes} day pass${b.day_passes === 1 ? '' : 'es'}`);
  return `${b.id} — ${slotOf(b)}\n  ${bits.join(' · ')} · ${rand(b.amount_cents)} · ${STATUS[b.status] || b.status}`;
}

/* -------------------------------------------------------- admin commands */

async function adminDay(env, chatId, date) {
  const { results } = await env.DB.prepare(
    `SELECT b.id,b.status,b.slot_hour,b.slot_start_min,b.slot_minutes,b.riders,b.boards,b.day_passes,b.amount_cents,
            b.name,b.phone,b.minor,b.indemnity_status,r.label AS rate_label
       FROM booking b JOIN rate r ON r.id=b.rate_id
      WHERE b.slot_date=? AND b.status IN ('awaiting_payment','paid','awaiting_approval','confirmed')
      ORDER BY b.slot_start_min, b.created_at`).bind(date).all();

  const closed = await env.DB.prepare('SELECT reason FROM closure WHERE day=?').bind(date).first();
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  const head = [`${shortDate(date)}`];
  if (closed) head.push(`CLOSED${closed.reason ? ' — ' + closed.reason : ''}`);
  else if (weekday === Number(env.CLOSED_WEEKDAY || 1)) head.push('Closed (weekly closed day)');

  if (!results.length) return say(env, chatId, head.join('\n') + '\n\nNobody booked.');

  const riders = results.filter(b => b.status === 'confirmed').reduce((n, b) => n + b.riders, 0);
  const takings = results.filter(b => ['confirmed', 'paid'].includes(b.status))
    .reduce((n, b) => n + b.amount_cents, 0);

  const lines = results.map(b =>
    `${hhmm(startOf(b))}  ${b.name}${b.minor ? ' (under 18)' : ''}\n` +
    `  ${b.id} · ${b.riders} rider${b.riders === 1 ? '' : 's'} · ${b.rate_label} · ${STATUS[b.status] || b.status}\n` +
    `  ${b.phone} · indemnity ${b.indemnity_status}`);

  return say(env, chatId,
    `${head.join('\n')}\n\n${lines.join('\n\n')}\n\n` +
    `${results.length} booking${results.length === 1 ? '' : 's'} · ${riders} confirmed rider${riders === 1 ? '' : 's'} · ${rand(takings)} taken`);
}

async function adminPending(env, chatId) {
  const { results } = await env.DB.prepare(
    `SELECT b.id,b.slot_date,b.slot_hour,b.slot_start_min,b.slot_minutes,b.riders,b.boards,b.day_passes,b.amount_cents,
            b.name,b.phone,b.status,r.label AS rate_label
       FROM booking b JOIN rate r ON r.id=b.rate_id
      WHERE b.status='awaiting_approval' ORDER BY b.slot_date,b.slot_start_min`).all();
  if (!results.length) return say(env, chatId, 'Nothing waiting on approval.');
  return say(env, chatId,
    'Waiting on approval:\n\n' +
    results.map(b => `${bookingLine(b)}\n  ${b.name} · ${b.phone}`).join('\n\n') +
    '\n\nApprove with /approve <ref>, turn down with /decline <ref>.');
}

/* ----------------------------------------------------- customer commands */

async function myBookings(env, chatId, customerId) {
  const c = await env.DB.prepare('SELECT email,name FROM customer WHERE id=?').bind(customerId).first();
  if (!c) return say(env, chatId, 'That account no longer exists. Reconnect from theropes.co.za/account.');

  const { results } = await env.DB.prepare(
    // Rider-facing, so a non-public member label is swapped out in SQL. The
    // staff queries above deliberately keep the real label: staff are who the
    // internal rate is for.
    `SELECT b.id,b.status,b.slot_date,b.slot_hour,b.slot_start_min,b.slot_minutes,b.riders,b.boards,b.day_passes,
            b.amount_cents,
            CASE WHEN r.public = 1 THEN r.label ELSE 'Member session' END AS rate_label
       FROM booking b JOIN rate r ON r.id=b.rate_id
      WHERE lower(b.email)=? ORDER BY b.slot_date DESC, b.slot_start_min DESC`).bind(c.email).all();
  if (!results.length)
    return say(env, chatId, 'Nothing booked yet. Grab a slot at theropes.co.za/book');

  const today = new Date().toISOString().slice(0, 10);
  const live = ['confirmed', 'paid', 'awaiting_approval', 'awaiting_payment', 'held'];
  const up = results.filter(b => b.slot_date >= today && live.includes(b.status))
    .sort((a, b) => a.slot_date.localeCompare(b.slot_date) || startOf(a) - startOf(b));
  const past = results.filter(b => !up.includes(b)).slice(0, 10);

  const parts = [];
  if (up.length) parts.push('COMING UP\n\n' + up.map(bookingLine).join('\n\n'));
  if (past.length) parts.push('EARLIER\n\n' + past.map(bookingLine).join('\n\n'));
  return say(env, chatId, parts.join('\n\n') +
    '\n\nNeed to change one? /cancel <ref> puts it to staff.');
}

/**
 * A rider cannot cancel their own booking here. Within 24 hours the published
 * policy allows a move but not a refund, and outside it a refund is owed —
 * neither is a decision a chat command should make on Tyron's behalf.
 */
async function requestCancel(env, chatId, customerId, ref) {
  const c = await env.DB.prepare('SELECT email,name FROM customer WHERE id=?').bind(customerId).first();
  const b = await env.DB.prepare(
    `SELECT b.*, r.label AS rate_label FROM booking b JOIN rate r ON r.id=b.rate_id
      WHERE b.id=? AND lower(b.email)=?`).bind(ref, c?.email || '').first();
  if (!b) return say(env, chatId, `No booking ${ref} on your account. /bookings lists them.`);
  if (['cancelled', 'expired'].includes(b.status))
    return say(env, chatId, `${ref} is already ${STATUS[b.status]}.`);

  await log(env, ref, 'cancel_requested', { by: 'customer', chat: String(chatId) });
  await notifyAdmins(env,
    `Cancellation asked for\n\n${bookingLine(b)}\n  ${b.name} · ${b.phone} · ${b.email}\n\n` +
    `Cancel it with /cancel ${ref}, or talk to them first.`);

  return say(env, chatId,
    `Asked staff to cancel ${ref}.\n\n${slotOf(b)}\n\n` +
    'They will come back to you. What you get back depends on how much notice you have given — ' +
    'the rules are at theropes.co.za/legal#cancellations');
}

export async function notifyAdmins(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN) return 0;
  const { results } = await env.DB.prepare("SELECT chat_id FROM telegram_link WHERE role='admin'").all();
  for (const r of results) await say(env, r.chat_id, text);
  return results.length;
}

/* ------------------------------------------------------------- dispatch */

const ADMIN_HELP =
  'Staff commands\n\n' +
  'Checking a rider in: point your phone\u2019s normal camera at the QR on their ' +
  'ticket. It opens this chat and checks them in. There is no scan button here \u2014 ' +
  'a bot cannot open your camera, so the camera does the scanning and this does the ' +
  'deciding. If their phone is flat, use /checkin below.\n\n' +
  '/today — who is riding today\n' +
  '/day YYYY-MM-DD — any other day\n' +
  '/pending — Home Towers guests waiting\n' +
  '/approve <ref> — let a guest booking through\n' +
  '/decline <ref> — turn it down and free the seat\n' +
  '/cancel <ref> — cancel any booking and free the seat\n' +
  '/checkin <ref> \u2014 who is on it and who has signed\n' +
  '/checkin <ref> <n> \u2014 check that rider in by hand\n' +
  '/close YYYY-MM-DD [reason] — shut a day\n' +
  '/open YYYY-MM-DD — open it again\n' +
  '/whoami — what this chat is bound to\n\n' +
  'Refunds are not automated. Cancelling frees the seat; the money is yours to settle.';

const GUEST_HELP =
  'Your bookings\n\n' +
  '/bookings — what you have coming up, and what you have ridden\n' +
  '/cancel <ref> — ask staff to cancel one\n' +
  '/whoami — what this chat is bound to\n\n' +
  'Book a slot at theropes.co.za/book';

const OWN_HELP =
  'Your own bookings\n\n' +
  '/bookings \u2014 what you have booked yourself';

/** Staff keep the staff list; a chat with an account also gets /bookings. */
const helpFor = link => link.role === 'admin'
  ? (link.customer_id ? ADMIN_HELP + '\n\n' + OWN_HELP : ADMIN_HELP)
  : GUEST_HELP;

/** One wording for a verdict, whether it arrived by scan or by typing. */
function checkinReply(res) {
  const r = res.rider;
  if (!r) return 'That code is not one of ours.';
  const where = `${r.name} \u2014 ${shortDate(r.slot_date)} at ${rangeOf(r)}`;
  const who = `${r.booking_id} \u00b7 rider ${r.position} of ${r.riders}`
    + (r.minor ? ' \u00b7 under 18, parent must be at the park' : '');

  // Money owed is the one thing a yes still has to shout about: this is the
  // desk, and it is the last moment the park can collect.
  if (res.ok) {
    return `\u2713 CHECKED IN\n\n${where}\n${who}`
      + (res.dueNote ? `\n\n\u26a0 ${res.dueNote.toUpperCase()}` : '');
  }
  return `\u2715 NOT CHECKED IN\n\n${where}\n${who}\n\n${res.reason}`;
}

/** The riders on one booking and where each of them stands. */
async function checkinList(env, chatId, ref) {
  const b = await env.DB.prepare(
    'SELECT id,status,slot_date,slot_hour,slot_start_min,slot_minutes,riders FROM booking WHERE id=?').bind(ref).first();
  if (!b) return say(env, chatId, `No booking ${ref}.`);

  const { results } = await env.DB.prepare(
    `SELECT position,name,minor,indemnity_status,checked_in_at
       FROM rider WHERE booking_id=? ORDER BY position`).bind(ref).all();
  if (!results.length) {
    return say(env, chatId,
      `${ref} has no rider details \u2014 it was taken before they were collected.`);
  }

  const lines = results.map(r => {
    const state = r.checked_in_at ? 'checked in ' + String(r.checked_in_at).slice(11, 16)
      : r.indemnity_status === 'signed' ? 'signed, not in yet'
      : r.indemnity_status === 'declined' ? 'REFUSED THE INDEMNITY'
      : r.indemnity_status === 'sent' ? 'NOT SIGNED'
      : 'indemnity not sent';
    return `${r.position}. ${r.name}${r.minor ? ' (under 18)' : ''} \u2014 ${state}`;
  });

  return say(env, chatId,
    `${ref} \u00b7 ${shortDate(b.slot_date)} at ${rangeOf(b)} \u00b7 `
    + `${b.status.replace(/_/g, ' ')}\n\n${lines.join('\n')}\n\n`
    + `/checkin ${ref} <number> to check one in.`);
}

async function dispatch(env, msg) {
  const chatId = msg.chat?.id;
  if (!chatId) return;
  const text = (msg.text || '').trim();
  if (!text.startsWith('/')) return;

  const [rawCmd, ...args] = text.split(/\s+/);
  const cmd = rawCmd.split('@')[0].toLowerCase();
  const link = await env.DB.prepare(
    `SELECT l.role, l.customer_id, l.admin_id, a.username AS admin_username,
            a.display_name AS admin_name, a.disabled AS admin_disabled
       FROM telegram_link l LEFT JOIN admin a ON a.id = l.admin_id
      WHERE l.chat_id = ?`)
    .bind(String(chatId)).first();

  // A chat bound to someone who has since been disabled is no longer staff.
  // Disabling a person has to mean it everywhere, not only on the web.
  if (link && link.role === 'admin' && link.admin_disabled) {
    return say(env, chatId, 'This staff chat has been switched off. Ask Tyron for a new link.');
  }

  // Who the log should name for anything this chat does.
  const by = link?.admin_username || msg.from?.username || `chat ${chatId}`;

  if (cmd === '/start') {
    // A scanned ticket. Staff only: the token on a ticket reads that ticket,
    // it does not let whoever holds it wave themselves through.
    if (args[0] && args[0].startsWith('chk_')) {
      if (!link || link.role !== 'admin') {
        return say(env, chatId,
          'That is a rider ticket. Only staff can check riders in \u2014 ask at the container.');
      }
      const token = args[0].slice(4);
      const res = await checkIn(env, token, by);
      return say(env, chatId, checkinReply(res));
    }
    if (args[0]) {
      const inv = await redeem(env, chatId, msg.from?.username, args[0]);
      if (!inv) return say(env, chatId,
        'That link has expired or has already been used. Generate a fresh one from the website.');
      const l = inv.link;
      const opener = inv.role === 'admin' ? 'Connected as staff.'
        : l.role === 'admin' ? 'Connected to your account. This chat stays bound as staff.'
        : 'Connected.';
      return say(env, chatId, opener + '\n\n' + helpFor(l));
    }
    if (link) return say(env, chatId, helpFor(link));
    return say(env, chatId,
      'This bot only talks to people it knows.\n\n' +
      'Riders: open theropes.co.za/account, sign in, and press Connect Telegram.\n' +
      'Staff: the same button is on theropes.co.za/admin.');
  }

  if (!link) return say(env, chatId, 'Connect this chat first — send /start.');
  await env.DB.prepare('UPDATE telegram_link SET last_seen_at=? WHERE chat_id=?')
    .bind(now(), String(chatId)).run();

  if (cmd === '/help') return say(env, chatId, helpFor(link));
  if (cmd === '/whoami') {
    const who = link.customer_id
      ? (await env.DB.prepare('SELECT email FROM customer WHERE id=?')
          .bind(link.customer_id).first())?.email || 'an account that no longer exists'
      : null;
    if (link.role === 'admin') {
      // Name the admin. This is how someone checks a reconnect worked without
      // anyone having to go and read the database for them.
      const named = link.admin_name || link.admin_username;
      const staff = named
        ? `This chat is bound as staff, as ${named}. What it does is logged under that name.`
        : 'This chat is bound as staff, but not to a named person yet — actions are logged ' +
          'against your Telegram handle. Make a fresh staff link on theropes.co.za/admin to fix that.';
      return say(env, chatId, who ? `${staff}\n\nIt is also bound to ${who}.` : staff);
    }
    return say(env, chatId, `This chat is bound to ${who}.`);
  }

  /* ---- rider ---- */
  // Anyone with an account attached can list their own bookings, staff
  // included. /cancel stays staff's when the chat is staff: they may really
  // cancel it, so asking themselves to would be theatre.
  if (cmd === '/bookings' && link.customer_id) return myBookings(env, chatId, link.customer_id);
  if (link.role !== 'admin') {
    if (cmd === '/cancel') {
      if (!args[0]) return say(env, chatId, 'Which one? /cancel TR-12345');
      return requestCancel(env, chatId, link.customer_id, args[0].toUpperCase());
    }
    return say(env, chatId, GUEST_HELP);
  }

  /* ---- staff ---- */
  if (cmd === '/today') return adminDay(env, chatId, new Date().toISOString().slice(0, 10));
  if (cmd === '/day') {
    if (!isDate(args[0])) return say(env, chatId, 'Which day? /day 2027-01-16');
    return adminDay(env, chatId, args[0]);
  }
  if (cmd === '/pending') return adminPending(env, chatId);

  if (cmd === '/approve' || cmd === '/decline') {
    if (!args[0]) return say(env, chatId, `Which one? ${cmd} TR-12345`);
    const r = await decideBooking(env, args[0].toUpperCase(), cmd === '/approve', 'telegram', by);
    if (!r.ok) return say(env, chatId, `${args[0].toUpperCase()}: ${r.error}`);
    await tellRider(env, r.booking, cmd === '/approve'
      ? `Good news — ${r.id} is approved.\n\n${slotOf(r.booking)}\n\nSee you on the water.`
      : `${r.id} was not approved.\n\n${slotOf(r.booking)}\n\n` +
        'An unapproved Home Towers guest booking is refunded in full — staff will sort that out.');
    return say(env, chatId, `${r.id} is ${r.status}.` +
      (cmd === '/decline' ? ' Seat released. Remember the full refund.' : ''));
  }

  if (cmd === '/cancel') {
    if (!args[0]) return say(env, chatId, 'Which one? /cancel TR-12345');
    const r = await cancelBooking(env, args[0].toUpperCase(), 'telegram', by);
    if (!r.ok) return say(env, chatId, `${args[0].toUpperCase()}: ${r.error}`);
    await tellRider(env, r.booking,
      `${r.id} has been cancelled.\n\n${slotOf(r.booking)}\n\n` +
      'Staff will be in touch about anything owed — theropes.co.za/legal#cancellations');
    return say(env, chatId,
      `${r.id} cancelled and the seat is back. Any refund is yours to settle — see /legal#cancellations.`);
  }

  if (cmd === '/checkin') {
    if (!args[0]) return say(env, chatId, 'Which booking? /checkin TR-12345');
    const ref = args[0].toUpperCase();
    if (!args[1]) return checkinList(env, chatId, ref);

    const pos = Number(args[1]);
    if (!Number.isInteger(pos) || pos < 1) {
      return say(env, chatId, 'Which rider? /checkin TR-12345 2');
    }
    const r = await env.DB.prepare(
      'SELECT checkin_token FROM rider WHERE booking_id=? AND position=?').bind(ref, pos).first();
    if (!r?.checkin_token) return say(env, chatId, `No rider ${pos} on ${ref}.`);
    const res = await checkIn(env, r.checkin_token, by);
    return say(env, chatId, checkinReply(res));
  }

  if (cmd === '/close') {
    if (!isDate(args[0])) return say(env, chatId, 'Which day? /close 2027-01-16 weather');
    const reason = args.slice(1).join(' ') || null;
    const booked = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM booking WHERE slot_date=?
        AND status IN ('confirmed','awaiting_approval','paid')`).bind(args[0]).first();
    await env.DB.prepare('INSERT OR REPLACE INTO closure (day,reason) VALUES (?,?)')
      .bind(args[0], reason).run();
    await log(env, null, 'day_closed', { day: args[0], reason, existing: booked?.n || 0, via: 'telegram' });
    return say(env, chatId, `${shortDate(args[0])} is closed.` +
      (booked?.n ? `\n\nWarning: ${booked.n} booking${booked.n === 1 ? '' : 's'} already on that day. Closing does not cancel them.` : ''));
  }

  if (cmd === '/open') {
    if (!isDate(args[0])) return say(env, chatId, 'Which day? /open 2027-01-16');
    await env.DB.prepare('DELETE FROM closure WHERE day=?').bind(args[0]).run();
    await log(env, null, 'day_opened', { day: args[0], via: 'telegram' });
    return say(env, chatId, `${shortDate(args[0])} is open again.`);
  }

  return say(env, chatId, ADMIN_HELP);
}

/** Message the rider's own chat, if they have ever connected one. */
async function tellRider(env, booking, text) {
  if (!booking?.email) return;
  const row = await env.DB.prepare(
    `SELECT l.chat_id FROM telegram_link l JOIN customer c ON c.id=l.customer_id
      WHERE l.customer_id IS NOT NULL AND lower(c.email)=?`).bind(String(booking.email).toLowerCase()).first();
  if (row) await say(env, row.chat_id, text);
}

export async function handleTelegramWebhook(env, request) {
  // Always 200. Telegram retries anything else, and a retry storm on a bug
  // is worse than a dropped message.
  const ok = () => new Response('ok');
  if (!env.TELEGRAM_BOT_TOKEN) return ok();

  const given = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
  if (given !== await webhookSecret(env)) return new Response('forbidden', { status: 403 });

  try {
    const update = await request.json();
    const msg = update.message || update.edited_message;
    if (msg) await dispatch(env, msg);
  } catch (e) {
    console.error('telegram dispatch', e);
  }
  return ok();
}

/** Point Telegram at us. Called from the admin view so no token is retyped. */
export async function registerWebhook(env) {
  if (!env.TELEGRAM_BOT_TOKEN) return { ok: false, error: 'TELEGRAM_BOT_TOKEN is not set' };
  const url = `${env.PUBLIC_ORIGIN}/api/webhooks/telegram`;
  const r = await tg(env, 'setWebhook', {
    url,
    secret_token: await webhookSecret(env),
    allowed_updates: ['message'],
    drop_pending_updates: true,
  });
  if (!r.ok) return { ok: false, error: r.description || 'Telegram refused the webhook' };
  const me = await tg(env, 'getMe', {});
  return { ok: true, url, bot: me?.result?.username || null };
}

/**
 * What Telegram itself believes, so the admin view can stop presenting a job
 * that is already done as an outstanding step. `last_error_message` is the
 * valuable part: a webhook can be registered and still be failing every
 * delivery, and nothing else in this project would ever say so.
 */
export async function webhookStatus(env) {
  if (!env.TELEGRAM_BOT_TOKEN) return { ok: false, error: 'TELEGRAM_BOT_TOKEN is not set' };
  const want = `${env.PUBLIC_ORIGIN}/api/webhooks/telegram`;
  const r = await tg(env, 'getWebhookInfo', {});
  if (!r.ok) return { ok: false, error: r.description || 'Telegram would not answer' };

  const info = r.result || {};
  const me = await tg(env, 'getMe', {});
  return {
    ok: true,
    registered: !!info.url,
    matches: info.url === want,
    url: info.url || null,
    want,
    bot: me?.result?.username || null,
    pending: info.pending_update_count || 0,
    lastError: info.last_error_message || null,
    lastErrorAt: info.last_error_date
      ? new Date(info.last_error_date * 1000).toISOString()
      : null,
  };
}

/** Housekeeping, on the five-minute cron. */
export async function sweepInvites(env) {
  const r = await env.DB.prepare('DELETE FROM telegram_invite WHERE expires_at < ?').bind(now()).run();
  return r.meta.changes || 0;
}
