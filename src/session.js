/**
 * Session times — the one vocabulary for when a booking runs.
 *
 * A booking used to be an hour, so slot_hour said everything there was to say
 * and every surface that printed a time did its own `hour:00 – hour+1:00`
 * arithmetic: the confirmation email, the ticket, /account, the admin day
 * sheet and the Telegram bot. Sessions are 15, 30, 60 and 70 minutes now, so
 * that arithmetic is wrong in five places at once. It lives here instead, and
 * is wrong in none.
 */

/** 495 -> "08:15". Minutes from midnight, park time. */
export const hhmm = min =>
  `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(Math.round(min) % 60).padStart(2, '0')}`;

/**
 * A booking row's start and length, tolerating a row written before migration
 * 020 backfilled them. Nothing should rely on slot_hour for a time range: it
 * cannot tell 08:00–09:00 from 08:15–08:30.
 */
export const startOf = b => (b.slot_start_min ?? Number(b.slot_hour || 0) * 60);
export const lengthOf = b => Number(b.slot_minutes ?? 60);

/** "08:15 – 08:45" — what a rider reads on a ticket or in an email. */
export const sessionRange = (startMin, minutes) =>
  `${hhmm(startMin)} \u2013 ${hhmm(startMin + Number(minutes || 60))}`;

/** The range for a booking row. */
export const rangeOf = b => sessionRange(startOf(b), lengthOf(b));

/**
 * "15 minutes", "1 hour", "1 hour 10 minutes" — said beside a price and on a
 * rate card, so it stays short and never reads "70 minutes".
 */
export function sessionLength(minutes) {
  const m = Number(minutes || 60);
  const h = Math.floor(m / 60), r = m % 60;
  if (!h) return `${r} minutes`;
  const hours = `${h} hour${h > 1 ? 's' : ''}`;
  return r ? `${hours} ${r} minutes` : hours;
}
