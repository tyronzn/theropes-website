// Yoco Checkout — https://developer.yoco.com
export default {
  name: 'yoco',

  async createCheckout(env, { booking, successUrl, cancelUrl }) {
    const res = await fetch('https://payments.yoco.com/api/checkouts', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.YOCO_SECRET_KEY}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': booking.id,
      },
      body: JSON.stringify({
        amount: booking.amount_cents,
        currency: 'ZAR',
        successUrl,
        cancelUrl,
        failureUrl: cancelUrl,
        metadata: { bookingId: booking.id },
      }),
    });
    if (!res.ok) throw new Error(`yoco checkout ${res.status}: ${await res.text()}`);
    const j = await res.json();
    return { ref: j.id, redirectUrl: j.redirectUrl };
  },

  // Yoco signs webhooks: id + timestamp + body, HMAC-SHA256, base64.
  async verifyWebhook(env, request, raw) {
    const id = request.headers.get('webhook-id');
    const ts = request.headers.get('webhook-timestamp');
    const sig = request.headers.get('webhook-signature') || '';
    if (!id || !ts) return false;
    const secret = (env.YOCO_WEBHOOK_SECRET || '').split('_').pop();
    const key = await crypto.subtle.importKey(
      'raw', Uint8Array.from(atob(secret), c => c.charCodeAt(0)),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${ts}.${raw}`));
    const expected = btoa(String.fromCharCode(...new Uint8Array(mac)));
    return sig.split(' ').some(part => part.split(',').pop() === expected);
  },

  parseEvent(body) {
    const paid = body?.type === 'payment.succeeded';
    return { paid, bookingId: body?.payload?.metadata?.bookingId, ref: body?.payload?.id };
  },
};
