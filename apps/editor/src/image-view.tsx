import { useState } from 'react';
import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from '@tiptap/react';
import { ImageNode } from './image-node.mjs';
import { canMutateAt } from './mutation-guard.mjs';

function ImageView({ node, updateAttributes, editor, getPos, selected, extension }: ReactNodeViewProps) {
  const [editing, setEditing] = useState(false);
  const position = typeof getPos === 'function' ? getPos() : undefined;
  const from = typeof position === 'number' ? position : -1;
  const canEdit = from >= 0 && canMutateAt(editor, from, from + node.nodeSize);
  const src = (extension.options as { resolveSrc: (src: string) => string }).resolveSrc(node.attrs.src);
  const alt = node.attrs.alt ?? '';
  return <NodeViewWrapper as="span" className={`writer-image${selected ? ' is-selected' : ''}`} data-drag-handle="">
    {src ? <img src={src} alt={alt} title={node.attrs.title ?? undefined} loading="lazy" draggable={false} /> : <span className="writer-image-missing">画像を表示できません: {node.attrs.src}</span>}
    <span className="writer-image-alt" contentEditable={false}>
      {editing
        ? <input aria-label="画像の説明（代替テキスト）" autoFocus value={alt} disabled={!canEdit} placeholder="何が写っているか" onChange={event => { if (canEdit) updateAttributes({ alt: event.target.value }); }} onKeyDown={event => { if (event.nativeEvent.isComposing || event.keyCode === 229) return; if (event.key === 'Enter' || event.key === 'Escape') { event.preventDefault(); setEditing(false); editor.commands.focus(); } }} onBlur={() => setEditing(false)} />
        : <button type="button" disabled={!canEdit} aria-label={alt ? `画像の説明を編集: ${alt}` : '画像の説明を追加'} onClick={() => setEditing(true)}>{alt || '説明を追加'}</button>}
    </span>
  </NodeViewWrapper>;
}

export const ImageExtension = ImageNode.extend({
  addNodeView() { return ReactNodeViewRenderer(ImageView); },
});
