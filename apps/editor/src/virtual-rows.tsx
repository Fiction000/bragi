// A long list puts only the rows near the screen into the page: a 10,000-file folder costs what a short one does.
// The rows above and below stand as two empty spacers of their measured (or, until seen, average) height, so the
// scroll bar, the page height and every row's place stay as if all of them were there.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react';
import { windowOf, type RowWindow } from './drafts-view';

/** How far past the screen's edges rows are kept ready, so a scroll or a Tab finds the next one already there. */
const OVERSCAN_PX = 200;

export function VirtualRows<T>({ items, keyOf, row, className }: { items: readonly T[]; keyOf: (item: T) => string; row: (item: T) => ReactElement; className?: string }) {
  const list = useRef<HTMLUListElement>(null);
  const heights = useRef(new Map<string, number>());
  const [win, setWin] = useState<RowWindow>(() => windowOf(items.map(() => null), 0, typeof innerHeight === 'number' ? innerHeight + OVERSCAN_PX : 900));
  const place = useCallback(() => {
    const ul = list.current;
    if (!ul) return;
    const top = ul.getBoundingClientRect().top;
    const next = windowOf(items.map(item => heights.current.get(keyOf(item)) ?? null), -top - OVERSCAN_PX, -top + innerHeight + OVERSCAN_PX);
    setWin(w => (w.start === next.start && w.end === next.end && w.top === next.top && w.bottom === next.bottom ? w : next));
  }, [items, keyOf]);
  // Each row drawn is measured; a height that differs from what was assumed moves the window again.
  useLayoutEffect(() => {
    const ul = list.current;
    if (!ul) return;
    let changed = false;
    for (const el of ul.children) {
      const key = (el as HTMLElement).dataset.slug;
      if (key === undefined) continue;
      const h = el.getBoundingClientRect().height;
      if (h > 0 && heights.current.get(key) !== h) { heights.current.set(key, h); changed = true; }
    }
    if (changed) place();
  });
  useLayoutEffect(place, [place]);
  useEffect(() => {
    let frame = 0;
    const later = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; place(); }); };
    // Captured, so a scroll of whichever box holds the list (the page, or the shell's main column) is heard.
    document.addEventListener('scroll', later, { capture: true, passive: true });
    window.addEventListener('resize', later);
    return () => { cancelAnimationFrame(frame); document.removeEventListener('scroll', later, { capture: true }); window.removeEventListener('resize', later); };
  }, [place]);
  const end = Math.min(win.end, items.length), start = Math.min(win.start, end);
  return <ul ref={list} className={className}>
    {win.top > 0 && <li className="q-pad" aria-hidden="true" style={{ height: win.top }} />}
    {items.slice(start, end).map(row)}
    {win.bottom > 0 && <li className="q-pad" aria-hidden="true" style={{ height: win.bottom }} />}
  </ul>;
}
