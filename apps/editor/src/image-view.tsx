import { useState } from 'react';
import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from '@tiptap/react';
import { ImageNode } from './image-node.mjs';
import { canMutateAt } from './mutation-guard.mjs';
import { t } from './i18n';

function ImageView({ node, updateAttributes, editor, getPos, selected, extension }: ReactNodeViewProps) {
  const [editing, setEditing] = useState(false);
  const position = typeof getPos === 'function' ? getPos() : undefined;
  const from = typeof position === 'number' ? position : -1;
  const canEdit = from >= 0 && canMutateAt(editor, from, from + node.nodeSize);
  const src = (extension.options as { resolveSrc: (src: string) => string }).resolveSrc(node.attrs.src);
  const alt = node.attrs.alt ?? '';
  return <NodeViewWrapper as="span" className={`writer-image${selected ? ' is-selected' : ''}`} data-drag-handle="">
    {src ? <img src={src} alt={alt} title={node.attrs.title ?? undefined} loading="lazy" draggable={false} /> : <span className="writer-image-missing">{t('image.missing', { src: node.attrs.src })}</span>}
    <span className="writer-image-alt" contentEditable={false}>
      {editing
        ? <input aria-label={t('image.altLabel')} autoFocus value={alt} disabled={!canEdit} placeholder={t('image.altPlaceholder')} onChange={event => { if (canEdit) updateAttributes({ alt: event.target.value }); }} onKeyDown={event => { if (event.nativeEvent.isComposing || event.keyCode === 229) return; if (event.key === 'Enter' || event.key === 'Escape') { event.preventDefault(); setEditing(false); editor.commands.focus(); } }} onBlur={() => setEditing(false)} />
        : <button type="button" disabled={!canEdit} aria-label={alt ? t('image.altEdit', { alt }) : t('image.altAdd')} onClick={() => setEditing(true)}>{alt || t('image.altAddShort')}</button>}
    </span>
  </NodeViewWrapper>;
}

export const ImageExtension = ImageNode.extend({
  addNodeView() { return ReactNodeViewRenderer(ImageView); },
});
