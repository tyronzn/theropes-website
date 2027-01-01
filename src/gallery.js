/**
 * Gallery — photos Tyron uploads in the admin view, shown on /gallery.
 *
 * The bytes live in R2 (binding MEDIA) and the running order, captions and
 * alt text live in D1. Binary files have no business in D1, and keeping the
 * order in a column rather than in object names means reordering is an
 * UPDATE rather than a copy of the whole bucket.
 *
 * The Worker serves the images itself at /media/<key> instead of exposing
 * the bucket, so there is one domain, one cache policy and no second origin
 * to configure. Keys are random, so an object is immutable once written and
 * can be cached for a year.
 *
 * Uploads stream straight through to R2 — `request.body` is handed to
 * `put()` without being read into memory or parsed as multipart. This Worker
 * has 10ms of CPU per request on the free plan; parsing a 3MB form would
 * spend it. The browser downscales before sending, so what arrives is
 * already a sensible size.
 */

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });

const now = () => new Date().toISOString();

const TYPES = {
  'image/jpeg': 'jpg',
  'image/png':  'png',
  'image/webp': 'webp',
};
const MAX_BYTES = 8 * 1024 * 1024;

/** A calendar day and nothing else — this string is interpolated nowhere but
 *  a bound parameter, and is compared against booking.slot_date. */
const isDay = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);

/* ----------------------------------------------------------------- public */

/** The running order, for /gallery. Captions and alt text come with it. */
export async function publicGallery(env) {
  const { results } = await env.DB.prepare(
    `SELECT key, caption, alt, width, height FROM gallery ORDER BY position, created_at`).all();
  return json({ photos: results }, 200, {
    // Short, because Tyron reordering photos should show up without a wait,
    // but long enough that a busy day is not a query per visitor.
    'Cache-Control': 'public, max-age=60',
  });
}

/**
 * Serve one object. Keys are random and an object is never rewritten under
 * the same key, so this is safe to cache hard and to serve from the edge.
 */
export async function serveMedia(env, request, key) {
  if (!env.MEDIA) return new Response('not found', { status: 404 });
  const object = await env.MEDIA.get(key);
  if (!object) return new Response('not found', { status: 404 });

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);
  headers.set('Cache-Control', 'public, max-age=31536000, immutable');

  // Let the browser skip the body when it already has this exact object.
  if (request.headers.get('If-None-Match') === object.httpEtag)
    return new Response(null, { status: 304, headers });

  return new Response(object.body, { headers });
}

/* ------------------------------------------------------------------ admin */

export async function listGallery(env) {
  const { results } = await env.DB.prepare(
    `SELECT id, key, caption, alt, position, content_type, bytes, width, height,
            created_at, created_by, taken_on
       FROM gallery ORDER BY position, created_at`).all();
  return json({ photos: results, bucket: !!env.MEDIA });
}

/**
 * Take one photo. Metadata rides in the query string rather than the body,
 * because the body is the image and is streamed untouched to R2.
 */
