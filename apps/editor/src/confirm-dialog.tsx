import { useEffect, useRef, type ReactNode } from 'react';

// The one confirmation dialog for the ledger pages (Figma D-10b). Opens modal, focuses やめる first,
// Escape and the backdrop cancel. `danger` paints the confirm button red; that red appears nowhere else.
export default function ConfirmDialog({ title, quote, meta, note, confirm, danger, busy, onCancel, onConfirm }: {
  title: string; quote: ReactNode; meta?: string; note?: string; confirm: string; danger?: boolean; busy?: boolean;
  onCancel: () => void; onConfirm: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    cancelRef.current?.focus();
    return () => { if (d?.open) d.close(); };
  }, []);
  return <dialog ref={ref} className="confirm-dialog" aria-labelledby="confirm-title" onCancel={e => { e.preventDefault(); onCancel(); }} onClick={e => { if (e.target === ref.current) onCancel(); }}>
    <h2 id="confirm-title">{title}</h2>
    <blockquote>{quote}</blockquote>
    {meta && <p className="confirm-meta">{meta}</p>}
    {note && <p className="confirm-note">{note}</p>}
    <div className="confirm-actions">
      <button type="button" ref={cancelRef} className="btn-secondary" onClick={onCancel}>やめる</button>
      <button type="button" className={danger ? 'btn-danger' : 'btn-ink'} disabled={busy} onClick={onConfirm}>{confirm}</button>
    </div>
  </dialog>;
}

// 出どころ: the file name without folders or extension, and the anchor (Q09) if there is one. The full text stays in the tooltip.
export function shortSource(source: string) {
  const plain = source.replace(/[（(].*$/s, '').trim();
  const [file, anchor] = plain.split('#');
  const name = (file.split(/[\\/]/).pop() ?? file).replace(/\.[a-z0-9]+$/i, '').trim() || source;
  const q = anchor?.match(/Q\d+/)?.[0] ?? null;
  return { name, anchor: q };
}
