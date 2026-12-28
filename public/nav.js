/* Shared nav behaviour for every page.
   - .nav--hero (landing page only) is transparent until scrolled past 40px.
   - The burger opens a real drawer. It used to scrollIntoView('#book'),
     which only worked while the whole site was one page. */
(function () {
  var nav = document.getElementById('nav');
  var burger = document.getElementById('burger');
  var drawer = document.getElementById('drawer');

  if (nav && nav.classList.contains('nav--hero')) {
    var syncNav = function () { nav.classList.toggle('stuck', scrollY > 40); };
    addEventListener('scroll', syncNav, { passive: true });
    syncNav();
  }

  if (burger && drawer) {
    var setOpen = function (open) {
      drawer.classList.toggle('open', open);
      burger.setAttribute('aria-expanded', open ? 'true' : 'false');
    };
    burger.addEventListener('click', function () {
      setOpen(!drawer.classList.contains('open'));
    });
    drawer.addEventListener('click', function (e) {
      if (e.target.closest('a')) setOpen(false);
    });
    addEventListener('keydown', function (e) {
      if (e.key === 'Escape') setOpen(false);
    });
    // A resize past the breakpoint leaves the drawer stranded open.
    addEventListener('resize', function () {
      if (innerWidth > 1100) setOpen(false);
    });
  }
})();

/* =============================================================== analytics
   Cloudflare Web Analytics is NOT here. The zone is on Cloudflare and the
   site is set to "Automatic setup", so the edge injects the beacon into
   every HTML response itself — verified in the served page, and the
   dashboard was counting before any of this was written. Adding the
   snippet here as well would count every visit twice. If it is ever
   switched to manual setup, this is where the beacon goes.

   (Checking that with curl needs browser-ish headers: the edge does not
   inject for a request that does not look like a browser, which makes a
   plain `curl | grep` read as a false negative.)

   Google Analytics is loaded from here so there is one file to change
   rather than ten pages. nav.js is linked by the nine public pages and
   /account, and NOT by /admin, /admin-invite or /ticket — exactly the set
   that should be measured, so the file you include is the consent.

   The measurement ID is public by design: it is visible in any page's
   source. It is not a secret and does not belong in `wrangler secret put`.
   Leave it empty and nothing loads.
   ======================================================================= */
const GA4_ID = 'G-Z5C9FS64XF';   // property theropes.co.za, stream "The Ropes website"

(function analytics(){
  if (!GA4_ID) return;

  // Never measure a page whose URL carries a credential. No page should ever
  // hold one — sign-in redirects through /account/verify and lands clean, and
  // /ticket does not load this file — but an analytics tag records the full
  // URL, so a future mistake must not quietly post a token to a third party.
  const q = new URLSearchParams(location.search);
  if (q.has('token') || q.has('t')) return;
  if (/^\/(admin|ticket)/.test(location.pathname)) return;

  // Respect a browser that asks not to be tracked. Cheap to honour, and the
  // park has no need to override anybody on it.
  if (navigator.doNotTrack === '1' || window.doNotTrack === '1') return;

  const g = document.createElement('script');
  g.async = true;
  g.src = 'https://www.googletagmanager.com/gtag/js?id=' + GA4_ID;
  document.head.appendChild(g);

  window.dataLayer = window.dataLayer || [];
  function gtag(){ dataLayer.push(arguments); }
  window.gtag = gtag;
  gtag('js', new Date());

  // No advertising signals and no ad personalisation: the park measures how
  // people find it and book, it does not build audiences for ads.
  //
  // Be clear about what these do and do not achieve. Neither form of this
  // setting — config option or gtag('set') before config — changed the hit
  // on the wire: /g/collect still goes out with npa=0, checked on the real
  // request both ways. They are kept because they state the intent and cost
  // nothing, but they are NOT what makes the claim on /legal true.
  //
  // What makes it true is the property itself: Google signals is off (Admin
  // → Data collection, verified) and no Google Ads account is linked, so
  // there is no advertising integration to feed. If either of those is ever
  // switched on, /legal#data has to change with it.
  gtag('set', 'allow_google_signals', false);
  gtag('set', 'allow_ad_personalization_signals', false);

  gtag('config', GA4_ID, { anonymize_ip: true });
})();
