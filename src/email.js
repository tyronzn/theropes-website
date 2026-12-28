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
 * What the email says about the indemnity depends on what actually happened,
 * because this is a promise the customer acts on. Telling someone to watch
 * for an email that was never sent leaves them waiting, and then turned away
 * at the water by the check-in gate — the worst of both.
 *
 * `sent` is the number of envelopes that genuinely went out. It is 0 whenever
 * DocuSign is not configured, which is the live state today.
 */
const waiverLine = (riders, sent, origin) => {
  const total = Number(riders) || 1;
  const out = Number(sent) || 0;
  const grey = 'color:#938689';
  const strong = '<strong style="color:#E8C8C8">Nobody rides without one.</strong>';

  if (out >= total) return `
    <p style="${grey}">Every rider signs their own indemnity — those are on their way in
      separate emails. ${strong}</p>`;

  if (out > 0) return `
    <p style="${grey}">${out} of ${total} indemnity forms are on their way in separate
      emails. We'll be in touch about the ${total - out === 1 ? 'other one' : `other ${total - out}`}
      before your session. ${strong}</p>`;

  // Nothing went out. Promise nothing; say what is true and what happens next.
  return `
    <p style="${grey}">Every rider signs an indemnity before going on the water. We'll sort
      yours out before your session — you can read it first at
      <a href="${origin}/waiver" style="color:#E8C8C8">theropes.co.za/waiver</a>. ${strong}</p>`;
};

export const confirmationHtml = (b, tickets = [], origin = 'https://theropes.co.za') => `
  <div style="font-family:system-ui,sans-serif;background:#0F0F0F;color:#E8C8C8;padding:32px">
    ${wordmark(origin)}
    <h1 style="margin:0 0 4px;text-transform:uppercase">You're on the water</h1>
    <p style="font-size:28px;font-weight:800;margin:8px 0 20px">${b.id}</p>
    <p style="color:#938689">${b.riders} rider(s) on ${b.slot_date} at
      ${String(b.slot_hour).padStart(2, '0')}:00.</p>
    ${b.status === 'awaiting_approval'
      ? '<p style="color:#938689">Pending approval in the Home Towers group — we\'ll confirm shortly.</p>'
      : ''}
    ${waiverLine(b.riders, b.indemnitySent, origin)}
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
