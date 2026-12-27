-- Check-in. Each rider carries an unguessable token; the QR on their ticket
-- is a Telegram deep link holding it, so staff scan with an ordinary phone
-- camera and the bot answers. A bot cannot open a camera itself.
ALTER TABLE rider ADD COLUMN checkin_token TEXT;
ALTER TABLE rider ADD COLUMN checked_in_at TEXT;
ALTER TABLE rider ADD COLUMN checked_in_by TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_rider_checkin ON rider(checkin_token);
