-- 014: marketing consent, unbundled from the indemnity.
--
-- Clause 2.3 used to BE the consent, inside a form nobody can decline and
-- still ride. POPIA consent has to be voluntary and specific, so bundling it
-- with a mandatory document is the one shape it cannot take. The clause now
-- points at a separate optional tick, and this is where the answer lives.
--
-- It is on `rider`, not on `signature`, for one reason: consent must be
-- withdrawable, and a signature row is append-only by design. The two cannot
-- share a row without one of them losing the property that matters.
--
-- Three states, and the difference is worth keeping:
--   NULL  never asked      (riders who signed before this existed)
--   0     asked, declined
--   1     asked, given
-- Only 1 permits use. NULL and 0 both mean no, but they are not the same fact.
--
-- SQLite has no ADD COLUMN IF NOT EXISTS. Re-running this fails with
-- "duplicate column name: marketing_consent", which means it is already applied.

ALTER TABLE rider ADD COLUMN marketing_consent    INTEGER;
ALTER TABLE rider ADD COLUMN marketing_consent_at TEXT;
ALTER TABLE rider ADD COLUMN marketing_consent_by TEXT;  -- participant | guardian
