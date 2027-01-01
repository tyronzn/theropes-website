// Resend — transactional mail. Swap for any HTTP mail API.
//
// Returns true only if the message was accepted. Callers decide what a
// failure means: a booking confirmation that does not arrive is a nuisance,
// but a sign-in link that does not arrive is a locked door, so account.js
// surfaces it to the customer rather than swallowing it.
export async function send(env, { to, subject, html }) {
  if (!env.RESEND_API_KEY) return false;           // nothing configured yet
  let res;
  try {
    res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'The Ropes <bookings@theropes.co.za>', to, subject, html }),
    });
  } catch (e) {
    console.error('resend', e);
    return false;
  }
  if (!res.ok) {
    console.error('resend', res.status, await res.text());
    return false;
  }
  return true;
}

/**
 * The wordmark, as a PNG rather than the site's SVG: Gmail, Outlook and most
 * mail clients drop inline or linked SVG entirely, so the SVG would simply
 * not appear. It is drawn on its own ink ground rather than transparent,
 * because blush on a client's forced white background is close to invisible.
 *
 * `origin` is passed in rather than hardcoded so the URL follows
 * PUBLIC_ORIGIN; an image in an email must be absolute, there being no page
 * to be relative to.
 */
import { rangeOf } from './session.js';
const wordmark = origin => `
  <img src="${origin}/the-ropes-logo-email.png" alt="The Ropes" width="220"
       style="display:block;width:220px;max-width:70%;height:auto;border:0;margin:0 0 26px">`;

export const loginLinkHtml = (link, minutes, origin = 'https://theropes.co.za') => `
  <div style="font-family:system-ui,sans-serif;background:#0F0F0F;color:#E8C8C8;padding:32px">
    ${wordmark(origin)}
    <h1 style="margin:0 0 16px;text-transform:uppercase">Sign in to The Ropes</h1>
    <p style="color:#938689;margin:0 0 24px">Tap the button to see your bookings. The link works
      once and lasts ${minutes} minutes.</p>
    <p style="margin:0 0 24px">
      <a href="${link}" style="display:inline-block;background:#E8C8C8;color:#0F0F0F;
         text-decoration:none;font-weight:800;text-transform:uppercase;padding:14px 26px">Sign in</a></p>
    <p style="color:#938689;font-size:13px;margin:0">If you did not ask for this, ignore it —
      nobody can sign in without the link, and it expires on its own.</p>
  </div>`;

/**
 * One ticket link per rider. Each rider is checked in on their own code, so a
 * booking for four carries four links; they are not interchangeable.
 */
/**
 * The indemnity, as a link per rider.
 *
 * This used to describe envelopes that were supposedly on their way, and sent
 * none, because DocuSign had no secrets set — a customer told to watch for
 * mail that never came, then refused at the water by the check-in gate. That
 * failure is item 21, and the shape of this block still answers it: it
 * promises nothing it has not just handed over. The link IS the thing.
 *
 * Riders who have already signed are left out rather than nagged.
 */
const signBlock = (riders, origin) => {
  const grey = 'color:#938689';
  const strong = '<strong style="color:#E8C8C8">Nobody rides without one.</strong>';

  if (!riders.length) return `
    <p style="${grey}">Every rider signs an indemnity before going on the water — you can read
      it at <a href="${origin}/waiver" style="color:#E8C8C8">theropes.co.za/waiver</a>. ${strong}</p>`;

  const left = riders.filter(r => !r.signed);
  if (!left.length) return `
    <p style="${grey}">Every rider's indemnity is signed. ${strong}</p>`;

  return `
    <p style="margin:26px 0 8px;text-transform:uppercase;letter-spacing:.06em;font-weight:700">
      Sign your indemnity</p>
    <p style="${grey};margin:0 0 14px;font-size:14px">One per rider, signed on your own phone
      before you come. It takes a minute. ${strong}</p>
    ${left.map(r => `
      <p style="margin:0 0 10px">
        <a href="${r.signUrl}" style="display:inline-block;background:#E8C8C8;color:#0F0F0F;
           text-decoration:none;font-weight:800;text-transform:uppercase;padding:11px 20px;
           font-size:14px">Sign for ${r.name}</a></p>`).join('')}
    <p style="${grey};font-size:13px;margin:14px 0 0">Under 18? A parent or guardian signs on
      the same link, and has to be at the park for the whole session.</p>`;
};

/**
 * What is still owed, when the booking was taken to be paid at the park.
 *
 * Silent on anything paid online, so the ordinary confirmation does not grow
 * a line about money that already moved. Item 21's lesson applies here too:
 * an email must not tell a customer something that is not true of their
 * booking, in either direction.
 */
const dueBlock = b => (b.payment_method === 'arrival' && !b.paid_at && b.amount_cents)
  ? `<div style="border:1px solid #E8C8C8;border-radius:10px;padding:14px 16px;margin:20px 0">
       <p style="margin:0 0 6px;font-weight:800;text-transform:uppercase;letter-spacing:.04em">
         Bring R${(b.amount_cents / 100).toFixed(2).replace(/\.00$/, '')} with you</p>
       <p style="margin:0;color:#938689;font-size:14px;line-height:1.6">
         Your seat is confirmed. Payment is taken at the desk on the day, card or cash,
         before you ride.</p>
     </div>`
  : '';

export const confirmationHtml = (b, tickets = [], origin = 'https://theropes.co.za') => `
  <div style="font-family:system-ui,sans-serif;background:#0F0F0F;color:#E8C8C8;padding:32px">
    ${wordmark(origin)}
    <h1 style="margin:0 0 4px;text-transform:uppercase">You're on the water</h1>
    <p style="font-size:28px;font-weight:800;margin:8px 0 20px">${b.id}</p>
    <p style="color:#938689">${b.riders} rider(s) on ${b.slot_date} at
      ${rangeOf(b)}.</p>
    ${b.status === 'awaiting_approval'
      ? '<p style="color:#938689">Pending approval in the Home Towers group — we\'ll confirm shortly.</p>'
      : ''}
    ${dueBlock(b)}
    ${signBlock(tickets, origin)}
    ${tickets.length ? `
      <p style="margin:26px 0 8px;text-transform:uppercase;letter-spacing:.06em;font-weight:700">
        Check-in codes</p>
      <p style="color:#938689;margin:0 0 14px;font-size:14px">One per rider. Open yours on your
        phone when you arrive and staff will scan it.</p>
      ${tickets.map(t => `
        <p style="margin:0 0 10px">
          <a href="${t.url}" style="color:#E8C8C8">${t.name}</a>
          <span style="color:#938689;font-size:13px"> — rider ${t.position}</span>
        </p>`).join('')}` : ''}
  </div>`;
