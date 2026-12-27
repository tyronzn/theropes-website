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

export const loginLinkHtml = (link, minutes) => `
  <div style="font-family:system-ui,sans-serif;background:#0F0F0F;color:#E8C8C8;padding:32px">
    <h1 style="margin:0 0 16px;text-transform:uppercase">Sign in to The Ropes</h1>
    <p style="color:#938689;margin:0 0 24px">Tap the button to see your bookings. The link works
      once and lasts ${minutes} minutes.</p>
    <p style="margin:0 0 24px">
      <a href="${link}" style="display:inline-block;background:#E8C8C8;color:#0F0F0F;
         text-decoration:none;font-weight:800;text-transform:uppercase;padding:14px 26px">Sign in</a></p>
    <p style="color:#938689;font-size:13px;margin:0">If you did not ask for this, ignore it —
      nobody can sign in without the link, and it expires on its own.</p>
  </div>`;

export const confirmationHtml = b => `
  <div style="font-family:system-ui,sans-serif;background:#0F0F0F;color:#E8C8C8;padding:32px">
    <h1 style="margin:0 0 4px;text-transform:uppercase">You're on the water</h1>
    <p style="font-size:28px;font-weight:800;margin:8px 0 20px">${b.id}</p>
    <p style="color:#938689">${b.riders} rider(s) on ${b.slot_date} at
      ${String(b.slot_hour).padStart(2, '0')}:00.</p>
    ${b.status === 'awaiting_approval'
      ? '<p style="color:#938689">Pending approval in the Home Towers group — we\'ll confirm shortly.</p>'
      : ''}
    <p style="color:#938689">Your indemnity form is on its way in a separate email.
      Please sign it before you arrive.</p>
  </div>`;
