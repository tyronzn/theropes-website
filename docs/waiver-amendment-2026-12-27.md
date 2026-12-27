# Waiver amendment — "not under the influence" declaration

**Date:** 2026-12-27
**Applies to:** `the Ropes LIABILITY WAIVER & INDEMNITY FORM.pdf`
**Reason:** `/legal#conduct` publishes an alcohol rule. Before this amendment the
signed form had **no** alcohol, drugs or intoxication clause anywhere — the
policy said it, the signature did not cover it.

The web copies in `public/index.html#waiver` and `public/legal.html` have already
been changed and are the **source of truth**. This file exists only so the PDF
can be brought in line; delete it once the PDF is reissued.

---

## What changes

**Clause 4, Fitness to Participate**, becomes a numbered list. The existing
sentence becomes 4.1 unchanged; 4.2 and 4.3 are new.

> **4. Fitness to Participate**
>
> **4.1** I confirm that I am physically fit and capable of participating in
> activities at The Ropes and have not been advised by a medical professional
> not to participate.
>
> **4.2** I confirm that I am not under the influence of alcohol, and not under
> the influence of any drug or medication — prescribed or otherwise — that may
> impair my judgement, balance, coordination, reaction time or ability to
> participate safely.
>
> **4.3** I agree that I will not ride after consuming alcohol at any point
> during my visit, and I understand that The Ropes may refuse or end my session
> if staff reasonably believe I am impaired, and that a session refused or ended
> for this reason is not refunded.

## What deliberately does not change

- **No clause is renumbered.** 5 (Medical Consent), 6 (Emergency Medical
  Assistance) and the Parent / Guardian Consent block keep their numbers, so a
  waiver signed before this amendment still reads correctly against the new one.
- **No new DocuSign tabs.** 4.2 and 4.3 are static clause text, not fields. The
  template tab labels in `CLAUDE.md` item 4 are unchanged — no signer, date or
  initial tab is added. If a separate initial beside 4.2 is wanted later, that
  *is* a new tab and a template change.
- **The parent/guardian block is untouched.** 4.2 is the participant's own
  declaration; an under-18 participant signs it themselves.

## Why clause 4 and not clause 2

4.2 is a declaration of fact about the signer's state, which is what clause 4
already is. Clause 2 is agreements to do things. 4.3 is an agreement, and sits
with 4.2 because it is the same subject and reads as one block.

## Where this is enforced

Nowhere in code, and it cannot be. There is no API check for sobriety — 4.3
hands the judgement to staff on the day, which is the only place it can live.
The money consequence ("not refunded") matches the no-show rule at
`/legal#cancellations`; if that rule changes, this clause changes with it.
