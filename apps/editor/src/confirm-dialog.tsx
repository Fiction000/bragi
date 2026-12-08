import { useEffect, useId, useRef, type ReactNode } from 'react';
import { t } from './i18n';

// The one confirmation dialog for the ledger pages (Figma D-10b). Opens modal, focuses Cancel first,
// Escape and the backdrop cancel. `danger` paints the confirm button red; that red appears nowhere else.
export default function ConfirmDialog({ title, quote, meta, note, confirm, danger, busy, onCancel, onConfirm }: {
  title: string; quote: ReactNode; meta?: string; note?: string; confirm: string; danger?: boolean; busy?: boolean;
  onCancel: () => void; onConfirm: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  // While the request runs, nothing closes the dialog; the page closes it when the answer comes back.
  const cancel = () => { if (!busy) onCancel(); };
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    cancelRef.current?.focus();
    return () => { if (d?.open) d.close(); };
  }, []);
  // The padding sits on an inner box, so only a click on the backdrop itself reaches the <dialog>.
  return <dialog ref={ref} className="confirm-dialog" aria-labelledby={titleId} aria-busy={busy || undefined} onCancel={e => { e.preventDefault(); cancel(); }} onClick={e => { if (e.target === ref.current) cancel(); }}>
    <div className="confirm-box">
    <h2 id={titleId}>{title}</h2>
    <blockquote>{quote}</blockquote>
    {meta && <p className="confirm-meta">{meta}</p>}
    {note && <p className="confirm-note">{note}</p>}
    <div className="confirm-actions">
      <button type="button" ref={cancelRef} className="btn-secondary" disabled={busy} onClick={cancel}>{t('confirm.cancel')}</button>
      <button type="button" className={danger ? 'btn-danger' : 'btn-ink'} disabled={busy} onClick={onConfirm}>{confirm}</button>
    </div>
    </div>
  </dialog>;
}

export { shortSource } from './display-names';
