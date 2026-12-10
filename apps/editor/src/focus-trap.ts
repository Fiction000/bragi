import { useEffect, useState, type RefObject } from 'react';

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

// A dialog drawn in the page (not a native <dialog>): while `trap` is on, Tab and Shift+Tab cycle inside `ref`;
// when it goes away, focus returns to what had it before it opened, unless the dialog already sent focus somewhere.
export function useFocusTrap(ref: RefObject<HTMLElement | null>, trap = true) {
  // Read while the dialog first renders: by the time its effects run, an autofocused field inside it already has focus.
  const [returnTo] = useState(() => (document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null));
  useEffect(() => () => {
    const now = document.activeElement;
    if (returnTo?.isConnected && (!now || now === document.body)) returnTo.focus({ preventScroll: true });
  }, [returnTo]);
  useEffect(() => {
    if (!trap) return;
    const onKey = (e: KeyboardEvent) => {
      const box = ref.current;
      if (e.key !== 'Tab' || e.defaultPrevented || !box) return;
      const items = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(el => el.getClientRects().length > 0);
      if (!items.length) { e.preventDefault(); return; }
      const first = items[0], last = items[items.length - 1], at = document.activeElement;
      const inside = Boolean(at && box.contains(at));
      if (e.shiftKey && (at === first || !inside)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (at === last || !inside)) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [trap, ref]);
}
