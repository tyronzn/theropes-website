/**
 * In-house waiver signing.
 *
 * Replaces DocuSign. A rider signs on their own device, from their own ticket
 * link, and what comes back is the evidence the park would rely on if a claim
 * were ever brought. The check-in gate (src/checkin.js) is unchanged and still
 * refuses anyone whose indemnity_status is not `signed` — this module is just
 * a second way for a rider to reach that state, and now the only one.
 *
 * Why this is defensible without a third party attesting it:
 *
 *   ECTA s15(4) makes a data message created in the ordinary course of
 *   business admissible on mere production and rebuttable proof of its
 *   contents, and s15(3) weighs it on how reliably it was generated and
 *   stored, how its integrity was kept, and how the signer was identified.
 *   Every field recorded below answers one of those, which is why there are
 *   more of them than a signature strictly needs.
 *
 * Deliberate properties:
 *
 *   - Signed on the rider's own device, reached by a link only they were
 *     sent. That ties the mark to a person far better than a tablet on the
 *     counter, where anyone can scrawl anything.
 *   - The exact wording is hashed and stored (see src/waiver.js), so the
 *     record proves which version was agreed. A signed PDF of a page that has
 *     since been edited cannot.
 *   - Rows are append-only and carry a row_hash over their evidential
 *     columns, so a later edit is detectable instead of silent.
 *   - The CPA s49 notice is shown on its own before the pad is reachable, and
 *     the acknowledgement is recorded.
 *
 * What this cannot fix: a parent cannot waive a minor's own delictual claim
 * in South African law. The guardian block binds the guardian, not the child.
 */
import { waiverDoc, DECLARATIONS, NOTICE, sha256Hex } from './waiver.js';
import { riderByToken } from './checkin.js';
import { startOf, lengthOf } from './session.js';

const now = () => new Date().toISOString();

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

const MAX_SVG = 60_000;   // a drawn mark; anything larger is not a signature
const MIN_SVG = 40;       // an untouched pad submits almost nothing
const MAX_NAME = 120;

const clean = (s, max) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** Signatures already on a rider, oldest first. */
const sigsFor = (env, riderId) => env.DB.prepare(
  `SELECT id, role, signer_name, relationship, waiver_version, waiver_hash,
          signed_at, row_hash
     FROM signature WHERE rider_id = ? ORDER BY signed_at`).bind(riderId).all();

/**
 * The version of the hash layout written by this code today. Rows carry their
 * own, so a row written years ago still verifies against the layout it used.
 */
const HASH_VERSION = 3;

/**
 * The hash stored on the row. Covers every column a dispute would turn on,
 * in a fixed order so it can be recomputed years later. signature_svg is
 * folded in by its own digest rather than inline, so recomputing does not
 * mean re-serialising tens of kilobytes of path data.
 *
 * Columns are APPENDED, never reordered or inserted, and the row says which
 * layout it used. Hashing the paper columns into every row unconditionally
 * would have changed the hash of every signature already taken, and the
 * verifier would have called the whole table tampered with.
 *
 * scripts/verify-signatures.mjs reimplements this and must match it exactly,
 * version switch included. It deliberately does not import from here: in a
 * claim years from now the Worker may be long gone.
 */
async function rowHash(r, svgHash) {
  const fields = [
    r.id, r.rider_id, r.booking_id, r.role, r.signer_name, r.relationship || '',
    svgHash, r.waiver_version, r.waiver_hash, r.declaration,
    String(r.acknowledged), r.signed_at, r.ip || '', r.user_agent || '',
  ];
  if (Number(r.hash_version || 1) >= 2) {
    fields.push(r.medium || 'electronic', r.recorded_by || '', r.paper_ref || '');
  }
  if (Number(r.hash_version || 1) >= 3) {
    // The photo's digest, not its bytes: the row pins which image was filed,
    // so swapping the object in the bucket afterwards is detectable.
    fields.push(r.photo_key || '', r.photo_sha256 || '');
  }
  return sha256Hex(fields.join('\u001f'));
}

/**
 * Write signature rows, skipping any role this rider already has.
 *
 * The unique index on (rider_id, role) is the guard, not a check-then-insert:
 * a second tab, a double tap, a replayed request or two staff recording the
 * same sheet land here rather than writing a duplicate record. Returns only
 * the rows that genuinely went in, which is what every caller must key its
 * logging and its side effects on.
 */
