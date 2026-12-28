/**
 * Instagram feed for /gallery.
 *
 * **The API this uses is not the one the project first planned for.** The
 * Instagram Basic Display API was shut down by Meta on 4 December 2024 and
 * there is no consumer-app Instagram API any more. This is the replacement,
 * the *Instagram API with Instagram Login*, which needs the account to be a
 * **professional** one (Business or Creator) — a personal account cannot be
 * read at all. @theropes.co must be switched over in the Instagram app if it
 * is not already.
 *
 * **Why the token lives in D1 and not in a secret.** It expires after 60 days
 * and must be exchanged for a fresh one before then. A Worker secret is
 * write-only: it cannot be read back or updated from code, so a credential
 * that rotates cannot live there. `IG_APP_ID` and `IG_APP_SECRET` do not
 * rotate and remain secrets.
 *
 * **The feed is cached in D1, never fetched per visitor.** Instagram rate
 * limits hard and a slow third party must not be in the path of a page load.
 */

const API = 'https://graph.instagram.com';
const VERSION = 'v23.0';
const FIELDS = 'id,caption,media_type,media_url,permalink,thumbnail_url,timestamp';
const LIMIT = 12;

const CACHE_MINUTES = 60;
const REFRESH_WITHIN_DAYS = 10;   // refresh once the token is this close to death
const MIN_TOKEN_AGE_HOURS = 24;   // Meta refuses to refresh a token younger than this

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });

const now = () => new Date().toISOString();

/* --------------------------------------------------------------- settings */

async function get(env, key) {
  const row = await env.DB.prepare('SELECT value, updated_at FROM setting WHERE key=?').bind(key).first();
  return row || null;
}

