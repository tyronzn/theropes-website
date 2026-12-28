-- 011: two prices on the public booking page, Home Towers kept behind a link.
--
-- `public` was doing two jobs at once: "this label may be shown to a customer"
-- and "this appears on the public rate cards". Hiding the Home Towers guest
-- bands by setting public=0 would have been wrong — a guest's own booking
-- would then read "Member session" on /account, which it is not. So the two
-- meanings are separated:
--
--   public=1, listed=1  General Public, Under 18   — on the cards
--   public=1, listed=0  Home Towers guest bands    — a guest sees their own
--                                                    label; not on the cards
--   public=0, listed=0  member bands               — internal, never shown
--
-- `minors_only` replaces a hardcoded `rateId === 'ht_child_guest'` check in
-- createBooking, so adding an under-18 band does not mean adding another
-- special case in the Worker.

ALTER TABLE rate ADD COLUMN listed      INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rate ADD COLUMN minors_only INTEGER NOT NULL DEFAULT 0;

UPDATE rate SET listed = 1 WHERE id = 'public';
UPDATE rate SET listed = 0 WHERE id IN ('ht_adult_guest','ht_child_guest','ht_member','ht_member_female');
UPDATE rate SET minors_only = 1 WHERE id = 'ht_child_guest';

-- The public under-18 band. R150, matching the guest child band, so nobody
-- who was already paying it sees a rise.
INSERT INTO rate (id,label,cents,needs_approval,public,sort,listed,minors_only)
VALUES ('public_minor','Under 18',15000,0,1,1,1,1)
ON CONFLICT(id) DO UPDATE SET
  label=excluded.label, cents=excluded.cents, public=excluded.public,
  listed=excluded.listed, minors_only=excluded.minors_only;

UPDATE rate SET sort = 0 WHERE id = 'public';
