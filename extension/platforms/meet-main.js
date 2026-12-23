// Runs in Google Meet's own page (not the extension's isolated world).
//
// Meet only writes captions to the page while its tab is visible: with another
// tab in front, or the window covered, the caption rows stop changing and the
// words said meanwhile never appear. ClearNote reads captions from the page, so
// those words were lost.
//
// While ClearNote is capturing (it sets data-clearnote-keep-captions="1" on
// <html>), this keeps Meet drawing: the page is told it is visible, and its
// animation frames, which a hidden tab never gets, fall back to a timer.
// Nothing here reads or sends anything.
(() => {
  if (window.__clearnoteKeepDrawing) return;
  window.__clearnoteKeepDrawing = true;

  const proto = Document.prototype;
  const hiddenDesc = Object.getOwnPropertyDescriptor(proto, "hidden");
  const stateDesc = Object.getOwnPropertyDescriptor(proto, "visibilityState");
  if (!hiddenDesc?.get || !stateDesc?.get) return;

  const reallyHidden = () => hiddenDesc.get.call(document);
  const on = () => document.documentElement?.dataset.clearnoteKeepCaptions === "1";

  Object.defineProperty(proto, "hidden", {
    configurable: true,
    enumerable: true,
    get() {
      return on() ? false : hiddenDesc.get.call(this);
    },
  });
  Object.defineProperty(proto, "visibilityState", {
    configurable: true,
    enumerable: true,
    get() {
      return on() ? "visible" : stateDesc.get.call(this);
    },
  });

  // The page must not hear that it was hidden or shown while this is on,
  // except the one notice below that brings its own idea back in step.
  let letThrough = false;
  window.addEventListener(
    "visibilitychange",
    (e) => {
      if (on() && !letThrough) e.stopImmediatePropagation();
    },
    true,
  );

  const raf = window.requestAnimationFrame.bind(window);
  const caf = window.cancelAnimationFrame.bind(window);
  const ours = new Map();
  let nextId = 1e9;
  window.requestAnimationFrame = function (cb) {
    if (!on()) return raf(cb);
    // A real frame when the tab is visible; a timer when it is not (a frame
    // asked for just before the tab was hidden would otherwise never come).
    const id = nextId++;
    let done = false;
    const run = (t) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      caf(frame);
      ours.delete(id);
      cb(typeof t === "number" ? t : performance.now());
    };
    const frame = raf(run);
    const timer = setTimeout(run, reallyHidden() ? 50 : 300);
    ours.set(id, () => {
      done = true;
      clearTimeout(timer);
      caf(frame);
    });
    return id;
  };
  window.cancelAnimationFrame = function (id) {
    const cancel = ours.get(id);
    if (!cancel) return caf(id);
    ours.delete(id);
    cancel();
  };

  // Switched on or off while the tab is hidden: tell the page once, so what it
  // believes matches what it will now be told.
  const tell = () => {
    if (!reallyHidden()) return;
    letThrough = true;
    try {
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    } finally {
      letThrough = false;
    }
  };
  const watch = () =>
    new MutationObserver(tell).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-clearnote-keep-captions"],
    });
  if (document.documentElement) watch();
  else document.addEventListener("DOMContentLoaded", watch, { once: true });
})();
