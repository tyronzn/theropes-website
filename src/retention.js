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

  // Signatures are held here now, not with an e-signature provider, so a
  // purge really does remove them — there is no copy in someone else's
  // console to chase. The archive bucket is the one place that outlives this,
  // and the note below says so when it holds anything due.
  let signatures = 0, paperSignatures = 0;
  if (due.length) {
    const marks2 = due.map(() => '?').join(',');
    const r = await env.DB.prepare(
      `SELECT COUNT(*) AS n, SUM(medium = 'paper') AS paper
         FROM signature WHERE booking_id IN (${marks2})`)
      .bind(...due.map(b => b.id)).first();
    signatures = r?.n || 0;
    paperSignatures = r?.paper || 0;
  }

  // Photographs of signed sheets. Unlike the archive JSON, the purge can
  // reach these — the row records the key — so it deletes them rather than
  // leaving a picture of somebody's signed indemnity in a bucket after the
  // record that explained it is gone.
  let photos = 0;
  if (due.length) {
    const marks3 = due.map(() => '?').join(',');
    const r = await env.DB.prepare(
      `SELECT COUNT(DISTINCT photo_key) AS n FROM signature
        WHERE booking_id IN (${marks3}) AND photo_key IS NOT NULL`)
      .bind(...due.map(b => b.id)).first();
    photos = r?.n || 0;
  }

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
    counts: { due: due.length, held: held.length, eventLog: logRows, signatures, paperSignatures, photos },
    notes: [
      signatures
        ? `${signatures} signed ${signatures === 1 ? 'waiver goes' : 'waivers go'} with ${due.length === 1 ? 'this booking' : 'these bookings'}. These are the park's own evidence in a claim, and once purged they are gone from D1. Any copy in the waiver archive bucket has to be removed there separately.`
        : null,
      // A paper record cuts the other way from every other row here. Deleting
      // it destroys the park's index of the sheet while the sheet itself sits
      // in a folder, still holding the rider's personal information — so the
      // purge quietly turns a kept record into an unfindable one.
      paperSignatures
        ? `${paperSignatures} of ${signatures === 1 ? 'them was' : 'those were'} signed on paper. Purging removes this record of ${paperSignatures === 1 ? 'that sheet' : 'those sheets'}, but not the ${paperSignatures === 1 ? 'sheet' : 'sheets'} themselves. Pull ${paperSignatures === 1 ? 'it' : 'them'} from the folder and destroy ${paperSignatures === 1 ? 'it' : 'them'} too, or the park is holding personal information it can no longer find.`
        : null,
      photos
        ? `${photos} ${photos === 1 ? 'photograph' : 'photographs'} of ${photos === 1 ? 'a signed sheet' : 'signed sheets'} will be deleted from the waiver bucket with ${photos === 1 ? 'it' : 'them'}. That part is automatic; the paper in the folder is not.`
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
  // signature has a foreign key onto rider, and rider one onto booking, so
  // they go innermost first. A waiver is the most sensitive thing this table
  // holds, and the policy at /legal#data is what says when it goes.
  // The keys have to be read BEFORE the rows that hold them are deleted,
  // or the objects become unreachable orphans — a picture of somebody's
  // signed indemnity, kept past its retention period, with nothing left in
  // the database to say what it is. Deleting the object first instead would
  // risk the opposite: a row citing a photo that is already gone.
  let photos = 0;
  if (env.WAIVERS) {
    const { results: keys } = await env.DB.prepare(
      `SELECT DISTINCT photo_key FROM signature
        WHERE booking_id IN (${marks}) AND photo_key IS NOT NULL`).bind(...ids).all();
    for (const k of keys || []) {
      try { await env.WAIVERS.delete(k.photo_key); photos++; }
      catch { /* an object we cannot delete must not stop the purge */ }
    }
  }

  const signatures = await env.DB.prepare(
    `DELETE FROM signature WHERE booking_id IN (${marks})`).bind(...ids).run();
  const people = await env.DB.prepare(
    `DELETE FROM rider WHERE booking_id IN (${marks})`).bind(...ids).run();
  const books = await env.DB.prepare(
    `DELETE FROM booking WHERE id IN (${marks})`).bind(...ids).run();

  await env.DB.prepare(
    'INSERT INTO event_log (booking_id,kind,detail,created_at) VALUES (?,?,?,?)')
    .bind(null, 'retention_purge',
          JSON.stringify({ cutoff: report.cutoff, bookings: ids.length,
                           riders: people.meta?.changes ?? 0,
                           signatures: signatures.meta?.changes ?? 0,
                           photos,
                           held: report.held.length }),
          new Date().toISOString()).run();

  report.deleted = {
    bookings: books.meta?.changes ?? ids.length,
    riders: people.meta?.changes ?? 0,
    signatures: signatures.meta?.changes ?? 0,
    photos,
    eventLog: logs.meta?.changes ?? 0,
  };
  return report;
}
