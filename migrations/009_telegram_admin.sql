-- 009: tie a staff Telegram chat to a named admin.
--
-- Until now a telegram_link knew the chat and its role but nothing else, so
-- the event log could say a booking was approved "via telegram" and never by
-- whom — the very gap migration 006 closed for the web. The identity already
-- exists in `admin`; what was missing was the join.
--
-- No phone number or email is wanted here. The chat is bound by a one-time
-- link pressed while already signed in as a named admin, so who made it is
-- known at the moment it is minted and needs no second, unverified copy of
-- the person's contact details to confirm it.

ALTER TABLE telegram_invite ADD COLUMN admin_id TEXT;
ALTER TABLE telegram_link   ADD COLUMN admin_id TEXT;

CREATE INDEX IF NOT EXISTS telegram_link_admin ON telegram_link(admin_id);

-- SQLite has no ADD COLUMN IF NOT EXISTS, so re-running this file fails with
-- "duplicate column name: admin_id". That error means it is already applied.
