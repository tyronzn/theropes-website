/* What the park took on one day, and who took it.
 *
 * The day sheet answers "who is riding". This answers "what is in the till,
 * and does it match". They are keyed on different dates on purpose:
 *
 *   slot_date  the day somebody rides
 *   paid_at    the day the money moved
 *
 * For reconciling a drawer at close of day, only paid_at is right. An online
 * payment lands days before the ride; a pay-on-arrival payment lands on the
 * day, but a late one can land on the next. Keying this on slot_date would
 * quietly report money the park has not got yet.
 *
 * So the tab shows both: what came in on this date, and what is still owed
 * for this date's riding. They are different numbers and adding them would
 * tell staff the till is fuller than it is — the same mistake the day sheet
 * totals were built to avoid.
 */

const json = (o, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });

const isDay = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);

/* The methods staff can pick. One list, used by the admin panel, validated in
   markPaid, and grouped on here. Adding one means adding it here only. */
export const PAYMENT_KINDS = ['Card machine', 'Cash', 'EFT'];

/* A day at the park is a day in the park's own timezone, not in UTC. SAST has
   no daylight saving, so +2 would do today — but PARK_TIMEZONE is configured
   and reading it costs nothing, and a fixed offset is the kind of shortcut
   that is wrong exactly once, years later, in a way nobody traces back. */
function offsetMs(instant, tz) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(f.formatToParts(instant).map(x => [x.type, x.value]));
  /* hour12:false can render midnight as 24 in some locales. */
  const asIfUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return asIfUtc - instant.getTime();
}

export function parkDayRange(day, tz = 'Africa/Johannesburg') {
  /* Probe at midday so a DST switch at midnight cannot pick the wrong side. */
  const off = offsetMs(new Date(day + 'T12:00:00Z'), tz);
  const start = new Date(Date.parse(day + 'T00:00:00Z') - off);
  return { start: start.toISOString(), end: new Date(start.getTime() + 86400000).toISOString() };
}

const sum = (rows, f = r => r.amount_cents) => rows.reduce((n, r) => n + Number(f(r) || 0), 0);

function tally(rows, key, label) {
  const m = new Map();
  for (const r of rows) {
    const k = r[key] || null;
    const e = m.get(k) || { [label]: k, total_cents: 0, count: 0 };
    e.total_cents += Number(r.amount_cents || 0);
    e.count += 1;
    m.set(k, e);
  }
  return [...m.values()].sort((a, b) => b.total_cents - a.total_cents);
}

export async function takingsForDay(env, url) {
  const day = url.searchParams.get('date');
  if (!isDay(day)) return json({ error: 'date must be YYYY-MM-DD' }, 400);

  const { start, end } = parkDayRange(day, env.PARK_TIMEZONE || 'Africa/Johannesburg');

  /* Everything that was PAID in this park-day, whenever it was booked. */
  const { results: paid } = await env.DB.prepare(
    `SELECT id,name,email,amount_cents,payment_method,payment_kind,payment_note,
            paid_at,paid_by,slot_date,slot_hour,slot_start_min,slot_minutes,riders,status
       FROM booking
      WHERE paid_at >= ? AND paid_at < ?
      ORDER BY paid_at`).bind(start, end).all();

  /* Everything still owed for riding ON this day. A different question. */
  const { results: owed } = await env.DB.prepare(
    `SELECT id,name,email,amount_cents,slot_date,slot_hour,slot_start_min,slot_minutes,riders,status
       FROM booking
      WHERE slot_date = ?
        AND payment_method = 'arrival'
        AND paid_at IS NULL
        AND status IN ('confirmed','paid')
      ORDER BY slot_start_min`).bind(day).all();

  const rows = paid || [];
  const atPark = rows.filter(r => r.payment_method === 'arrival');
  const online = rows.filter(r => r.payment_method !== 'arrival');

  return json({
    day,
    window: { start, end, timezone: env.PARK_TIMEZONE || 'Africa/Johannesburg' },
    collected: {
      total_cents: sum(rows),
      count: rows.length,
      /* The two are kept apart because only one of them is cash in a drawer
         the park has to count. */
      atPark: { total_cents: sum(atPark), count: atPark.length, byKind: tally(atPark, 'payment_kind', 'kind') },
      online: { total_cents: sum(online), count: online.length },
      byStaff: tally(atPark, 'paid_by', 'by'),
    },
    outstanding: { total_cents: sum(owed || []), count: (owed || []).length, bookings: owed || [] },
    lines: rows.map(r => ({
      id: r.id, name: r.name, amount_cents: r.amount_cents,
      method: r.payment_method, kind: r.payment_kind, note: r.payment_note,
      by: r.paid_by, at: r.paid_at,
      slot_date: r.slot_date, slot_hour: r.slot_hour,
      slot_start_min: r.slot_start_min, slot_minutes: r.slot_minutes,
      riders: r.riders, status: r.status,
    })),
  });
}
