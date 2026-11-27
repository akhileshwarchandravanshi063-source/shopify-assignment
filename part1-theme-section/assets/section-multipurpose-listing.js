/**
 * <multipurpose-listing> – slider behaviour for sections/multipurpose-listing.liquid
 *
 * Multi-instance safety:
 *  - Each section instance is its own custom element; every query is scoped to
 *    `this`, never `document`, so instances cannot control each other.
 *  - The class is defined once (guarded), even if the script tag is output by
 *    several instances of the section.
 *  - Listeners are attached in connectedCallback and removed in
 *    disconnectedCallback, so Theme Editor re-renders (which replace the
 *    section's DOM) never stack duplicate handlers.
 *
 * No dependencies. Uses native scrolling (touch swipe, trackpad, scroll-snap)
 * and only adds prev/next buttons, disabled states and keyboard support.
 */
(() => {
  if (customElements.get('multipurpose-listing')) return;

  const EDGE_TOLERANCE = 2; // px; absorbs sub-pixel rounding at the ends

  class MultipurposeListing extends HTMLElement {
    constructor() {
      super();
      this.onPrev = () => this.scrollByPage(-1);
      this.onNext = () => this.scrollByPage(1);
      this.onScroll = () => this.scheduleUpdate();
      this.onKeydown = (event) => this.handleKeydown(event);
      this.frame = null;
    }

    connectedCallback() {
      if (!this.classList.contains('ml--slider')) return;

      this.track = this.querySelector('[data-ml-track]');
      if (!this.track) return;

      this.nav = this.querySelector('[data-ml-nav]');
      this.prevButton = this.querySelector('[data-ml-prev]');
      this.nextButton = this.querySelector('[data-ml-next]');
      this.status = this.querySelector('[data-ml-status]');

      this.prevButton?.addEventListener('click', this.onPrev);
      this.nextButton?.addEventListener('click', this.onNext);
      this.track.addEventListener('scroll', this.onScroll, { passive: true });
      this.track.addEventListener('keydown', this.onKeydown);

      // Recalculate when the track or its cards change size (breakpoints,
      // late-loading images, font swaps, Theme Editor setting changes).
      this.resizeObserver = new ResizeObserver(() => this.scheduleUpdate());
      this.resizeObserver.observe(this.track);

      this.update();
    }

    disconnectedCallback() {
      this.prevButton?.removeEventListener('click', this.onPrev);
      this.nextButton?.removeEventListener('click', this.onNext);
      this.track?.removeEventListener('scroll', this.onScroll);
      this.track?.removeEventListener('keydown', this.onKeydown);
      this.resizeObserver?.disconnect();
      if (this.frame) cancelAnimationFrame(this.frame);
    }

    get items() {
      return Array.from(this.track.children);
    }

    /** Width of one card plus the gap between cards. */
    get step() {
      const [first, second] = this.items;
      if (!first) return this.track.clientWidth;
      if (!second) return first.getBoundingClientRect().width;
      return second.offsetLeft - first.offsetLeft;
    }

    get gap() {
      return parseFloat(getComputedStyle(this.track).columnGap) || 0;
    }

    /** Number of cards that fit fully in the viewport (n cards = n*card + (n-1)*gap). */
    get visibleCount() {
      const step = this.step || this.track.clientWidth;
      return Math.max(1, Math.floor((this.track.clientWidth + this.gap + 1) / step));
    }

    get reducedMotion() {
      return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    }

    scrollByPage(direction) {
      // Move by the number of fully visible cards so nothing is skipped.
      const step = this.step || this.track.clientWidth;
      this.track.scrollBy({
        left: direction * this.visibleCount * step,
        behavior: this.reducedMotion ? 'auto' : 'smooth',
      });
    }

    handleKeydown(event) {
      // Only handle keys when the track itself is focused, so arrow keys
      // inside links keep their default behaviour.
      if (event.target !== this.track) return;
      const keys = { ArrowLeft: -1, ArrowRight: 1, PageUp: -1, PageDown: 1 };
      if (event.key in keys) {
        event.preventDefault();
        this.scrollByPage(keys[event.key]);
      } else if (event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        this.track.scrollTo({
          left: event.key === 'Home' ? 0 : this.track.scrollWidth,
          behavior: this.reducedMotion ? 'auto' : 'smooth',
        });
      }
    }

    scheduleUpdate() {
      if (this.frame) return;
      this.frame = requestAnimationFrame(() => {
        this.frame = null;
        this.update();
      });
    }

    update() {
      const { scrollLeft, scrollWidth, clientWidth } = this.track;
      const maxScroll = scrollWidth - clientWidth;
      const overflowing = maxScroll > EDGE_TOLERANCE;
      // scrollLeft is negative in RTL documents in modern browsers.
      const position = Math.abs(scrollLeft);
      const atStart = position <= EDGE_TOLERANCE;
      const atEnd = position >= maxScroll - EDGE_TOLERANCE;

      if (this.nav) this.nav.hidden = !overflowing;
      if (this.prevButton) this.prevButton.disabled = !overflowing || atStart;
      if (this.nextButton) this.nextButton.disabled = !overflowing || atEnd;

      // The track is only a keyboard stop when there is something to scroll.
      if (overflowing) this.track.setAttribute('tabindex', '0');
      else this.track.removeAttribute('tabindex');

      if (this.status && overflowing) {
        const step = this.step || clientWidth;
        const visible = this.visibleCount;
        const first = atEnd
          ? Math.max(1, this.items.length - visible + 1)
          : Math.round(position / step) + 1;
        const last = Math.min(this.items.length, first + visible - 1);
        const text = `Showing items ${first} to ${last} of ${this.items.length}`;
        if (this.status.textContent !== text) this.status.textContent = text;
      }
    }
  }

  customElements.define('multipurpose-listing', MultipurposeListing);
})();
