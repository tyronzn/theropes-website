#!/usr/bin/env node
/**
 * Check every stored signature against its own hash.
 *
 * A row_hash nobody can recompute is decoration. This is the tool that makes
 * it evidence: it reads the signature table and recomputes the hash over the
 * same columns, in the same order, that src/signing.js used when the rider
 * signed. A row that has been edited since — by anyone, including the park —
 * no longer matches, and is named here.
 *
 *   node scripts/verify-signatures.mjs            # local D1
 *   node scripts/verify-signatures.mjs --remote   # production D1
 *   node scripts/verify-signatures.mjs --booking TR-12345
 *
 * Exit code is 1 if anything failed, so it can be run on a schedule.
 *
 * It deliberately does not depend on the Worker. If the Worker is gone, this
 * still verifies an export, which is the situation that matters in a claim
 * years from now. Keep this file with the data.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const sha256 = s => createHash('sha256').update(s, 'utf8').digest('hex');

// Must match rowHash() in src/signing.js exactly, field order and version
// switch included. Each row says which layout it was written with: columns
// are appended as the record grows, never reordered, so a signature taken
// years before a schema change still recomputes to the hash it was stored
// with. Add a column, append it under a new version here and there.
//
//   v1  the original fourteen fields
//   v2  adds medium, recorded_by, paper_ref (a form signed on paper)
const recompute = r => {
  const fields = [
    r.id, r.rider_id, r.booking_id, r.role, r.signer_name, r.relationship || '',
    sha256(r.signature_svg ?? ''), r.waiver_version, r.waiver_hash, r.declaration,
    String(r.acknowledged), r.signed_at, r.ip || '', r.user_agent || '',
  ];
  if (Number(r.hash_version || 1) >= 2) {
    fields.push(r.medium || 'electronic', r.recorded_by || '', r.paper_ref || '');
  }
  return sha256(fields.join('\u001f'));
};

const args = process.argv.slice(2);
const remote = args.includes('--remote');
const booking = args[args.indexOf('--booking') + 1];
const where = args.includes('--booking') ? ` WHERE booking_id='${booking.replace(/'/g, "''")}'` : '';

// Through a shell, with the SQL quoted by hand. Without the quotes a Windows
// shell splits the statement on its spaces and wrangler sees six unknown
// arguments; without the shell, Node 24 refuses to spawn npx.cmd at all.
const raw = execFileSync('npx', [
  'wrangler', 'd1', 'execute', 'theropes', remote ? '--remote' : '--local',
  '--json', '--command', `"SELECT * FROM signature${where} ORDER BY signed_at"`,
], { encoding: 'utf8', shell: true, maxBuffer: 64 * 1024 * 1024 });

const rows = JSON.parse(raw.slice(raw.indexOf('[')))[0]?.results || [];
if (!rows.length) {
  console.log('No signatures found.');
  process.exit(0);
}

let bad = 0;
for (const r of rows) {
  const got = recompute(r);
  const ok = got === r.row_hash;
  if (!ok) bad++;
  // The medium is printed because the two are not the same evidence: a paper
  // row rests on the named staff member who filed the sheet, and anyone
  // reading this years later needs to know which they are holding.
  const how = r.medium === 'paper' ? `PAPER, filed by ${r.recorded_by || '?'}` : 'signed on device';
  console.log(
    `${ok ? 'ok  ' : 'FAIL'}  ${r.booking_id}  ${r.role.padEnd(11)} ${String(r.signer_name).padEnd(22)}`
    + `  ${String(r.signed_at).slice(0, 19)}  waiver ${r.waiver_version}  ${how}`);
  if (r.medium === 'paper' && r.paper_ref) console.log(`        sheet filed: ${r.paper_ref}`);
  if (!ok) console.log(`        stored     ${r.row_hash}\n        recomputed ${got}`);
}

const paper = rows.filter(r => r.medium === 'paper').length;
console.log(`\n${rows.length} signature(s), ${bad} failed.`);
if (paper) console.log(
  `${paper} of them were signed on paper. The mark itself is on those sheets, not here — `
  + 'this record is a named staff attestation that the sheet exists and was seen.');
if (bad) console.log('A failure means the row changed after it was signed. Treat it as a tampered record.');
process.exit(bad ? 1 : 0);
