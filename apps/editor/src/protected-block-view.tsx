import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type CSSProperties } from 'react';
import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from '@tiptap/react';
import { FootnoteRef, ProtectedBlock, normalizeRaw, protectedKind, rawParts } from './protected-block.mjs';
import { canMutateAt } from './mutation-guard.mjs';
import { t, tLabel } from './i18n';

export function ProtectedLock() {
  return <svg className="protected-lock" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" focusable="false"><rect x="2.5" y="6" width="9" height="6" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.2" /><path d="M4.5 6V4.5a2.5 2.5 0 0 1 5 0V6" fill="none" stroke="currentColor" strokeWidth="1.2" /></svg>;
}

export function countProtected(doc: { descendants: (visit: (node: { type: { name: string } }) => void) => void }) {
  let count = 0;
  doc.descendants(node => { if (node.type.name === 'protectedBlock') count += 1; });
  return count;
}

// The raw text opens as tall as its wrapped lines, up to half the window (420px at most); a longer one scrolls inside.
function fitField(el: HTMLTextAreaElement | null) {
  if (!el) return;
  el.style.height = 'auto';
  const cap = Math.min(window.innerHeight * 0.5, 420);
  el.style.height = `${Math.max(88, Math.min(el.scrollHeight + el.offsetHeight - el.clientHeight, cap))}px`;
}

function ProtectedBlockView({ node, updateAttributes, deleteNode, editor, getPos }: ReactNodeViewProps) {
  const raw = String(node.attrs.raw ?? '');
  const kind = useMemo(() => protectedKind(raw), [raw]);
  const parts = useMemo(() => rawParts(raw), [raw]);
  const label = tLabel('protected.kind', kind);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(raw);
  const field = useRef<HTMLTextAreaElement>(null);
  const position = typeof getPos === 'function' ? getPos() : undefined;
  const from = typeof position === 'number' ? position : -1;
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const canEdit = from >= 0 && canMutateAt(editor, from, from + node.nodeSize);
  useEffect(() => {
    // A transaction that replaces the whole document (opening another file, reloading) ends an open edit even when this block's text is unchanged.
    const onTransaction = ({ transaction }: { transaction: { steps: unknown[]; before: { content: { size: number } } } }) => {
      const swapped = transaction.steps.some(step => { const { from: start, to: end } = step as { from?: number; to?: number }; return start === 0 && end === transaction.before.content.size && end > 0; });
      if (swapped) { setEditing(false); setDraft(raw); }
      refresh();
    };
    editor.on('transaction', onTransaction);
    editor.on('update', refresh);
    return () => { editor.off('transaction', onTransaction); editor.off('update', refresh); };
  }, [editor, raw]);
  useEffect(() => { setEditing(false); setDraft(raw); }, [raw]);
  useEffect(() => { if (editing) field.current?.focus(); }, [editing]);
  useLayoutEffect(() => { if (editing) fitField(field.current); }, [editing, draft]);
  // One resize listener for the whole edit, never one per keystroke.
  useEffect(() => {
    if (!editing) return;
    const fit = () => fitField(field.current);
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [editing]);
  const open = () => { setDraft(raw); setEditing(true); };
  const apply = () => {
    if (from < 0 || !canMutateAt(editor, from, from + node.nodeSize)) return;
    const next = normalizeRaw(draft);
    if (!next.trim()) deleteNode();
    else if (next !== raw) updateAttributes({ raw: next });
    setEditing(false);
  };
  return <NodeViewWrapper className={`protected-block${editing ? ' is-editing' : ''}`} data-protected={kind} role="group" aria-label={t('protected.block', { kind: label })} contentEditable={false}>
    <div className="protected-plate">
    <div className="protected-head">
      <ProtectedLock />
      <span className="protected-title">{t('protected.title')}</span>
      <span className="protected-kind">{label}</span>
      {!editing && <button type="button" className="protected-edit" disabled={!canEdit} aria-label={t('protected.editAria', { kind: label })} onClick={open}>{t('protected.edit')}</button>}
    </div>
    {editing
      ? <>
        <textarea ref={field} className="protected-text" aria-label={t('protected.text', { kind: label })} value={draft} rows={Math.min(24, Math.max(3, draft.split('\n').length))} spellCheck={false} onChange={event => setDraft(event.target.value)} onKeyDown={event => { if (event.nativeEvent.isComposing || event.keyCode === 229) return; if (event.key === 'Escape') { event.stopPropagation(); setEditing(false); } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); apply(); } }} />
        <div className="protected-actions">
          <button type="button" className="protected-cancel" onClick={() => setEditing(false)}>{t('protected.cancel')}</button>
          <button type="button" className="protected-apply" disabled={!canEdit} onClick={apply}>{t('protected.apply')}</button>
        </div>
      </>
      : parts
        ? <pre className="protected-body is-long">{parts.map((part, index) => <span key={index} className="protected-part" style={{ '--part-lines': part.lines } as CSSProperties}>{part.text}</span>)}</pre>
        : <pre className="protected-body">{raw}</pre>}
    </div>
  </NodeViewWrapper>;
}

export const ProtectedBlockExtension = ProtectedBlock.extend({
  // Attributes such as the changed-block mark reach the block's outer element.
  addNodeView() { return ReactNodeViewRenderer(ProtectedBlockView, { attrs: ({ HTMLAttributes }) => HTMLAttributes }); },
});

export const FootnoteRefExtension = FootnoteRef.configure({ label: (id: string) => t('footnote.ref', { id }) });
