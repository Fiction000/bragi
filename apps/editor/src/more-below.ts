import { useCallback, useEffect, useRef, useState } from 'react';

/** A fade at a scroller's foot while more of it lies below. `shape` names what decides the scroller's element and its direct
    children; the observer is set up again only when that changes. */
export function useMoreBelow<T extends HTMLElement = HTMLElement>(shape: readonly unknown[]) {
  const ref = useRef<T | null>(null);
  const [more, setMore] = useState(false);
  const measure = useCallback(() => { const el = ref.current; setMore(Boolean(el && el.scrollHeight - el.scrollTop - el.clientHeight > 4)); }, []);
  useEffect(() => {
    const el = ref.current;
    if (!el) { setMore(false); return; }
    measure();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    observer?.observe(el);
    for (const child of el.children) observer?.observe(child);
    return () => observer?.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [measure, ...shape]);
  return { ref, more, measure };
}
