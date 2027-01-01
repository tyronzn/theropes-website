/**
 * The booking state changes that more than one front end performs.
 *
 * The admin web view and the Telegram bot both approve, decline and cancel.
 * The rule that must never be written twice is that the session goes back to
 * the Day object before the row is updated — a declined guest who keeps
 * holding the water is a clash nobody can see. So it lives here, and both
 * callers import it.
 *
 * Refunds are not here, and not anywhere: /legal#cancellations is a promise
 * about money that a person keeps, not a side effect of pressing a button.
 */

const now = () => new Date().toISOString();

/* Addressed by date: one object owns the whole day's timeline. */
const askDay = (env, date, body) =>
  env.DAY.get(env.DAY.idFromName(date))
    .fetch('https://day/', { method: 'POST', body: JSON.stringify(body) });

async function log(env, bookingId, kind, detail) {
  await env.DB.prepare('INSERT INTO event_log (booking_id,kind,detail,created_at) VALUES (?,?,?,?)')
    .bind(bookingId, kind, detail ? JSON.stringify(detail) : null, now()).run();
}

/** Approve or decline a Home Towers guest booking that is awaiting approval. */
export async function decideBooking(env, bookingId, approve, via = 'admin', by = null) {
  const b = await env.DB.prepare('SELECT * FROM booking WHERE id=?').bind(bookingId).first();
  if (!b) return { ok: false, code: 404, error: 'not found' };
  if (b.status !== 'awaiting_approval') return { ok: false, code: 409, error: `booking is ${b.status}` };

  if (approve) {
    await env.DB.prepare("UPDATE booking SET status='confirmed',updated_at=? WHERE id=?")
      .bind(now(), bookingId).run();
    await log(env, bookingId, 'approved', by ? { via, by } : { via });
  } else {
    await askDay(env, b.slot_date, { action: 'release', bookingId });
    await env.DB.prepare("UPDATE booking SET status='cancelled',updated_at=? WHERE id=?")
      .bind(now(), bookingId).run();
    await log(env, bookingId, 'declined', by ? { via, by } : { via });
  }
  return { ok: true, id: bookingId, booking: b, status: approve ? 'confirmed' : 'cancelled' };
}

/** Cancel any live booking and hand the seat back. */
export async function cancelBooking(env, bookingId, via = 'admin', by = null) {
  const b = await env.DB.prepare('SELECT * FROM booking WHERE id=?').bind(bookingId).first();
  if (!b) return { ok: false, code: 404, error: 'not found' };
  if (['cancelled', 'expired'].includes(b.status))
    return { ok: false, code: 409, error: `booking is already ${b.status}` };

  await askDay(env, b.slot_date, { action: 'release', bookingId });
  await env.DB.prepare("UPDATE booking SET status='cancelled',updated_at=? WHERE id=?")
    .bind(now(), bookingId).run();
  await log(env, bookingId, 'cancelled', by ? { via, by } : { via });
  return { ok: true, id: bookingId, booking: b, status: 'cancelled' };
}
