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
 * The hash stored on the row. Covers every column a dispute would turn on,
 * in a fixed order so it can be recomputed years later. signature_svg is
 * folded in by its own digest rather than inline, so recomputing does not
 * mean re-serialising tens of kilobytes of path data.
 */
async function rowHash(r, svgHash) {
  return sha256Hex([
    r.id, r.rider_id, r.booking_id, r.role, r.signer_name, r.relationship || '',
    svgHash, r.waiver_version, r.waiver_hash, r.declaration,
    String(r.acknowledged), r.signed_at, r.ip || '', r.user_agent || '',
  ].join('\u001f'));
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
    });
  }

  const written = [];
  for (const row of rows) {
    row.row_hash = await rowHash(row, await sha256Hex(row.signature_svg));
    try {
      await env.DB.prepare(
        `INSERT INTO signature
           (id,rider_id,booking_id,role,signer_name,relationship,signature_svg,
            waiver_version,waiver_hash,declaration,acknowledged,signed_at,ip,
            user_agent,row_hash)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(row.id, row.rider_id, row.booking_id, row.role, row.signer_name,
              row.relationship, row.signature_svg, row.waiver_version, row.waiver_hash,
              row.declaration, row.acknowledged, row.signed_at, row.ip,
              row.user_agent, row.row_hash).run();
    } catch (e) {
      // The unique index on (rider_id, role) is the guard: a second tab, a
      // double tap or a replayed request lands here rather than writing a
      // duplicate record.
      if (String(e).includes('UNIQUE')) continue;
      throw e;
    }
    written.push(row);
    await archive(env, row);
  }

  // Signed once every role this rider needs has a row.
  const have = (await sigsFor(env, r.id)).results || [];
  const complete = wanted.every(w => have.some(s => s.role === w.role));

  if (complete) {
    await env.DB.prepare('UPDATE rider SET indemnity_status=?,updated_at=? WHERE id=?')
      .bind('signed', now(), r.id).run();

    // The booking counts as signed only once every rider on it has.
    const outstanding = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM rider WHERE booking_id=? AND indemnity_status<>'signed'`)
      .bind(r.booking_id).first();
    if (!outstanding?.n) {
      await env.DB.prepare('UPDATE booking SET indemnity_status=?,updated_at=? WHERE id=?')
        .bind('signed', now(), r.booking_id).run();
    }
  }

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
