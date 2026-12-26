/**
 * Slot — one Durable Object per time slot.
 *
 * Capacity lives here and nowhere else. Two people hitting "Pay" on the last
 * seat at the same moment both succeed against a plain D1 INSERT; routed
 * through this object their requests are serialised and the second is refused.
 */
export class Slot {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.capacity = Number(env.SLOT_CAPACITY || 4);
    this.holdMs = Number(env.HOLD_MINUTES || 10) * 60_000;
  }

  async holds() {
    const all = (await this.state.storage.get('holds')) || {};
    const now = Date.now();
    let changed = false;
    for (const [id, h] of Object.entries(all)) {
      if (h.expires && h.expires < now && !h.confirmed) { delete all[id]; changed = true; }
    }
    if (changed) await this.state.storage.put('holds', all);
    return all;
  }

  taken(all) {
    return Object.values(all).reduce((n, h) => n + h.riders, 0);
  }

  async fetch(request) {
    const { action, bookingId, riders } = await request.json();
    const all = await this.holds();

    if (action === 'free') {
      return Response.json({ free: this.capacity - this.taken(all), capacity: this.capacity });
    }

    if (action === 'hold') {
      const free = this.capacity - this.taken(all);
      if (riders > free) return Response.json({ ok: false, reason: 'full', free }, { status: 409 });
      all[bookingId] = { riders, expires: Date.now() + this.holdMs, confirmed: false };
      await this.state.storage.put('holds', all);
      return Response.json({ ok: true, free: free - riders, holdExpires: all[bookingId].expires });
    }

    if (action === 'confirm') {
      if (!all[bookingId]) {                       // hold lapsed — re-check before confirming
        const free = this.capacity - this.taken(all);
        if (riders > free) return Response.json({ ok: false, reason: 'full', free }, { status: 409 });
        all[bookingId] = { riders, confirmed: true };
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
