import yoco from './yoco.js';
import stripe from './stripe.js';

/**
 * Both providers expose the same four methods, so switching is a one-line
 * change in wrangler.toml (PAYMENT_PROVIDER) plus the matching secrets.
 * Nothing outside this folder knows which one is live.
 */
const providers = { yoco, stripe };

export function provider(env) {
  const p = providers[(env.PAYMENT_PROVIDER || 'yoco').toLowerCase()];
  if (!p) throw new Error(`unknown PAYMENT_PROVIDER: ${env.PAYMENT_PROVIDER}`);
  return p;
}