async function insertSignatures(env, rows) {
  const written = [];
  for (const row of rows) {
    row.row_hash = await rowHash(row, await sha256Hex(row.signature_svg));
    try {
      await env.DB.prepare(
        `INSERT INTO signature
           (id,rider_id,booking_id,role,signer_name,relationship,signature_svg,
            waiver_version,waiver_hash,declaration,acknowledged,signed_at,ip,
            user_agent,row_hash,medium,recorded_by,paper_ref,hash_version,
            photo_key,photo_sha256,photo_bytes)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(row.id, row.rider_id, row.booking_id, row.role, row.signer_name,
              row.relationship, row.signature_svg, row.waiver_version, row.waiver_hash,
              row.declaration, row.acknowledged, row.signed_at, row.ip,
              row.user_agent, row.row_hash, row.medium, row.recorded_by,
              row.paper_ref, row.hash_version,
              row.photo_key ?? null, row.photo_sha256 ?? null, row.photo_bytes ?? null).run();
    } catch (e) {
      if (String(e).includes('UNIQUE')) continue;
      throw e;
    }
    written.push(row);
    await archive(env, row);
  }
  return written;
}

/**
 * A rider is signed once every role they need has a row, however it got
 * there; the booking once every rider on it is. This is what the check-in
 * gate reads, so it is the only thing that actually opens the water.
 */
async function rollUp(env, r, roles) {
  const have = (await sigsFor(env, r.id)).results || [];
  const complete = roles.every(role => have.some(s => s.role === role));
  if (!complete) return false;

  await env.DB.prepare('UPDATE rider SET indemnity_status=?,updated_at=? WHERE id=?')
    .bind('signed', now(), r.id).run();

  const outstanding = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM rider WHERE booking_id=? AND indemnity_status<>'signed'`)
    .bind(r.booking_id).first();
  if (!outstanding?.n) {
    await env.DB.prepare('UPDATE booking SET indemnity_status=?,updated_at=? WHERE id=?')
      .bind('signed', now(), r.booking_id).run();
  }
  return true;
}

/** What the signing page needs to render itself. */
export async function signView(env, token) {
  const r = await riderByToken(env, token);
  if (!r) return json({ error: 'not found' }, 404);

  const doc = await waiverDoc(env);
  const existing = (await sigsFor(env, r.id)).results || [];
  const needs = ['participant', ...(r.minor ? ['guardian'] : [])];
  const done = needs.every(role => existing.some(s => s.role === role));

  return json({
    rider: {
      name: r.name, dob: r.dob, minor: !!r.minor, position: r.position,
      indemnity: r.indemnity_status,
    },
    booking: {
      ref: r.booking_id, slotDate: r.slot_date, slotHour: r.slot_hour,
      slotStart: startOf(r), slotMinutes: lengthOf(r),
      riders: r.riders, status: r.booking_status, email: r.email, phone: r.phone,
    },
    waiver: { version: doc.version, hash: doc.hash, html: doc.html },
    notice: NOTICE,
    declarations: DECLARATIONS,
    needs,
    signed: done,
    signatures: existing.map(s => ({
      role: s.role, name: s.signer_name, at: s.signed_at,
      version: s.waiver_version, hash: s.row_hash,
    })),
    signable: !['cancelled', 'expired'].includes(r.booking_status),
  });
}

/**
 * Take the signatures. One request carries the participant and, for a minor,
 * the guardian — they are at the park together, and splitting them into two
 * visits is how a rider arrives half-signed.
 */
export async function submitSignature(env, request, token) {
  const r = await riderByToken(env, token);
  if (!r) return json({ error: 'not found' }, 404);

  if (['cancelled', 'expired'].includes(r.booking_status)) {
    return json({ error: `This booking is ${r.booking_status}. Nothing to sign.` }, 409);
  }

  let doc;
  try {
    doc = await waiverDoc(env);
  } catch (e) {
    // Never record a signature against a document we cannot identify.
    await log(env, r.booking_id, 'waiver_unreadable', { message: String(e) });
    return json({ error: 'The waiver could not be read. Nothing was signed.' }, 503);
  }

  const body = await request.json().catch(() => null);
  if (!body) return json({ error: 'bad request' }, 400);

  if (body.acknowledged !== true) {
    return json({ error: 'The risk notice has to be acknowledged before signing.' }, 400);
  }

  const wanted = [{ role: 'participant', given: body.participant }];
  if (r.minor) wanted.push({ role: 'guardian', given: body.guardian });

  // Validate everything before writing anything, so a bad guardian block does
  // not leave a participant signature stranded on its own.
  const rows = [];
  for (const { role, given } of wanted) {
    const who = role === 'guardian' ? 'parent or guardian' : 'participant';
    if (!given) return json({ error: `The ${who} section is missing.` }, 400);

    const name = clean(given.name, MAX_NAME);
    if (name.length < 3) return json({ error: `Enter the ${who}'s full name.` }, 400);

    const svg = String(given.svg ?? '');
    if (svg.length < MIN_SVG) return json({ error: `The ${who} needs to sign in the box.` }, 400);
    if (svg.length > MAX_SVG) return json({ error: 'That signature is too large.' }, 400);
    if (!/^[-\d.,\sMLZmlz]+$/.test(svg)) return json({ error: 'That signature is not valid.' }, 400);

    const relationship = role === 'guardian' ? clean(given.relationship, 60) : null;
    if (role === 'guardian' && relationship.length < 3) {
      return json({ error: 'Say how you are related to the participant.' }, 400);
    }

    rows.push({
      id: crypto.randomUUID(),
      rider_id: r.id,
      booking_id: r.booking_id,
      role,
      signer_name: name,
      relationship,
      signature_svg: svg,
      waiver_version: doc.version,
      waiver_hash: doc.hash,
      declaration: DECLARATIONS[role],
      acknowledged: 1,
      signed_at: now(),
      ip: request.headers.get('cf-connecting-ip'),
      user_agent: (request.headers.get('user-agent') || '').slice(0, 400),
      medium: 'electronic',
      recorded_by: null,
      paper_ref: null,
      hash_version: HASH_VERSION,
    });
  }

  const written = await insertSignatures(env, rows);
  const complete = await rollUp(env, r, wanted.map(w => w.role));

  // Marketing consent, recorded only when this submission genuinely wrote a
  // signature — a replay must not be able to flip somebody's answer. It goes
  // on the rider and never on the signature row, because consent has to stay
  // withdrawable and a signature row is append-only. Explicitly 0 rather than
  // NULL when declined: "asked and said no" is a different fact from "never
  // asked", and only the first is an answer.
  if (written.length) {
    await env.DB.prepare(
      `UPDATE rider SET marketing_consent=?,marketing_consent_at=?,marketing_consent_by=?,updated_at=?
        WHERE id=?`)
      .bind(body.marketing === true ? 1 : 0, now(), r.minor ? 'guardian' : 'participant', now(), r.id)
      .run();
  }

  // Only what was actually written. A replayed or double-tapped submission
  // writes nothing, and must not leave a second `waiver_signed` in the log
  // suggesting it signed again — the log is evidence too.
  if (written.length) {
    await log(env, r.booking_id, 'waiver_signed', {
      rider: r.name, position: r.position,
      roles: written.map(x => x.role),
      waiverVersion: doc.version, waiverHash: doc.hash,
      rowHashes: written.map(x => x.row_hash),
    });
  }

  return json({ ok: true, signed: complete, rider: r.name, recorded: written.length });
}

/**
 * Change or withdraw marketing consent, from the rider's own ticket link.
 *
 * This is the half of POPIA consent that is easy to forget: consent that
 * cannot be withdrawn as easily as it was given is not consent. The rider
 * keeps this link, so there is no account to make and no password to forget.
 *
 * It touches nothing evidential. The signature, its hash and the archived
 * copy are untouched by this call — only the answer to a question that was
 * always optional.
 */
export async function setMarketing(env, request, token) {
  const r = await riderByToken(env, token);
  if (!r) return json({ error: 'not found' }, 404);

  const body = await request.json().catch(() => null);
  if (!body || typeof body.marketing !== 'boolean') {
    return json({ error: 'marketing must be true or false' }, 400);
  }

  await env.DB.prepare(
    `UPDATE rider SET marketing_consent=?,marketing_consent_at=?,marketing_consent_by=?,updated_at=?
      WHERE id=?`)
    .bind(body.marketing ? 1 : 0, now(), r.minor ? 'guardian' : 'participant', now(), r.id)
    .run();

  await log(env, r.booking_id, 'marketing_consent', {
    rider: r.name, position: r.position, given: body.marketing,
  });

  return json({ ok: true, marketing: body.marketing });
}

/** A rider plus the booking context the paper path needs. By id, not token:
 *  staff reach this from the day sheet, never from a rider's own link. */
const riderById = (env, id) => env.DB.prepare(
  `SELECT r.id, r.booking_id, r.position, r.name, r.dob, r.minor,
          r.indemnity_status, r.checked_in_at,
          b.status AS booking_status, b.slot_date, b.slot_hour, b.slot_start_min, b.slot_minutes
     FROM rider r JOIN booking b ON b.id = r.booking_id
    WHERE r.id = ?`).bind(id).first();

/** What a phone camera produces, and nothing else. */
const SHEET_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const MAX_SHEET = 4 * 1024 * 1024;

/** One object per rider: a single sheet can carry both signatures on it, so
 *  both rows of a recording point at the same key and the same digest. */
const sheetKey = (bookingId, riderId) => `paper/${bookingId}/${riderId}.jpg`;

/**
 * Take the photograph of a signed sheet, before the record that cites it.
 *
 * It has to go first, because a signature row is append-only: there is no
 * later UPDATE that could bolt a photo onto a record already written. The key
 * is derived from the rider, so a retry overwrites rather than accumulating
 * orphans, and an abandoned upload leaves at most one object.
 *
 * The digest is computed HERE, over the bytes actually stored, and never
 * taken from the client. That is the whole point: recordPaperSignature reads
 * it back from the object and writes it into a row whose row_hash covers it,
 * so swapping the object afterwards is detectable by anyone holding the row.
 * A digest the client could choose would pin nothing.
 */
export async function uploadPaperSheet(env, request, riderId, actor) {
  if (!env.WAIVERS) return json({ error: 'no waiver bucket is bound' }, 503);

  const r = await riderById(env, riderId);
  if (!r) return json({ error: 'not found' }, 404);

  const type = (request.headers.get('content-type') || '').split(';')[0].trim();
  if (!SHEET_TYPES[type]) return json({ error: 'the photo must be JPEG, PNG or WebP' }, 415);
  if (!request.body) return json({ error: 'no photo in the request' }, 400);

  // Buffered rather than streamed, unlike the gallery: the digest is the
  // reason this exists and it cannot be taken without the bytes. A sheet is
  // one page, shrunk in the browser first, so this stays small.
  const bytes = await request.arrayBuffer();
  if (!bytes.byteLength) return json({ error: 'that photo was empty' }, 400);
  if (bytes.byteLength > MAX_SHEET) {
    return json({ error: `that photo is over ${MAX_SHEET / 1024 / 1024}MB` }, 413);
  }

  const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    .map(b => b.toString(16).padStart(2, '0')).join('');

  const key = sheetKey(r.booking_id, r.id);
  await env.WAIVERS.put(key, bytes, {
    httpMetadata: { contentType: type },
    customMetadata: { sha256: digest, rider: r.id, by: actor.username, at: now() },
  });

  return json({ ok: true, bytes: bytes.byteLength, sha256: digest });
}

/**
 * Read a filed sheet back. Behind the admin session gate and never cached:
 * this is a photograph of somebody's signed indemnity, so it does not go
 * anywhere near the public /media/<key> route the gallery uses, and a rider's
 * own ticket link cannot reach it either — that link is forwardable.
 */
export async function readPaperSheet(env, riderId) {
  if (!env.WAIVERS) return json({ error: 'no waiver bucket is bound' }, 503);
  const r = await riderById(env, riderId);
  if (!r) return json({ error: 'not found' }, 404);

  const obj = await env.WAIVERS.get(sheetKey(r.booking_id, r.id));
  if (!obj) return json({ error: 'no sheet on file for that rider' }, 404);

  return new Response(obj.body, {
    headers: {
      'content-type': obj.httpMetadata?.contentType || 'image/jpeg',
      'cache-control': 'private, no-store',
      'content-disposition': `inline; filename="sheet-${r.booking_id}-${r.position}.jpg"`,
    },
  });
}

/**
 * Record a form that was signed on paper.
 *
 * The paper form (docs/the-ropes-waiver.pdf, printed from /waiver) exists for
 * a flat battery or a walk-up. Until this, signing one reached nothing: the
 * rider's indemnity_status stayed unsigned and the check-in gate turned them
 * away at the water holding a completed form. The gate is right to refuse
 * what it cannot see; the fix is to let a named staff member tell it.
 *
 * Three things keep this from becoming a way to wave people through:
 *
 *   - It writes a real signature row, so the record is as discoverable,
 *     retained, archived and verifiable as any other. It is not a flag.
 *   - medium='paper' and recorded_by are on the row and in the hash. The
 *     evidence here is a named person attesting they saw a signed sheet,
 *     which is weaker than a mark drawn on the rider's own device, and the
 *     record says so rather than flattening the two together.
 *   - It fails closed on the version. The printed form carries its version
 *     (item 27), and a sheet from an old stack is refused with instructions
 *     rather than filed under today's wording. Recording the wrong version
 *     is worse than recording nothing: it puts a hash against words the
 *     signer never saw.
 */
export async function recordPaperSignature(env, request, riderId, actor) {
  const r = await riderById(env, riderId);
  if (!r) return json({ error: 'not found' }, 404);

  if (['cancelled', 'expired'].includes(r.booking_status)) {
    return json({ error: `That booking is ${r.booking_status}. Nothing to record.` }, 409);
  }

  let doc;
  try {
    doc = await waiverDoc(env);
  } catch (e) {
    await log(env, r.booking_id, 'waiver_unreadable', { message: String(e) });
    return json({ error: 'The waiver could not be read. Nothing was recorded.' }, 503);
  }

  const body = await request.json().catch(() => null);
  if (!body) return json({ error: 'bad request' }, 400);

  // The version printed on the sheet in the staff member's hand. Refused on a
  // mismatch: we hold the text of the current wording and can hash it, and we
  // do not hold the text of an older printing, so filing one under today's
  // hash would be a quiet lie in the one record meant to prevent them.
  const stated = clean(body.waiverVersion, 40);
  if (!stated) return json({ error: 'Enter the form version printed on the sheet.' }, 400);
  if (stated !== doc.version) {
    return json({
      error: `That sheet is version ${stated}; the current form is ${doc.version}. `
           + 'It is an old printing. Have them sign a current form, and reprint the stack.',
      code: 'stale_form', current: doc.version,
    }, 409);
  }

  const wanted = [{ role: 'participant', given: body.participant }];
  if (r.minor) wanted.push({ role: 'guardian', given: body.guardian });

  const paperRef = clean(body.paperRef, 120) || null;

  // The photo is uploaded just before this call, because a signature row is
  // append-only and nothing can bolt one onto a record already written. The
  // digest is read off the STORED object, never off the request body: the row
  // has to pin the bytes that are actually in the bucket, or it pins nothing.
  let photo = null;
  if (body.sheet === true) {
    const key = sheetKey(r.booking_id, r.id);
    const head = env.WAIVERS ? await env.WAIVERS.head(key) : null;
    if (!head) {
      return json({ error: 'The photo of the sheet did not arrive. Nothing was recorded.' }, 400);
    }
    const sha = head.customMetadata?.sha256;
    if (!sha) {
      return json({ error: 'That photo could not be fingerprinted. Nothing was recorded.' }, 500);
    }
    photo = { key, sha256: sha, bytes: head.size ?? null };
  }

  const rows = [];
  for (const { role, given } of wanted) {
    const who = role === 'guardian' ? 'parent or guardian' : 'participant';
    if (!given) return json({ error: `The ${who} section is missing.` }, 400);

    const name = clean(given.name, MAX_NAME);
    if (name.length < 3) return json({ error: `Enter the ${who}'s name as signed.` }, 400);

    const relationship = role === 'guardian' ? clean(given.relationship, 60) : null;
    if (role === 'guardian' && relationship.length < 3) {
      return json({ error: 'Enter how the guardian is related to the rider.' }, 400);
    }

    rows.push({
      id: crypto.randomUUID(),
      rider_id: r.id,
      booking_id: r.booking_id,
      role,
      signer_name: name,
      relationship,
      // The drawn mark is on the sheet. This column holds the mark, and for a
      // paper record there is not one in the database — so it is empty rather
      // than filled with something that would read as a signature.
      signature_svg: '',
      waiver_version: doc.version,
      waiver_hash: doc.hash,
      declaration: DECLARATIONS[role],
      // The whole form, risk notice included, was physically in their hands:
      // that is what s49 asks for, and it is the one thing paper does better.
      acknowledged: 1,
      signed_at: now(),
      ip: null,
      user_agent: null,
      medium: 'paper',
      recorded_by: actor.username,
      paper_ref: paperRef,
      hash_version: HASH_VERSION,
      // Both rows of one recording cite the same sheet: a single page can
      // carry the participant's and the guardian's signature.
      photo_key: photo?.key ?? null,
      photo_sha256: photo?.sha256 ?? null,
      photo_bytes: photo?.bytes ?? null,
    });
  }

  const written = await insertSignatures(env, rows);
  if (!written.length) {
    return json({
      error: `${r.name} already has a signature on file. Nothing was changed.`,
      code: 'already_signed',
    }, 409);
  }

  const complete = await rollUp(env, r, wanted.map(w => w.role));

  // The sheet now carries a Yes/No tick. Blank means nobody asked, which is
  // the NULL a rider row starts with and is not an answer — so only an
  // explicit boolean is written.
  if (typeof body.marketing === 'boolean') {
    await env.DB.prepare(
      `UPDATE rider SET marketing_consent=?,marketing_consent_at=?,marketing_consent_by=?,updated_at=?
        WHERE id=?`)
      .bind(body.marketing ? 1 : 0, now(), r.minor ? 'guardian' : 'participant', now(), r.id)
      .run();
  }

  await log(env, r.booking_id, 'waiver_recorded_on_paper', {
    rider: r.name, position: r.position,
    roles: written.map(x => x.role),
    waiverVersion: doc.version, waiverHash: doc.hash,
    rowHashes: written.map(x => x.row_hash),
    paperRef, by: actor.username,
    photo: photo ? { key: photo.key, sha256: photo.sha256, bytes: photo.bytes } : null,
  });

  return json({
    ok: true, signed: complete, rider: r.name,
    recorded: written.length, roles: written.map(x => x.role),
    sheet: photo ? { sha256: photo.sha256, bytes: photo.bytes } : null,
  });
}

/**
 * A second copy, in object storage, written once and never again.
 *
 * D1 remains the canonical record: the signature row holds the drawn mark and
 * every evidential field, so an unbound bucket loses nothing. This is
 * redundancy against the risk that actually matters over a nine-year minor
 * retention — a database lost, an account closed, a row deleted by mistake.
 *
 * It is deliberately NOT the gallery bucket. That one is served publicly at
 * /media/<key>, and signed waivers have no business behind a public route.
 * When WAIVERS is unbound this logs rather than failing quietly, because a
 * backup nobody knows is missing is worse than no backup at all.
 */
async function archive(env, row) {
  if (!env.WAIVERS) {
    await log(env, row.booking_id, 'waiver_archive_skipped',
              { rider_id: row.rider_id, role: row.role, reason: 'WAIVERS bucket not bound' });
    return;
  }
  const key = `waivers/${row.booking_id}/${row.rider_id}.${row.role}.json`;
  try {
    if (await env.WAIVERS.head(key)) return;   // written once, never rewritten
    await env.WAIVERS.put(key, JSON.stringify(row, null, 2), {
      httpMetadata: { contentType: 'application/json' },
    });
  } catch (e) {
    await log(env, row.booking_id, 'waiver_archive_failed',
              { rider_id: row.rider_id, role: row.role, message: String(e) });
  }
}

async function log(env, bookingId, kind, detail) {
  try {
    await env.DB.prepare(
      'INSERT INTO event_log (booking_id,kind,detail,created_at) VALUES (?,?,?,?)')
      .bind(bookingId, kind, JSON.stringify(detail), now()).run();
  } catch { /* logging must never break signing */ }
}
