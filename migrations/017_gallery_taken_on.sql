-- When a gallery photo was taken, so the marketing consent of item 32 can
-- actually be checked before it is published.
--
-- Nothing in this project links a photo to the people in it. There is no
-- tagging and no face recognition, and there should not be: that would be
-- biometric processing under POPIA s1 and a far bigger undertaking than the
-- problem needs.
--
-- What the park does know is who was at the water on a given day. So the
-- guard is a date: with taken_on set, the admin gallery can say that on that
-- day N riders had not agreed to appear, and name them. That is a prompt to
-- look at the photo, NOT a finding that any of them is in it. The wording in
-- the admin view says so, and it must keep saying so — a guard that reads as
-- a verdict is worse than none, because it invites publishing on a green
-- tick that was never checking the right thing.
--
-- Nullable on purpose. Photos already in the gallery genuinely have no date
-- recorded, and inventing one — the upload time, say — would be a guess
-- dressed as a fact, which is the opposite of what this is for. Those simply
-- report that they cannot be checked.
ALTER TABLE gallery ADD COLUMN taken_on TEXT;   -- YYYY-MM-DD, local park date

CREATE INDEX IF NOT EXISTS gallery_taken_on ON gallery(taken_on);
