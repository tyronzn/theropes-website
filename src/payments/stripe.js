// Stripe Checkout — https://docs.stripe.com/api/checkout/sessions
import { rangeOf } from '../session.js';

export default {
  name: 'stripe',

  async createCheckout(env, { booking, successUrl, cancelUrl }) {
    const form = new URLSearchParams({
      mode: 'payment',
      success_url: successUrl,
      cancel_url: cancelUrl,
      client_reference_id: booking.id,
      'metadata[bookingId]': booking.id,
      'line_items[0][quantity]': '1',
      'line_items[0][price_data][currency]': 'zar',
      'line_items[0][price_data][unit_amount]': String(booking.amount_cents),
      'line_items[0][price_data][product_data][name]':
        `${booking.riders} rider(s) — ${booking.slot_date} ${rangeOf(booking)}`,
    });
    const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Idempotency-Key': booking.id,
      },
      body: form,
    });
    if (!res.ok) throw new Error(`stripe checkout ${res.status}: ${await res.text()}`);
    const j = await res.json();
    return { ref: j.id, redirectUrl: j.url };
  },

  async verifyWebhook(env, request, raw) {
    const header = request.headers.get('stripe-signature') || '';
    const parts = Object.fromEntries(header.split(',').map(p => p.split('=')));
    if (!parts.t || !parts.v1) return false;
    const key = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(env.STRIPE_WEBHOOK_SECRET),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${parts.t}.${raw}`));
    const expected = [...new Uint8Array(mac)].map(b => b.toString(16).padStart(2, '0')).join('');
    return expected === parts.v1;
  },

  parseEvent(body) {
    const paid = body?.type === 'checkout.session.completed';
    return { paid, bookingId: body?.data?.object?.metadata?.bookingId, ref: body?.data?.object?.id };
  },
};
