import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Editor } from '@tiptap/react';
import { suggestionsFor } from './suggestions.mjs';
import { validateLinkUrl } from './link-url.mjs';
import './toolbar.css';

const insertItems = [
  { label: '見出し', run: (editor: Editor) => editor.chain().focus().toggleHeading({ level: 2 }).run() },
  { label: '箇条書き', run: (editor: Editor) => editor.chain().focus().toggleBulletList().run() },
  { label: '番号リスト', run: (editor: Editor) => editor.chain().focus().toggleOrderedList().run() },
  { label: '引用', run: (editor: Editor) => editor.chain().focus().toggleBlockquote().run() },
  { label: 'コード', run: (editor: Editor) => editor.chain().focus().toggleCodeBlock().run() },
  { label: '区切り', run: (editor: Editor) => editor.chain().focus().setHorizontalRule().run() },
];

export default function WriterToolbar({ editor, onInlineRequest }: { editor: Editor; onInlineRequest: () => void }) {
  const [active, setActive] = useState(0);
  const [menu, setMenu] = useState(false);
  const [focused, setFocused] = useState(editor.isFocused);
  const [linkOpen, setLinkOpen] = useState(false);
  const [url, setUrl] = useState('');
  const [badUrl, setBadUrl] = useState(false);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const menuRef = useRef<HTMLDivElement>(null);
  const selection = editor.state.selection;
  const pendingOverlap = suggestionsFor(editor).some(item => item.status === 'pending' && item.from < selection.to && item.to > selection.from);
  const hasLink = editor.isActive('link');
  const hasSelection = !selection.empty;
  const mobile = typeof window !== 'undefined' && window.matchMedia('(max-width: 759px) and (pointer: coarse)').matches;
  const canFormat = editor.isEditable && !pendingOverlap;

  const updatePosition = useCallback(() => {
    if (editor.isDestroyed) return;
    const { from, to, empty } = editor.state.selection;
    const coords = editor.view.coordsAtPos(empty ? from : Math.min(to, from + 1));
    setPosition({ left: Math.max(8, Math.min((coords.left + coords.right) / 2, window.innerWidth - 8)), top: coords.top });
  }, [editor]);

  useEffect(() => {
    const focus = () => setFocused(true);
    const blur = () => setFocused(false);
    const update = () => { updatePosition(); };
    editor.on('focus', focus); editor.on('blur', blur); editor.on('selectionUpdate', update); editor.on('transaction', update);
    updatePosition();
    return () => { editor.off('focus', focus); editor.off('blur', blur); editor.off('selectionUpdate', update); editor.off('transaction', update); };
  }, [editor, updatePosition]);

  useEffect(() => {
    const dom = editor.view.dom;
    const focus = () => setFocused(true);
    dom.addEventListener('focusin', focus);
    const key = (event: KeyboardEvent) => {
      if (event.key === '/' && !event.isComposing) {
        const { $from, empty } = editor.state.selection;
        if (empty && $from.parent.isTextblock && $from.parent.content.size === 0) { event.preventDefault(); setMenu(true); setActive(0); }
      }
    };
    dom.addEventListener('keydown', key);
    const clickLink = (event: MouseEvent) => {
      const anchor = (event.target as HTMLElement | null)?.closest('a[href]');
      if (!anchor) return;
      event.preventDefault();
      const start = editor.view.posAtDOM(anchor, 0);
      const end = editor.view.posAtDOM(anchor, anchor.childNodes.length);
      editor.commands.setTextSelection({ from: start, to: end });
      setUrl(anchor.getAttribute('href') ?? ''); setBadUrl(false); setLinkOpen(true); updatePosition();
    };
    dom.addEventListener('click', clickLink);
    return () => { dom.removeEventListener('focusin', focus); dom.removeEventListener('keydown', key); dom.removeEventListener('click', clickLink); };
  }, [editor]);

  useEffect(() => {
    if (!menu) return;
    const frame = requestAnimationFrame(() => menuRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [menu]);

  const linkValue = useMemo(() => editor.getAttributes('link').href ?? '', [editor, selection.from, selection.to]);
  const openLink = (existing = linkValue) => { setUrl(existing); setBadUrl(false); setLinkOpen(true); updatePosition(); };
  const applyLink = () => {
    if (!validateLinkUrl(url.trim())) { setBadUrl(true); return; }
    editor.chain().focus().setLink({ href: url.trim() }).run(); setLinkOpen(false); setBadUrl(false);
  };
  const openMenu = () => { setActive(0); setMenu(true); window.setTimeout(() => menuRef.current?.focus(), 0); };
  const insert = (index: number) => { insertItems[index].run(editor); setMenu(false); };
  const menuKeys = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') { event.preventDefault(); setMenu(false); }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setActive(index => {
        const next = (index + (event.key === 'ArrowDown' ? 1 : insertItems.length - 1)) % insertItems.length;
        requestAnimationFrame(() => menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')[next]?.focus());
        return next;
      });
    }
    if (event.key === 'Enter') { event.preventDefault(); insert(active); }
  };

  return <>
    {!mobile && hasSelection && editor.isFocused && <div className="writer-selection-tools" style={{ left: position.left, top: position.top + 4 }} role="toolbar" aria-label="書式">
      <select aria-label="ブロックの種類" value={editor.isActive('heading', { level: 3 }) ? 'h3' : editor.isActive('heading', { level: 2 }) ? 'h2' : 'p'} disabled={!canFormat} onChange={event => event.target.value === 'p' ? editor.chain().focus().setParagraph().run() : editor.chain().focus().toggleHeading({ level: Number(event.target.value.slice(1)) as 2 | 3 }).run()}>
        <option value="p">本文</option><option value="h2">見出し2</option><option value="h3">見出し3</option>
      </select>
      <button type="button" aria-label="太字" aria-pressed={editor.isActive('bold')} disabled={!canFormat} onMouseDown={event => event.preventDefault()} onClick={() => editor.chain().focus().toggleBold().run()}>B</button>
      <button type="button" aria-label="斜体" aria-pressed={editor.isActive('italic')} disabled={!canFormat} onMouseDown={event => event.preventDefault()} onClick={() => editor.chain().focus().toggleItalic().run()}><i>I</i></button>
      <button type="button" disabled={!canFormat} onMouseDown={event => event.preventDefault()} onClick={openLink}>{hasLink ? 'リンクを編集' : 'リンク'}</button>
      <button type="button" disabled={!editor.isEditable} onMouseDown={event => event.preventDefault()} onClick={onInlineRequest}>頼む</button>
    </div>}
    {!mobile && editor.isFocused && selection.empty && editor.state.selection.$from.parent.type.name === 'paragraph' && editor.state.selection.$from.parent.content.size === 0 && <button type="button" className="writer-empty-plus" aria-label="挿入メニュー" style={{ left: Math.max(8, position.left - 350), top: position.top + 2 }} onMouseDown={event => event.preventDefault()} onClick={openMenu}>＋</button>}
    {menu && <div ref={menuRef} tabIndex={-1} className={`writer-insert-menu${mobile ? ' mobile' : ''}`} role="menu" aria-label="挿入" onKeyDown={menuKeys}>
      {insertItems.map((item, index) => <button type="button" role="menuitem" key={item.label} autoFocus={index === active} tabIndex={index === active ? 0 : -1} aria-label={item.label} className={index === active ? 'active' : ''} onFocus={() => setActive(index)} onClick={() => insert(index)}>{item.label}</button>)}
    </div>}
    {mobile && focused && <div className="writer-mobile-toolbar" role="toolbar" aria-label="編集" onPointerDown={event => event.preventDefault()}>
      <button type="button" aria-label="挿入" onClick={openMenu}>＋</button>
      <button type="button" aria-label="見出し" disabled={!canFormat} onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}>見出し</button>
      <button type="button" aria-label="太字" disabled={!canFormat} onClick={() => editor.chain().focus().toggleBold().run()}>B</button>
      <button type="button" aria-label="斜体" disabled={!canFormat} onClick={() => editor.chain().focus().toggleItalic().run()}><i>I</i></button>
      <button type="button" aria-label="リスト" disabled={!canFormat} onClick={() => editor.chain().focus().toggleBulletList().run()}>リスト</button>
      <button type="button" aria-label="リンク" disabled={!canFormat} onClick={openLink}>リンク</button>
      <button type="button" aria-label="頼む" onClick={onInlineRequest}>頼む</button>
      <button type="button" aria-label="キーボードを閉じる" onClick={() => { (document.activeElement as HTMLElement | null)?.blur(); }}>↓</button>
    </div>}
    {linkOpen && <div className={`writer-link-popover${mobile ? ' mobile' : ''}`} role="dialog" aria-label="リンク" style={mobile ? undefined : { left: position.left, top: position.top + 8 }}>
      <label>URL<input autoFocus value={url} onChange={event => { setUrl(event.target.value); setBadUrl(false); }} onKeyDown={event => { if (event.key === 'Enter') applyLink(); if (event.key === 'Escape') setLinkOpen(false); }} /></label>
      {badUrl && <p role="alert">http、https、mailto のURLを入力してください。</p>}
      <button type="button" onClick={() => { if (validateLinkUrl(url)) window.open(url, '_blank', 'noopener,noreferrer'); else setBadUrl(true); }}>開く</button>
      <button type="button" disabled={!hasLink} onClick={() => { editor.chain().focus().unsetLink().run(); setLinkOpen(false); }}>外す</button>
      <button type="button" onClick={applyLink}>保存</button>
    </div>}
  </>;
}
