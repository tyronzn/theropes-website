import yoco from './yoco.js';
import stripe from './stripe.js';
import arrival from './arrival.js';

/**
 * Every provider exposes the same four methods, so switching is a one-line
 * change in wrangler.toml (PAYMENT_PROVIDER) plus the matching secrets.
 * Nothing outside this folder knows which one is live.
 *
 * `arrival` is the odd one: it takes no money online and settles the booking
 * in place, for a park with no provider wired up yet. Callers may read
 * `collectsOnline` — when the money moves — but still never the name.
 */
const providers = { yoco, stripe, arrival };

export function provider(env) {
  const p = providers[(env.PAYMENT_PROVIDER || 'yoco').toLowerCase()];
  if (!p) throw new Error(`unknown PAYMENT_PROVIDER: ${env.PAYMENT_PROVIDER}`);
  return p;
}