async function put(env, key, value) {
  await env.DB.prepare(
    `INSERT INTO setting (key,value,updated_at) VALUES (?,?,?)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
    .bind(key, value, now()).run();
}

async function drop(env, ...keys) {
  await env.DB.batch(keys.map(k => env.DB.prepare('DELETE FROM setting WHERE key=?').bind(k)));
}

/* ------------------------------------------------------------------ OAuth */

export const redirectUri = env =>
  `${env.PUBLIC_ORIGIN || 'https://theropes.co.za'}/api/admin/instagram/callback`;

/**
 * Where Tyron is sent to say yes. `state` is a nonce kept in D1 so a callback
 * that did not come from a connect we started is refused.
 */
export async function connectUrl(env) {
  if (!env.IG_APP_ID || !env.IG_APP_SECRET)
    return { error: 'IG_APP_ID and IG_APP_SECRET are not set — see docs/going-live.md' };

  const state = crypto.randomUUID();
  await put(env, 'ig_state', state);

  const q = new URLSearchParams({
    client_id: env.IG_APP_ID,
    redirect_uri: redirectUri(env),
    response_type: 'code',
    scope: 'instagram_business_basic',
    state,
  });
  return { url: `https://www.instagram.com/oauth/authorize?${q}` };
}

/**
 * Instagram sends the browser back here with a code. Exchange it for a short
 * lived token, then immediately for a long lived one, and keep only the long
 * one. Returns HTML because a person is looking at it, not a script.
 */
export async function callback(env, url) {
  const page = (title, body) => new Response(
    `<!DOCTYPE html><meta charset="utf-8"><title>${title}</title>
     <body style="background:#0F0F0F;color:#E8C8C8;font:15px/1.6 system-ui;padding:40px;max-width:46em">
     <h1 style="font-weight:800">${title}</h1><p>${body}</p>
     <p><a style="color:#E8C8C8" href="/admin">Back to admin</a></p>`,
    { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });

  const err = url.searchParams.get('error_description') || url.searchParams.get('error');
  if (err) return page('Instagram said no', esc(err));

  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const expected = await get(env, 'ig_state');
  if (!code) return page('Nothing came back', 'Instagram did not send an authorisation code.');
  if (!expected || !state || state !== expected.value)
    return page('That did not come from here', 'The state did not match, so the callback was refused. Start again from the Instagram tab.');
  await drop(env, 'ig_state');

  // Short-lived token. This one is a form post, not a query string.
  const form = new FormData();
  form.set('client_id', env.IG_APP_ID);
  form.set('client_secret', env.IG_APP_SECRET);
  form.set('grant_type', 'authorization_code');
  form.set('redirect_uri', redirectUri(env));
  form.set('code', code);

  const shortRes = await fetch('https://api.instagram.com/oauth/access_token', { method: 'POST', body: form });
  const short = await shortRes.json().catch(() => ({}));
  if (!shortRes.ok || !short.access_token)
    return page('Could not get a token', esc(short.error_message || JSON.stringify(short)));

  // Long-lived token — 60 days, and the only one worth keeping.
  const q = new URLSearchParams({
    grant_type: 'ig_exchange_token',
    client_secret: env.IG_APP_SECRET,
    access_token: short.access_token,
  });
  const longRes = await fetch(`${API}/access_token?${q}`);
  const long = await longRes.json().catch(() => ({}));
  if (!longRes.ok || !long.access_token)
    return page('Could not extend the token', esc(long.error?.message || JSON.stringify(long)));

  await store(env, long.access_token, long.expires_in, short.user_id);
  await refreshFeed(env).catch(() => {});
  return page('Instagram is connected', 'The feed will appear on the gallery page. You can close this.');
}

async function store(env, token, expiresIn, userId) {
  const expires = new Date(Date.now() + (Number(expiresIn) || 60 * 86400) * 1000).toISOString();
  const writes = [put(env, 'ig_token', token), put(env, 'ig_token_expires', expires)];
  if (userId) writes.push(put(env, 'ig_user_id', String(userId)));
  await Promise.all(writes);
}

/**
 * Keep the token alive. Meta refuses a token younger than 24 hours and one
 * already dead, so this does nothing unless it is both old enough and close
 * enough to expiry. Called from the daily cron.
 */
export async function refreshToken(env, force = false) {
  const tok = await get(env, 'ig_token');
  const exp = await get(env, 'ig_token_expires');
  if (!tok?.value) return { ok: false, reason: 'not connected' };

  const ageHours = (Date.now() - new Date(tok.updated_at).getTime()) / 3600_000;
  const daysLeft = exp ? (new Date(exp.value).getTime() - Date.now()) / 86400_000 : 0;

  if (!force) {
    if (ageHours < MIN_TOKEN_AGE_HOURS) return { ok: true, skipped: 'token is under a day old' };
    if (daysLeft > REFRESH_WITHIN_DAYS) return { ok: true, skipped: `${Math.round(daysLeft)} days left` };
  }
  if (daysLeft <= 0) return { ok: false, reason: 'the token has expired — reconnect from the Instagram tab' };

  const q = new URLSearchParams({ grant_type: 'ig_refresh_token', access_token: tok.value });
  const res = await fetch(`${API}/refresh_access_token?${q}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token)
    return { ok: false, reason: data.error?.message || 'Instagram refused the refresh' };

  await store(env, data.access_token, data.expires_in);
  return { ok: true, refreshed: true, days: Math.round((Number(data.expires_in) || 0) / 86400) };
}

/* ------------------------------------------------------------------- feed */

/** Ask Instagram and write the result to the cache. */
export async function refreshFeed(env) {
  const tok = await get(env, 'ig_token');
  if (!tok?.value) return { ok: false, reason: 'not connected' };

  const q = new URLSearchParams({ fields: FIELDS, limit: String(LIMIT), access_token: tok.value });
  const res = await fetch(`${API}/${VERSION}/me/media?${q}`);
  const data = await res.json().catch(() => ({}));

  if (!res.ok || !Array.isArray(data.data)) {
    const reason = data.error?.message || `Instagram answered ${res.status}`;
    await put(env, 'ig_error', reason);
    return { ok: false, reason };
  }

  // Keep only what the page draws. A video has no usable still of its own,
  // so its thumbnail stands in; anything with neither is dropped rather than
  // rendered as a broken tile.
  const posts = data.data.map(m => ({
    id: m.id,
    type: m.media_type,
    url: m.media_type === 'VIDEO' ? (m.thumbnail_url || null) : (m.media_url || null),
    link: m.permalink,
    caption: (m.caption || '').slice(0, 180),
    at: m.timestamp,
  })).filter(m => m.url && m.link);

  await Promise.all([
    put(env, 'ig_cache', JSON.stringify(posts)),
    put(env, 'ig_error', ''),
  ]);
  return { ok: true, count: posts.length };
}

/**
 * The public feed. Served from cache; Instagram is called only when the cache
 * is older than an hour, and a failure then serves the stale copy rather than
 * emptying the page.
 */
export async function publicFeed(env, ctx) {
  const cached = await get(env, 'ig_cache');
  const fresh = cached &&
    (Date.now() - new Date(cached.updated_at).getTime()) < CACHE_MINUTES * 60_000;

  if (!cached) {
    const r = await refreshFeed(env);
    if (!r.ok) return json({ posts: [], connected: false }, 200, { 'Cache-Control': 'public, max-age=300' });
    const now2 = await get(env, 'ig_cache');
    return feedResponse(now2);
  }

  // Stale: hand back what we have and refresh behind the response, so no
  // visitor ever waits on Instagram.
  if (!fresh && ctx?.waitUntil) ctx.waitUntil(refreshFeed(env).catch(() => {}));
  else if (!fresh) await refreshFeed(env).catch(() => {});

  return feedResponse(await get(env, 'ig_cache'));
}

function feedResponse(cached) {
  let posts = [];
  try { posts = JSON.parse(cached?.value || '[]'); } catch (_) {}
  return json({ posts, connected: true }, 200, {
    'Cache-Control': `public, max-age=${CACHE_MINUTES * 60}`,
  });
}

/* ------------------------------------------------------------------ admin */

export async function status(env) {
  const [tok, exp, cache, err, uid] = await Promise.all(
    ['ig_token', 'ig_token_expires', 'ig_cache', 'ig_error', 'ig_user_id'].map(k => get(env, k)));

  let count = 0;
  try { count = JSON.parse(cache?.value || '[]').length; } catch (_) {}

  return json({
    configured: !!(env.IG_APP_ID && env.IG_APP_SECRET),
    connected: !!tok?.value,
    user_id: uid?.value || null,
    expires_at: exp?.value || null,
    days_left: exp?.value ? Math.round((new Date(exp.value).getTime() - Date.now()) / 86400_000) : null,
    cached_at: cache?.updated_at || null,
    posts: count,
    error: err?.value || null,
    redirect_uri: redirectUri(env),
  });
}

export async function disconnect(env) {
  await drop(env, 'ig_token', 'ig_token_expires', 'ig_user_id', 'ig_cache', 'ig_error', 'ig_state');
  return json({ ok: true });
}

const esc = v => String(v == null ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
