-- Recording a form that was signed on paper.
--
-- docs/the-ropes-waiver.pdf is the fallback for a flat battery or a walk-up,
-- and until now a sheet signed on it reached nothing: rider.indemnity_status
-- stayed unsigned and the check-in gate refused that rider at the water with
-- a form in their hand. Staff had no way to say otherwise.
--
-- A paper record goes in `signature` rather than a table of its own, because
-- retention, the R2 archive, scripts/verify-signatures.mjs and any future
-- "what evidence do we hold for this rider" query all already point here. A
-- second table drops silently out of all four.
--
-- But it is NOT the same evidence and must never read as though it were:
--
--   medium        'electronic' = the rider drew it on their own device from
--                 their own ticket link. 'paper' = a sheet was signed in
--                 front of a named staff member, who filed it. The mark
--                 itself is on the sheet, so signature_svg is empty for a
--                 paper row — the column holds the drawn mark, and for paper
--                 there isn't one in the database.
--   recorded_by   the admin who attests to having seen the signed sheet.
--                 An electronic signature identifies the signer; a paper one
--                 rests on this person, so the row has to name them.
--   paper_ref     where the sheet is filed, in staff's own words.
--
-- hash_version exists because row_hash is recomputed years later by a script
-- that must not need this file. Appending columns to the hash input would
-- silently change the hash of every row already written, and the verifier
-- would report the whole table as tampered with. Instead: v1 rows hash the
-- original fourteen fields, v2 appends the three above. New columns bump the
-- version, never reorder what came before.
ALTER TABLE signature ADD COLUMN medium       TEXT    NOT NULL DEFAULT 'electronic';
ALTER TABLE signature ADD COLUMN recorded_by  TEXT;
ALTER TABLE signature ADD COLUMN paper_ref    TEXT;
ALTER TABLE signature ADD COLUMN hash_version INTEGER NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS idx_signature_medium ON signature(medium);
