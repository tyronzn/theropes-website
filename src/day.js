/**
 * Day — one Durable Object per date, owning every reservation on it.
 *
 * This replaces Slot, which was one object per hour. That worked for exactly
 * as long as every session was an hour: sessions are now 15, 30, 60 and 70
 * minutes (docs/rate-model.md), so a booking spans a run of 15-minute cells
 * and the group coaching session spans five of them, overrunning the hour.
 *
 * Holding five cells through five separate objects is five separate
 * decisions. Two parties booking overlapping spans can interleave and each
 * win some of the cells they asked for — an overlap nobody can see, which is
 * the precise failure the old object existed to prevent. Serialising per hour
 * stopped being enough the moment a session could cross an hour boundary.
 *
 * One object per day makes the whole reservation a single serialised
 * decision. It also answers a day's availability in one call where the old
 * shape cost nine, which matters on a 10ms CPU budget.
 *
 * It owns overlap and the park's opening window, and nothing else. Who may
 * book which band, on which weekday, at what price, up to how many riders and
 * against what day-wide cap is the rate's business, settled in createBooking
 * before anything reaches here.
 */
export class Day {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.holdMs = Number(env.HOLD_MINUTES || 10) * 60_000;
    this.step = Number(env.GRID_MINUTES || 15);
    this.opens = Number(env.OPEN_HOUR || 8) * 60;
    // LAST_SLOT_HOUR is the last hour a session may START in the old shape, so
    // the water closes an hour after it. A session must finish by then.
    this.closes = (Number(env.LAST_SLOT_HOUR || 16) + 1) * 60;
  }

  /** Live reservations, with lapsed unconfirmed holds dropped on read. */
  async live() {
    const all = (await this.state.storage.get('holds')) || {};
    const now = Date.now();
    let changed = false;
    for (const [id, h] of Object.entries(all)) {
      if (h.expires && h.expires < now && !h.confirmed) { delete all[id]; changed = true; }
    }
    if (changed) await this.state.storage.put('holds', all);
    return all;
  }

  /* Two sessions clash when each begins before the other has ended. Touching
     end to start is not a clash: 08:00-08:30 and 08:30-09:00 both stand. */
  clash(a, b) {
    return a.start < b.start + b.minutes && b.start < a.start + a.minutes;
  }

  /** Is this span already spoken for by somebody other than `mine`? */
  taken(all, want, mine) {
    return Object.entries(all).some(([id, h]) => id !== mine && this.clash(h, want));
  }

  /* Starts land on the grid; ends land wherever the duration puts them. The
     70-minute session finishes at 09:10 and the next start is 09:15, so the
     grid leaves the changeover rather than having to model it. */
  fits(want) {
    return Number.isInteger(want.start) && Number.isInteger(want.minutes)
      && want.minutes > 0
      && want.start % this.step === 0
      && want.start >= this.opens
      && want.start + want.minutes <= this.closes;
  }

  async fetch(request) {
    const { action, bookingId, start, minutes, riders } = await request.json();
    const all = await this.live();
    const want = { start: Number(start), minutes: Number(minutes) };

    // Every start on the grid at which a session of this length would fit.
    // Asked per band, because a 15-minute gap takes a 15-minute session and
    // nothing longer — availability is a different answer for each duration.
    if (action === 'starts') {
      const mins = Number(minutes) || Number(this.env.SLOT_MINUTES || 60);
      const starts = [];
      for (let s = this.opens; s + mins <= this.closes; s += this.step) {
        if (!this.taken(all, { start: s, minutes: mins })) starts.push(s);
      }
      return Response.json({
        starts,
        minutes: mins,
        step: this.step,
        opens: this.opens,
        closes: this.closes,
        // What is gone, so a picker can show the shape of the day rather than
        // only the gaps. No booking id leaves here: this answer is public.
        busy: Object.values(all)
          .map(h => ({ start: h.start, minutes: h.minutes }))
          .sort((a, b) => a.start - b.start),
      });
    }

    if (action === 'hold') {
      if (!this.fits(want)) {
        return Response.json({ ok: false, reason: 'outside_hours' }, { status: 409 });
      }
      if (this.taken(all, want, bookingId)) {
        return Response.json({ ok: false, reason: 'taken' }, { status: 409 });
      }
      all[bookingId] = {
        ...want, riders, expires: Date.now() + this.holdMs, confirmed: false,
      };
      await this.state.storage.put('holds', all);
      return Response.json({ ok: true, holdExpires: all[bookingId].expires });
    }

    if (action === 'confirm') {
      if (!all[bookingId]) {                     // hold lapsed — re-check before confirming
        if (!this.fits(want)) {
          return Response.json({ ok: false, reason: 'outside_hours' }, { status: 409 });
        }
        if (this.taken(all, want, bookingId)) {
          return Response.json({ ok: false, reason: 'taken' }, { status: 409 });
        }
        all[bookingId] = { ...want, riders, confirmed: true };
      } else {
        all[bookingId].confirmed = true;
        delete all[bookingId].expires;
      }
      await this.state.storage.put('holds', all);
      return Response.json({ ok: true });
    }

    if (action === 'release') {
      delete all[bookingId];
      await this.state.storage.put('holds', all);
      return Response.json({ ok: true });
    }

    return Response.json({ ok: false, reason: 'unknown_action' }, { status: 400 });
  }
}
