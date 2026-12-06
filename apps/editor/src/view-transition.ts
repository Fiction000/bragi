import { useLayoutEffect, useRef } from 'react';
import { flushSync } from 'react-dom';

export type Direction = 'forward' | 'back' | 'fade';

type Transition = { ready: Promise<void>; finished: Promise<void>; updateCallbackDone: Promise<void> };
type Starter = (update: () => void) => Transition;

// Transitions still running; `data-vt` stays on the root until the last of them settles.
let running = 0;
const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

// Changes the page inside a native view transition: the masthead stays put and the sheet under it slides a little and
// crossfades. Without support, or when the writer asked for less motion, the change happens at once.
// The update always runs exactly once, even when a newer transition skips this one.
export function runViewTransition(update: () => void, direction: Direction = 'fade') {
  const start = typeof document !== 'undefined' ? (document as unknown as { startViewTransition?: Starter }).startViewTransition : undefined;
  if (!start || reducedMotion()) { update(); return; }
  const root = document.documentElement;
  root.dataset.vt = direction;
  running += 1;
  const settle = () => { running -= 1; if (running === 0) delete root.dataset.vt; };
  let transition: Transition;
  try {
    // React must commit inside the callback, so the new snapshot is the new page and not the old one.
    transition = start.call(document, () => flushSync(update));
  } catch {
    settle();
    update();
    return;
  }
  // A skipped or interrupted transition rejects these; the page has already changed, so there is nothing to report.
  transition.ready.catch(() => {});
  transition.updateCallbackDone.catch(() => {});
  transition.finished.catch(() => {}).finally(settle);
}

// Measures the child marked `data-indicator-on` and hands its box to CSS (--ind-x/y/w/h on the container), so one
// indicator element can glide between tabs or segments. The first placement does not animate; later ones do.
export function useSlidingIndicator<T extends HTMLElement>(active: unknown) {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    let frame = 0;
    const place = () => {
      const on = root.querySelector<HTMLElement>('[data-indicator-on]');
      if (!on || on.offsetWidth === 0) { root.classList.remove('has-indicator'); return; }
      root.style.setProperty('--ind-x', `${on.offsetLeft}px`);
      root.style.setProperty('--ind-y', `${on.offsetTop}px`);
      root.style.setProperty('--ind-w', `${on.offsetWidth}px`);
      root.style.setProperty('--ind-h', `${on.offsetHeight}px`);
      root.classList.add('has-indicator');
      if (!root.classList.contains('indicator-live')) frame = requestAnimationFrame(() => root.classList.add('indicator-live'));
    };
    place();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : undefined;
    observer?.observe(root);
    for (const child of root.children) observer?.observe(child);
    let live = true;
    document.fonts?.ready.then(() => { if (live) place(); }).catch(() => {});
    return () => { live = false; cancelAnimationFrame(frame); observer?.disconnect(); };
  }, [active]);
  return ref;
}
