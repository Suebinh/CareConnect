// Smooth, slightly weighted page scrolling for every page (Lenis, loaded from a CDN).
// Loaded by index.html directly and by js/theme.js on every page under pages/.
// Skipped for people who ask for reduced motion. Anything that scrolls on its own
// (dropdown lists, text boxes, scrollable panels) keeps its normal scrolling.
(() => {
  if (window.__smoothScroll) return;
  window.__smoothScroll = true;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  const LENIS_SRC = 'https://unpkg.com/lenis@1.1.13/dist/lenis.min.js';

  // True for an element that scrolls vertically by itself, so wheel events over it
  // are left to the browser instead of moving the page.
  function ownsScroll(node) {
    if (!(node instanceof HTMLElement) || node === document.body || node === document.documentElement) return false;
    if (node.matches('textarea, select, .cc-popover, .cc-listbox, [data-lenis-prevent]')) return true;
    if (node.scrollHeight <= node.clientHeight + 1) return false;
    return /(auto|scroll)/.test(getComputedStyle(node).overflowY);
  }

  function start() {
    if (typeof Lenis === 'undefined') return; // CDN blocked: normal scrolling still works
    const lenis = new Lenis({ lerp: 0.085, smoothWheel: true, prevent: ownsScroll });
    window.lenis = lenis;
    const raf = (time) => { lenis.raf(time); requestAnimationFrame(raf); };
    requestAnimationFrame(raf);
  }

  const script = document.createElement('script');
  script.src = LENIS_SRC;
  script.async = true;
  script.onload = () => (document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', start) : start());
  document.head.append(script);
})();
