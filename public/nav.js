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