export async function uploadPhoto(env, request, url, actor) {
  if (!env.MEDIA) return json({ error: 'no media bucket is bound' }, 503);

  const type = (request.headers.get('Content-Type') || '').split(';')[0].trim();
  const ext = TYPES[type];
  if (!ext) return json({ error: 'photos must be JPEG, PNG or WebP' }, 415);

  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > MAX_BYTES)
    return json({ error: `that photo is over ${MAX_BYTES / 1024 / 1024}MB — shrink it first` }, 413);
  if (!request.body) return json({ error: 'no photo in the request' }, 400);

  const id = crypto.randomUUID();
  const key = `${id}.${ext}`;

  const object = await env.MEDIA.put(key, request.body, {
    httpMetadata: { contentType: type },
  });

  // Trust R2's own count rather than the declared header: a client can lie
  // about Content-Length, and this is the number that bills.
  const bytes = object?.size ?? declared ?? null;
  if (bytes > MAX_BYTES) {
    await env.MEDIA.delete(key);
    return json({ error: `that photo is over ${MAX_BYTES / 1024 / 1024}MB — shrink it first` }, 413);
  }

  const p = url.searchParams;
  const next = await env.DB.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS n FROM gallery').first();

  await env.DB.prepare(
    `INSERT INTO gallery (id,key,caption,alt,position,content_type,bytes,width,height,created_at,created_by,taken_on)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(id, key, p.get('caption') || null, p.get('alt') || null, next.n, type, bytes,
          Number(p.get('w')) || null, Number(p.get('h')) || null, now(), actor.username,
          isDay(p.get('taken')) ? p.get('taken') : null).run();

  return json({ ok: true, id, key, url: `/media/${key}`, bytes });
}

/** Remove the row and the object. The object goes second: a row pointing at
 *  nothing renders a broken tile, an orphan object merely costs storage. */
export async function deletePhoto(env, id, actor) {
  const row = await env.DB.prepare('SELECT key FROM gallery WHERE id=?').bind(id).first();
  if (!row) return json({ error: 'no such photo' }, 404);

  await env.DB.prepare('DELETE FROM gallery WHERE id=?').bind(id).run();
  if (env.MEDIA) await env.MEDIA.delete(row.key);
  await logIt(env, 'gallery_deleted', { key: row.key }, actor);
  return json({ ok: true });
}

/** Swap this photo with its neighbour, so the order is a running integer
 *  rather than a renumber of the whole list on every nudge. */
export async function movePhoto(env, id, dir) {
  const me = await env.DB.prepare('SELECT id,position FROM gallery WHERE id=?').bind(id).first();
  if (!me) return json({ error: 'no such photo' }, 404);

  const neighbour = await env.DB.prepare(
    dir === 'up'
      ? 'SELECT id,position FROM gallery WHERE position < ? ORDER BY position DESC LIMIT 1'
      : 'SELECT id,position FROM gallery WHERE position > ? ORDER BY position ASC LIMIT 1')
    .bind(me.position).first();
  if (!neighbour) return json({ ok: true, moved: false });

  await env.DB.batch([
    env.DB.prepare('UPDATE gallery SET position=? WHERE id=?').bind(neighbour.position, me.id),
    env.DB.prepare('UPDATE gallery SET position=? WHERE id=?').bind(me.position, neighbour.id),
  ]);
  return json({ ok: true, moved: true });
}

/** Caption and alt text. Alt is not decoration: it is what a screen reader
 *  reads and what shows when the image fails. */
export async function updatePhoto(env, id, request) {
  const body = await request.json().catch(() => ({}));
  const row = await env.DB.prepare('SELECT id FROM gallery WHERE id=?').bind(id).first();
  if (!row) return json({ error: 'no such photo' }, 404);

  // taken_on is editable: EXIF is often missing or wrong, and a date nobody
  // can correct would quietly point the guard at the wrong day's riders.
  await env.DB.prepare('UPDATE gallery SET caption=?, alt=?, taken_on=? WHERE id=?')
    .bind((body.caption || '').trim() || null, (body.alt || '').trim() || null,
          isDay(body.takenOn) ? body.takenOn : null, id).run();
  return json({ ok: true });
}

/**
 * Who was at the park on a given day, and whether they agreed to appear.
 *
 * This is the whole of the gallery guard, and its limits matter more than
 * what it does. Nothing links a photograph to the people in it — there is no
 * tagging and no face recognition, and adding face recognition would be
 * biometric processing under POPIA, a far larger thing than this problem
 * needs. So this cannot tell anyone whether a particular rider is in a
 * particular photo.
 *
 * What it can do is name the people who were on the water when the shutter
 * went, and who have not agreed to be published. That turns "did anyone here
 * say no?" from a question nobody can answer into a short list to look at.
 * It is a prompt, never a clearance.
 *
 * Only an explicit 1 counts as agreement (item 32): never-asked and declined
 * both mean do not post it, and they are reported apart because the fix
 * differs — one of them can still be asked.
 */
export async function consentForDay(env, url) {
  const date = url.searchParams.get('date');
  if (!isDay(date)) return json({ error: 'date must be YYYY-MM-DD' }, 400);

  const { results } = await env.DB.prepare(
    `SELECT r.name, r.position, r.marketing_consent, r.checked_in_at, b.id AS booking_id
       FROM rider r JOIN booking b ON b.id = r.booking_id
      WHERE b.slot_date = ?
        AND b.status IN ('confirmed','paid')
      ORDER BY b.slot_start_min, r.position`).bind(date).all();

  const withheld = (results || [])
    .filter(r => r.marketing_consent !== 1)
    .map(r => ({
      name: r.name,
      booking: r.booking_id,
      answered: r.marketing_consent === 0,   // asked and said no, vs never asked
      rode: !!r.checked_in_at,
    }));

  return json({
    date,
    riders: (results || []).length,
    agreed: (results || []).filter(r => r.marketing_consent === 1).length,
    declined: withheld.filter(r => r.answered).length,
    notAsked: withheld.filter(r => !r.answered).length,
    withheld,
  });
}

async function logIt(env, kind, detail, actor) {
  const d = actor ? { ...(detail || {}), by: actor.username } : detail;
  await env.DB.prepare('INSERT INTO event_log (booking_id,kind,detail,created_at) VALUES (?,?,?,?)')
    .bind(null, kind, JSON.stringify(d), now()).run();
}
