/**
 * Retention — enforces the periods published at /legal#data.
 *
 *   Booking records and signed waivers   three years after the slot
 *   A waiver signed for an under-18      until that rider turns 21
 *
 * The under-18 rule is the whole reason this file is careful. Someone who
 * rode as a child can only bring a claim once they turn 18, so a purge keyed
 * on the slot date alone would destroy exactly the records the policy exists
 * to preserve. Every row flagged `minor` is checked against its date of birth
 * before it is allowed to go, and a minor with no usable date of birth is
 * never deleted — we cannot prove it is safe, so we keep it.
 *
 * Dry by default. With RETENTION_DRY_RUN unset or "true" this deletes
 * nothing and only records what it would have done. Flipping that var to
 * "false" in wrangler.toml is the only change needed to arm it.
 */

const RETAIN_YEARS = 3;
const MINOR_UNTIL_AGE = 21;

const iso = d => d.toISOString().slice(0, 10);
const shiftYears = (d, n) => {
  const c = new Date(d.getTime());
  c.setUTCFullYear(c.getUTCFullYear() + n);
  return c;
};
const parseDay = s => {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(s + 'T00:00:00Z');
  return isNaN(d.getTime()) ? null : d;
};

export const isDryRun = env => String(env.RETENTION_DRY_RUN ?? 'true').toLowerCase() !== 'false';

/**
 * Work out what is past its retention date without touching anything.
 * Safe to call from the admin view as often as you like.
 */
export async function assess(env) {
  const now = new Date();
  const cutoff = iso(shiftYears(now, -RETAIN_YEARS));

  const { results } = await env.DB.prepare(
    `SELECT id,slot_date,slot_hour,status,name,email,minor,dob,envelope_id,indemnity_status
       FROM booking
      WHERE slot_date < ?
      ORDER BY slot_date`).bind(cutoff).all();

  // Every rider on the booking is checked, not just the one whose details the
  // booking row happens to carry. One held minor holds the whole booking: the
  // rows are one record, and a booking cannot be half deleted.
  const riders = results.length
    ? (await env.DB.prepare(
        `SELECT booking_id,position,name,dob,minor,envelope_id
           FROM rider WHERE booking_id IN (${results.map(() => '?').join(',')})
          ORDER BY booking_id,position`).bind(...results.map(b => b.id)).all()).results || []
    : [];
  const byBooking = new Map();
  for (const r of riders) {
    if (!byBooking.has(r.booking_id)) byBooking.set(r.booking_id, []);
    byBooking.get(r.booking_id).push(r);
  }

  const due = [], held = [];
  for (const b of results) {
    // An old booking with no rider rows falls back to its own details; a
    // booking that has them is judged on them.
    const people = byBooking.get(b.id) || [{ name: b.name, dob: b.dob, minor: b.minor }];
    let hold = null;

    for (const p of people) {
      if (!p.minor) continue;
      const dob = parseDay(p.dob);
      if (!dob) { hold = { hold: 'under_18_no_dob', rider: p.name }; break; }
      const turns21 = shiftYears(dob, MINOR_UNTIL_AGE);
      if (turns21 > now) {
        // Keep the latest date any rider on this booking comes free.
        if (!hold || (hold.until && iso(turns21) > hold.until)) {
          hold = { hold: 'under_18', rider: p.name, until: iso(turns21) };
        }
      }
    }

    if (hold) held.push({ ...b, riders: people.length, ...hold });
    else due.push({ ...b, riders: people.length });
  }

  // event_log rows carry the booking id and whatever detail was logged with it
  let logRows = 0;
  if (due.length) {
    const marks = due.map(() => '?').join(',');
    const r = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM event_log WHERE booking_id IN (${marks})`)
      .bind(...due.map(b => b.id)).first();
    logRows = r?.n || 0;
  }

  // Signed PDFs live with the e-signature provider, not in D1. Deleting a
  // booking row here does not remove the envelope over there.
  const envelopes = due.reduce((n, b) => {
    const people = byBooking.get(b.id);
    return n + (people ? people.filter(p => p.envelope_id).length : (b.envelope_id ? 1 : 0));
  }, 0);

  // IP addresses sit in the login-failure log. The published policy covers
  // booking data and says nothing about these, so they are reported, never cut.
  const oldestLogin = await env.DB.prepare(
    `SELECT MIN(created_at) AS oldest, COUNT(*) AS n
       FROM event_log WHERE kind='admin_login_failed'`).first();

  return {
    dryRun: isDryRun(env),
    cutoff,
    retainYears: RETAIN_YEARS,
    minorUntilAge: MINOR_UNTIL_AGE,
    due,
    held,
    counts: { due: due.length, held: held.length, eventLog: logRows, envelopes },
    notes: [
      envelopes
        ? `${envelopes} of these still ${envelopes === 1 ? 'has' : 'have'} a signed envelope at the e-signature provider. Deleting the booking row here does not delete the PDF over there — that needs a retention rule in their console.`
        : null,
      oldestLogin?.n
        ? `${oldestLogin.n} failed admin login ${oldestLogin.n === 1 ? 'record holds an IP address' : 'records hold IP addresses'}, oldest ${String(oldestLogin.oldest).slice(0, 10)}. Not covered by the published policy, so nothing here touches them.`
        : null,
    ].filter(Boolean),
  };
}

/**
 * Apply retention. Returns the same report, plus what was actually removed.
 * With dryRun true (the default) nothing is deleted.
 */
export async function purge(env, { dryRun = isDryRun(env) } = {}) {
  const report = await assess(env);
  report.dryRun = dryRun;

  if (dryRun || !report.due.length) {
    await env.DB.prepare(
      'INSERT INTO event_log (booking_id,kind,detail,created_at) VALUES (?,?,?,?)')
      .bind(null, dryRun ? 'retention_dry_run' : 'retention_noop',
            JSON.stringify({ cutoff: report.cutoff, ...report.counts }),
            new Date().toISOString()).run();
    report.deleted = { bookings: 0, eventLog: 0 };
    return report;
  }

  const ids = report.due.map(b => b.id);
  const marks = ids.map(() => '?').join(',');
  // event_log first: once the booking row is gone the link to it is lost.
  const logs = await env.DB.prepare(
    `DELETE FROM event_log WHERE booking_id IN (${marks})`).bind(...ids).run();
  // rider has a foreign key onto booking, so its rows go first.
  const people = await env.DB.prepare(
    `DELETE FROM rider WHERE booking_id IN (${marks})`).bind(...ids).run();
  const books = await env.DB.prepare(
    `DELETE FROM booking WHERE id IN (${marks})`).bind(...ids).run();

  await env.DB.prepare(
    'INSERT INTO event_log (booking_id,kind,detail,created_at) VALUES (?,?,?,?)')
    .bind(null, 'retention_purge',
          JSON.stringify({ cutoff: report.cutoff, bookings: ids.length,
                           riders: people.meta?.changes ?? 0, held: report.held.length }),
          new Date().toISOString()).run();

  report.deleted = {
    bookings: books.meta?.changes ?? ids.length,
    riders: people.meta?.changes ?? 0,
    eventLog: logs.meta?.changes ?? 0,
  };
  return report;
}
