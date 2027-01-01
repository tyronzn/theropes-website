/**
 * Check-in. Every rider carries an unguessable token. The QR on their ticket
 * is a Telegram deep link holding it, so staff scan with an ordinary phone
 * camera — a bot cannot open a camera, and asking staff to install a scanner
 * app to run a wake park is not a plan.
 *
 * The gate lives here and not at `confirmed`, because by the time a booking
 * confirms the money is taken and refunds are not automated anywhere in this
 * codebase. Refusing at the water costs nothing and is reversible: sign, then
 * scan again.
 *
 * The token reads a ticket and nothing else. Checking in needs a staff chat,
 * which is bound separately — a leaked ticket link cannot check anyone in.
 */
import qrcode from 'qrcode-generator';
import { startOf, lengthOf } from './session.js';

const now = () => new Date().toISOString();

export const b64url = bytes => btoa(String.fromCharCode(...bytes))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export const newToken = () => b64url(crypto.getRandomValues(new Uint8Array(18)));

/** The deep link a rider's QR encodes. */
export const checkinLink = (botUser, token) => `https://t.me/${botUser}?start=chk_${token}`;

/**
 * A QR as an SVG path, in brand colours. One <path> rather than a rect per
 * module keeps it small enough to inline.
 */
export function qrSvg(text, { size = 320, dark = '#0F0F0F', light = '#E8C8C8' } = {}) {
  const q = qrcode(0, 'M');
  q.addData(text);
  q.make();
  const n = q.getModuleCount();
  const quiet = 4;
  const span = n + quiet * 2;

  let d = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (q.isDark(r, c)) d += `M${c + quiet} ${r + quiet}h1v1h-1z`;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" `
    + `viewBox="0 0 ${span} ${span}" shape-rendering="crispEdges" role="img" `
    + `aria-label="Check-in code">`
    + `<rect width="${span}" height="${span}" fill="${light}"/>`
    + `<path d="${d}" fill="${dark}"/></svg>`;
}

/** The rider behind a check-in token, with everything the gate needs. */
export async function riderByToken(env, token) {
  if (!token) return null;
  return env.DB.prepare(
    `SELECT r.id, r.booking_id, r.position, r.name, r.dob, r.minor,
            r.indemnity_status, r.checked_in_at, r.checked_in_by, r.checkin_token,
            r.marketing_consent,
            b.status AS booking_status, b.slot_date, b.slot_hour, b.slot_start_min, b.slot_minutes, b.riders,
            b.name AS contact, b.phone, b.email,
            b.amount_cents, b.payment_method, b.paid_at
       FROM rider r JOIN booking b ON b.id = r.booking_id
      WHERE r.checkin_token = ?`).bind(token).first();
}

const RIDEABLE = ['confirmed', 'paid'];

/**
 * Decide, without changing anything. Returns { ok, code, reason } so the bot
 * and any future screen say the same thing for the same rider.
 */
export function judge(r, today) {
  if (!r) return { ok: false, code: 'unknown', reason: 'That code is not one of ours.' };

  if (r.booking_status === 'cancelled') {
    return { ok: false, code: 'cancelled', reason: `${r.name}\u2019s booking was cancelled.` };
  }
  if (r.booking_status === 'awaiting_approval') {
    return { ok: false, code: 'awaiting_approval',
      reason: `${r.name} is on a Home Towers guest booking that has not been approved yet.` };
  }
  if (!RIDEABLE.includes(r.booking_status)) {
    return { ok: false, code: 'unpaid',
      reason: `${r.name}\u2019s booking is ${String(r.booking_status).replace(/_/g, ' ')}, not paid.` };
  }
  if (today && r.slot_date !== today) {
    return { ok: false, code: 'wrong_day',
      reason: `${r.name} is booked for ${r.slot_date}, not today.` };
  }
  if (r.indemnity_status !== 'signed') {
    const what = r.indemnity_status === 'declined' ? 'refused the indemnity'
      : r.indemnity_status === 'sent' ? 'has not signed the indemnity yet'
      : 'has not been sent the indemnity';
    return { ok: false, code: 'unsigned', reason: `${r.name} ${what}. No signature, no riding.` };
  }
  if (r.checked_in_at) {
    return { ok: false, code: 'already',
      reason: `${r.name} was already checked in at ${String(r.checked_in_at).slice(11, 16)}.` };
  }

  // Money owed does NOT refuse anyone. The booking is valid; the payment is
  // simply taken at the desk, which is the desk they are standing at. The
  // gate exists for the waiver. But staff must be told, or a pay-on-arrival
  // rider walks past the only moment the park had to collect — so it rides
  // on the yes rather than becoming a no.
  const due = owing(r);
  return {
    ok: true, code: 'ok',
    reason: `${r.name} is good to ride.`,
    ...(due ? { due, dueNote: `Collect ${rands(due)} for this booking before they ride.` } : {}),
  };
}

/** Cents still outstanding on a rider's booking, or 0. Shared so the bot,
 *  the day sheet and the ticket all agree on what "unpaid" means. */
export function owing(b) {
  if (!b || b.payment_method !== 'arrival' || b.paid_at) return 0;
  return Number(b.amount_cents || 0);
}

export const rands = cents => 'R' + (Number(cents || 0) / 100).toFixed(2).replace(/\.00$/, '');

/**
 * Check a rider in. Conditional on not being checked in already, so two staff
 * scanning the same ticket at once cannot both record it.
 */
export async function checkIn(env, token, by) {
  const r = await riderByToken(env, token);
  const today = new Date().toISOString().slice(0, 10);
  const verdict = judge(r, today);
  if (!verdict.ok) return { ...verdict, rider: r };

  const done = await env.DB.prepare(
    'UPDATE rider SET checked_in_at=?,checked_in_by=?,updated_at=? WHERE id=? AND checked_in_at IS NULL')
    .bind(now(), by || null, now(), r.id).run();
  if (!done.meta.changes) {
    return { ok: false, code: 'already', reason: `${r.name} was already checked in.`, rider: r };
  }

  await env.DB.prepare(
    'INSERT INTO event_log (booking_id,kind,detail,created_at) VALUES (?,?,?,?)')
    .bind(r.booking_id, 'checked_in',
          JSON.stringify({ rider: r.name, position: r.position, by: by || null }), now()).run();

  return { ...verdict, rider: r };
}

/** Public read of one ticket. No token, no ticket; the token checks nobody in. */
export async function ticket(env, token) {
  const r = await riderByToken(env, token);
  if (!r) return null;
  return {
    name: r.name,
    bookingRef: r.booking_id,
    position: r.position,
    riders: r.riders,
    slotDate: r.slot_date,
    slotHour: r.slot_hour, slotStart: startOf(r), slotMinutes: lengthOf(r),
    minor: !!r.minor,
    status: r.booking_status,
    indemnity: r.indemnity_status,
    checkedInAt: r.checked_in_at,
    // Cents still to pay at the desk, 0 when nothing is. The rider's own page
    // is the one surface they will actually open on the day, so it is where
    // "bring money" belongs.
    dueCents: owing(r),
    // null = never asked, true/false = an answer they gave and can change.
    marketing: r.marketing_consent === null || r.marketing_consent === undefined
      ? null : !!r.marketing_consent,
    link: checkinLink(env.TELEGRAM_BOT_USERNAME || 'TheRopesWakeParkBot', token),
  };
}
