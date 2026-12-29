/**
 * The waiver's wording, read from the page that publishes it.
 *
 * `public/waiver.html` is the one home for the clause text (see CLAUDE.md
 * item 8). Copying it into JavaScript to hash would create the second copy
 * that item exists to prevent, so this reads the served page instead, through
 * the ASSETS binding, and hashes what it finds between the waiver:begin and
 * waiver:end markers.
 *
 * Tags are stripped before hashing, so restyling the page does not invalidate
 * every signature already taken, while changing a single word does. That is
 * the property worth having: a stored hash proves WHICH wording a rider
 * agreed to, which a signed PDF of a since-edited page cannot.
 *
 * Fails closed. If the markers or the version are missing the signing API
 * refuses to take a signature at all, rather than recording one against an
 * unknown document.
 */

const DEC = [
  [/&amp;/g, '&'], [/&lt;/g, '<'], [/&gt;/g, '>'], [/&quot;/g, '"'],
  [/&#39;/g, "'"], [/&rsquo;/g, '\u2019'], [/&lsquo;/g, '\u2018'],
  [/&mdash;/g, '\u2014'], [/&ndash;/g, '\u2013'], [/&middot;/g, '\u00b7'],
  [/&nbsp;/g, ' '],
];

export const sha256Hex = async str => {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
};

/**
 * The declarations a signer agrees to, over and above the clauses themselves.
 *
 * These are stored verbatim on every signature row, so the record holds the
 * exact words that person saw even after this file changes. The print panel
 * at the foot of waiver.html carries the same wording for the paper fallback;
 * if you change one, change both.
 */
export const DECLARATIONS = {
  participant:
    'I have read, understood and agree to the Liability Waiver & Indemnity Form '
    + 'set out above, including the declarations at clause 4 that I am physically '
    + 'fit, that I am not under the influence of alcohol, drugs or impairing '
    + 'medication, and that I will not ride after consuming alcohol during my visit.',
  guardian:
    'I am the parent or legal guardian of the participant named above. I consent '
    + 'to their participation, I agree to this form on their behalf and on my own, '
    + 'and I confirm I will be present at the park for the session.',
};

/**
 * The conspicuous notice. CPA s49 requires a term that limits liability,
 * assumes risk or imposes an indemnity to be brought to the consumer's
 * attention in a way they are likely to notice — not buried in a scroll. This
 * is shown on its own, before the pad is reachable, and the fact that it was
 * shown and ticked is recorded on the signature row.
 */
export const NOTICE =
  'This is a waiver, an assumption of risk and an indemnity. By signing you give '
  + 'up legal rights, including the right to claim against The Ropes for injury '
  + 'caused by negligence, to the fullest extent South African law allows. '
  + 'Cable wakeboarding carries a real risk of serious injury, permanent '
  + 'disability, drowning and death. It does not exclude liability that the law '
  + 'does not permit to be excluded, including gross negligence.';

/**
 * The notice carries a version of its own because it is now shown in two
 * places — above the pay button on /book, and again before signing — and
 * because a rider who booked last month may have been shown different words
 * from one who books today. The hash is over the text, exactly as it is for
 * the waiver clauses (see waiverDoc), so the record says WHICH wording was in
 * front of them, not merely that something was.
 *
 * Bump this whenever NOTICE changes.
 */
export const NOTICE_VERSION = '2026-12-29';

let noticeMemo = null;

/** The risk notice, its version and its hash. Memoised per isolate. */
export async function noticeDoc() {
  if (!noticeMemo) {
    noticeMemo = { version: NOTICE_VERSION, text: NOTICE, hash: await sha256Hex(NOTICE) };
  }
  return noticeMemo;
}

let memo = null;

/** The clause text as signed, its version and its hash. Memoised per isolate. */
export async function waiverDoc(env) {
  if (memo) return memo;

  const res = await env.ASSETS.fetch(new Request('https://assets.invalid/waiver.html'));
  if (!res.ok) throw new Error(`waiver page ${res.status}`);
  const html = await res.text();

  const version = (html.match(/<meta name="waiver-version" content="([^"]+)">/) || [])[1];
  if (!version) throw new Error('waiver page has no waiver-version meta');

  const body = (html.match(/<!--\s*waiver:begin\s*-->([\s\S]*?)<!--\s*waiver:end\s*-->/) || [])[1];
  if (!body) throw new Error('waiver page has no waiver:begin/end markers');

  let text = body.replace(/<[^>]+>/g, ' ');
  for (const [re, to] of DEC) text = text.replace(re, to);
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length < 500) throw new Error('waiver text implausibly short');

  // `html` is what the signer is shown: the same region, still formatted, so
  // they read the clauses as published rather than a wall of stripped text.
  // `text` is what is hashed. The two always come from the same markers.
  memo = { version, text, html: body, hash: await sha256Hex(text) };
  return memo;
}
