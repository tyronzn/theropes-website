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
            created_at, created_by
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
    `INSERT INTO gallery (id,key,caption,alt,position,content_type,bytes,width,height,created_at,created_by)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(id, key, p.get('caption') || null, p.get('alt') || null, next.n, type, bytes,
          Number(p.get('w')) || null, Number(p.get('h')) || null, now(), actor.username).run();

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

  await env.DB.prepare('UPDATE gallery SET caption=?, alt=? WHERE id=?')
    .bind((body.caption || '').trim() || null, (body.alt || '').trim() || null, id).run();
  return json({ ok: true });
}

async function logIt(env, kind, detail, actor) {
  const d = actor ? { ...(detail || {}), by: actor.username } : detail;
  await env.DB.prepare('INSERT INTO event_log (booking_id,kind,detail,created_at) VALUES (?,?,?,?)')
    .bind(null, kind, JSON.stringify(d), now()).run();
}
