/**
 * DocuSign — JWT grant auth + envelope creation for the indemnity form.
 *
 * One-time setup (see README):
 *   1. Create an app in DocuSign admin, note the Integration Key and User ID.
 *   2. Generate an RSA keypair; keep the private key as DOCUSIGN_PRIVATE_KEY (PKCS#8 PEM).
 *   3. Grant consent once:
 *      https://account-d.docusign.com/oauth/auth?response_type=code
 *        &scope=signature%20impersonation&client_id=<KEY>&redirect_uri=<URI>
 *   4. Upload the waiver as a DocuSign template; note DOCUSIGN_TEMPLATE_ID.
 */

const b64url = buf =>
  btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function pemToPkcs8(pem) {
  const body = pem.replace(/-----(BEGIN|END)[^-]+-----/g, '').replace(/\s+/g, '');
  return Uint8Array.from(atob(body), c => c.charCodeAt(0));
}

async function accessToken(env) {
  const authHost = (env.DOCUSIGN_BASE_URI || '').includes('-d.') || env.DOCUSIGN_DEMO === 'true'
    ? 'account-d.docusign.com' : 'account.docusign.com';
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const payload = b64url(new TextEncoder().encode(JSON.stringify({
    iss: env.DOCUSIGN_INTEGRATION_KEY,
    sub: env.DOCUSIGN_USER_ID,
    aud: authHost,
    iat: now,
    exp: now + 3600,
    scope: 'signature impersonation',
  })));

  const key = await crypto.subtle.importKey(
    'pkcs8', pemToPkcs8(env.DOCUSIGN_PRIVATE_KEY),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = b64url(await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${header}.${payload}`)));

  const res = await fetch(`https://${authHost}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${header}.${payload}.${sig}`,
    }),
  });
  if (!res.ok) throw new Error(`docusign token ${res.status}: ${await res.text()}`);
  return (await res.json()).access_token;
}

/**
 * Sends the indemnity for signature. Under-18 bookings add a second signer
 * (parent/guardian) matching the PARENT/GUARDIAN CONSENT block on the form.
 */
/**
 * One envelope per rider. The booking carries the contact and the slot; the
 * rider carries who is actually signing, their date of birth and whether a
 * parent has to counter-sign. Everything goes to the booking's email address:
 * the park has one address per booking, and a twelve-year-old has no inbox.
 */
export async function sendIndemnity(env, booking, rider) {
  const token = await accessToken(env);
  const slot = `${booking.slot_date} ${String(booking.slot_hour).padStart(2, '0')}:00`;

  const signers = [{
    email: booking.email,
    name: rider.name,
    roleName: 'Participant',
    recipientId: '1',
    clientUserId: undefined,
    tabs: {
      textTabs: [
        { tabLabel: 'booking_ref', value: booking.id, locked: 'true' },
        { tabLabel: 'session_slot', value: slot, locked: 'true' },
        { tabLabel: 'riders', value: String(booking.riders), locked: 'true' },
        { tabLabel: 'phone', value: booking.phone },
        { tabLabel: 'dob', value: rider.dob || '' },
        { tabLabel: 'emergency_contact', value: rider.emergency || booking.emergency || '' },
      ],
    },
  }];

  if (rider.minor) {
    signers.push({
      email: booking.email,
      name: `${rider.name} (parent/guardian)`,
      roleName: 'ParentGuardian',
      recipientId: '2',
    });
  }

  const res = await fetch(
    `${env.DOCUSIGN_BASE_URI}/restapi/v2.1/accounts/${env.DOCUSIGN_ACCOUNT_ID}/envelopes`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        templateId: env.DOCUSIGN_TEMPLATE_ID,
        templateRoles: signers,
        status: 'sent',
        emailSubject: `The Ropes \u2014 indemnity for ${rider.name}, ${slot}`,
        eventNotification: {
          url: `${env.PUBLIC_ORIGIN}/api/webhooks/docusign`,
          loggingEnabled: 'true',
          requireAcknowledgment: 'true',
          includeDocuments: 'false',
          envelopeEvents: [{ envelopeEventStatusCode: 'completed' },
                           { envelopeEventStatusCode: 'declined' }],
        },
      }),
    });
  if (!res.ok) throw new Error(`docusign envelope ${res.status}: ${await res.text()}`);
  return (await res.json()).envelopeId;
}

export function parseConnectEvent(body) {
  const status = body?.data?.envelopeSummary?.status || body?.status;
  return {
    envelopeId: body?.data?.envelopeId || body?.envelopeId,
    signed: status === 'completed',
    declined: status === 'declined',
  };
}
