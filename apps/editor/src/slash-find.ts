import { useEffect, type RefObject } from 'react';

/** Whether a key press belongs to a field the writer is typing in. */
export const typing = (target: EventTarget | null) => target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

/** `/` focuses this page's own search box, as in most lists. It never takes a key from a field being typed in, nor reaches
    under a dialog. It listens on the document, so it runs before the list's window-wide `/` and marks the key as used. */
export function useSlashFind(ref: RefObject<HTMLInputElement | null>) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.isComposing || typing(e.target)) return;
      if (document.querySelector('[aria-modal="true"], dialog[open]')) return;
      const input = ref.current;
      if (!input || !input.getClientRects().length) return;
      e.preventDefault();
      input.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [ref]);
}
