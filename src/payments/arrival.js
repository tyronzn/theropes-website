/**
 * Paying at the park.
 *
 * Not really a payment provider — it is the absence of one, wearing the same
 * interface so that nothing outside this folder has to care. The park has
 * always taken money at the desk; this lets the website take the booking
 * without pretending an online payment happened.
 *
 * `collectsOnline: false` is the single thing callers may branch on, and it
 * says WHEN the money moves, never which provider is live. Switching to Yoco
 * or Stripe later is still one line in wrangler.toml and nothing else.
 */
export default {
  name: 'arrival',
  collectsOnline: false,

  /** There is no checkout to send anyone to: the booking settles in place. */
  async createCheckout(_env, { booking }) {
    return { ref: null, redirectUrl: null, amount: booking.amount_cents };
  },

  /** Nothing calls us back, so there is nothing to verify. */
  async verifyWebhook() { return false; },

  parseEvent() { return null; },
};
