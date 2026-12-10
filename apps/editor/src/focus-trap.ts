import { useEffect, useState, type RefObject } from 'react';

// A roving item that is not the group's tab stop (tabindex -1) is skipped, as Tab itself skips it.
const NOT_ROVED = ':not([tabindex="-1"])';
const FOCUSABLE = [`a[href]${NOT_ROVED}`, `button:not([disabled])${NOT_ROVED}`, `input:not([disabled])${NOT_ROVED}`, `select:not([disabled])${NOT_ROVED}`, `textarea:not([disabled])${NOT_ROVED}`, '[tabindex]:not([tabindex="-1"])'].join(', ');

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
      // Focus on a row that is not itself a tab stop (a list's tabindex=-1 item): Tab goes to the next stop after it in the
      // dialog, Shift+Tab to the one before, wrapping at the ends, instead of leaving the dialog.
      if (inside && at && !items.includes(at as HTMLElement)) {
        e.preventDefault();
        const after = items.filter(el => at.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
        const before = items.filter(el => at.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING);
        (e.shiftKey ? before.at(-1) ?? last : after[0] ?? first).focus();
        return;
      }
      if (e.shiftKey && (at === first || !inside)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (at === last || !inside)) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [trap, ref]);
}
