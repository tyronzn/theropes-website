// Resend — booking confirmation. Swap for any HTTP mail API.
export async function send(env, { to, subject, html }) {
  if (!env.RESEND_API_KEY) return;                 // no-op until the key is set
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'The Ropes <bookings@theropes.co.za>', to, subject, html }),
  });
  if (!res.ok) console.error('resend', res.status, await res.text());
}

export const confirmationHtml = b => `
  <div style="font-family:system-ui,sans-serif;background:#0F0F0F;color:#E8C8C8;padding:32px">
    <h1 style="margin:0 0 4px;text-transform:uppercase">You're on the water</h1>
    <p style="font-size:28px;font-weight:800;margin:8px 0 20px">${b.id}</p>
    <p style="color:#938689">${b.riders} rider(s) on ${b.slot_date} at
      ${String(b.slot_hour).padStart(2, '0')}:00.</p>
    ${b.status === 'awaiting_approval'
      ? '<p style="color:#938689">Pending approval in the Home Towers group — we\\'ll confirm shortly.</p>'
      : ''}
    <p style="color:#938689">Your indemnity form is on its way in a separate email.
      Please sign it before you arrive.</p>
  </div>`;
