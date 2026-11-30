import { useCallback, useEffect, useRef, useState } from 'react';
import type { Editor } from '@tiptap/react';
import { validateLinkUrl } from './link-url.mjs';
import { canMutateAt } from './mutation-guard.mjs';
import './toolbar.css';

const insertItems = [
  { label: '見出し', run: (editor: Editor) => editor.chain().focus().toggleHeading({ level: 2 }).run() },
  { label: '箇条書き', run: (editor: Editor) => editor.chain().focus().toggleBulletList().run() },
  { label: '番号リスト', run: (editor: Editor) => editor.chain().focus().toggleOrderedList().run() },
  { label: '引用', run: (editor: Editor) => editor.chain().focus().toggleBlockquote().run() },
  { label: 'コード', run: (editor: Editor) => editor.chain().focus().toggleCodeBlock().run() },
  { label: '区切り', run: (editor: Editor) => editor.chain().focus().setHorizontalRule().run() },
  { label: '画像', run: (_editor: Editor) => false },
];

export default function WriterToolbar({ editor, onInlineRequest, onImageFiles, targetKey }: { editor: Editor; onInlineRequest: () => void; onImageFiles: (files: File[], pos: number) => void; targetKey: string }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const imagePos = useRef<number | null>(null);
  const [active, setActive] = useState(0);
  const [menu, setMenu] = useState(false);
  const [focused, setFocused] = useState(editor.isFocused);
  const [linkOpen, setLinkOpen] = useState(false);
  const [url, setUrl] = useState('');
  const [badUrl, setBadUrl] = useState(false);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const menuRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const rangeRef = useRef<{ from: number; to: number } | null>(null);
  const selection = editor.state.selection;
  const rangeCanMutate = (range: { from: number; to: number } | null) => !!range && canMutateAt(editor, range.from, range.to);
  const canFormat = canMutateAt(editor, selection.from, selection.to);
  const canEditLink = canFormat && (!selection.empty || editor.isActive('link'));
  const hasLink = editor.isActive('link');
  const hasSelection = !selection.empty;
  const [mobile, setMobile] = useState(() => typeof window !== 'undefined' && window.matchMedia('(max-width: 759px) and (pointer: coarse)').matches);

  const updatePosition = useCallback(() => {
    if (editor.isDestroyed) return;
    const { from, to, empty } = editor.state.selection;
    const coords = editor.view.coordsAtPos(empty ? from : Math.min(to, from + 1));
    setPosition({ left: Math.max(8, Math.min((coords.left + coords.right) / 2, window.innerWidth - 8)), top: coords.top });
  }, [editor]);

  useEffect(() => {
    const update = () => updatePosition();
    editor.on('selectionUpdate', update); editor.on('transaction', update);
    window.addEventListener('scroll', update, true);
    window.addEventListener('resize', update);
    window.visualViewport?.addEventListener('scroll', update);
    window.visualViewport?.addEventListener('resize', update);
    updatePosition();
    return () => {
      editor.off('selectionUpdate', update); editor.off('transaction', update);
      window.removeEventListener('scroll', update, true); window.removeEventListener('resize', update);
      window.visualViewport?.removeEventListener('scroll', update); window.visualViewport?.removeEventListener('resize', update);
    };
  }, [editor, updatePosition]);

  useEffect(() => {
    const query = window.matchMedia('(max-width: 759px) and (pointer: coarse)');
    const update = (event: MediaQueryListEvent) => setMobile(event.matches);
    setMobile(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    const dom = editor.view.dom;
    const focus = () => setFocused(true);
    const blur = () => requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active && (dom.contains(active) || insideOverlay(active))) { setFocused(true); return; }
      setFocused(false);
      setMenu(false);
      setLinkOpen(false);
      rangeRef.current = null;
    });
    const update = ({ transaction }: { transaction: import('@tiptap/pm/state').Transaction }) => {
      if (rangeRef.current && transaction.docChanged) {
        const from = transaction.mapping.mapResult(rangeRef.current.from, 1);
        const to = transaction.mapping.mapResult(rangeRef.current.to, -1);
        if (from.deletedAcross || to.deletedAcross || to.pos <= from.pos) {
          rangeRef.current = null;
          setMenu(false);
          setLinkOpen(false);
        } else rangeRef.current = { from: from.pos, to: to.pos };
      }
      if (!editor.isEditable) { rangeRef.current = null; setMenu(false); setLinkOpen(false); }
      const current = rangeRef.current;
      const selection = editor.state.selection;
      if (current && (selection.from < current.from || selection.to > current.to)) { rangeRef.current = null; setMenu(false); setLinkOpen(false); }
      updatePosition();
    };
    const insideOverlay = (node: Node) => !!(menuRef.current?.contains(node) || popoverRef.current?.contains(node) || (node instanceof Element && node.closest('.writer-selection-tools, .writer-empty-plus, .writer-mobile-toolbar, .writer-insert-menu, .writer-link-popover')));
    const onFocusIn = (event: FocusEvent) => {
      const node = event.target as Node | null;
      if (node && (dom.contains(node) || insideOverlay(node))) return;
      setMenu(false);
      setLinkOpen(false);
      rangeRef.current = null;
      setFocused(false);
    };
    const onPointerDown = (event: PointerEvent) => {
      const node = event.target as Node | null;
      if (node && dom.contains(node)) { setFocused(true); return; }
      if (node && insideOverlay(node)) return;
      setMenu(false);
      setLinkOpen(false);
      rangeRef.current = null;
      setFocused(false);
    };
    dom.addEventListener('focusin', focus);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('pointerdown', onPointerDown);
    editor.on('focus', focus); editor.on('blur', blur); editor.on('selectionUpdate', update); editor.on('transaction', update); editor.on('update', update);
    updatePosition();
    const key = (event: KeyboardEvent) => {
      if (event.key === '/' && !event.isComposing) {
        const { $from, empty } = editor.state.selection;
        if (empty && $from.parent.type.name === 'paragraph' && $from.parent.content.size === 0 && canMutateAt(editor, $from.pos, $from.pos)) {
          event.preventDefault(); rangeRef.current = { from: $from.pos, to: $from.pos }; setMenu(true); setActive(0);
        }
      }
    };
    const clickLink = (event: MouseEvent) => {
      const anchor = (event.target as HTMLElement | null)?.closest('a[href]');
      if (!anchor) return;
      event.preventDefault();
      const start = editor.view.posAtDOM(anchor, 0);
      const end = editor.view.posAtDOM(anchor, anchor.childNodes.length);
      if (!canMutateAt(editor, start, end)) return;
      rangeRef.current = { from: start, to: end };
      setMenu(false);
      editor.commands.setTextSelection({ from: start, to: end });
      setUrl(anchor.getAttribute('href') ?? ''); setBadUrl(false); setLinkOpen(true); updatePosition();
    };
    dom.addEventListener('keydown', key);
    dom.addEventListener('click', clickLink);
    return () => {
      dom.removeEventListener('focusin', focus); document.removeEventListener('focusin', onFocusIn); document.removeEventListener('pointerdown', onPointerDown);
      dom.removeEventListener('keydown', key); dom.removeEventListener('click', clickLink);
      editor.off('focus', focus); editor.off('blur', blur); editor.off('selectionUpdate', update); editor.off('transaction', update); editor.off('update', update);
    };
  }, [editor, targetKey, updatePosition]);

  useEffect(() => { rangeRef.current = null; setMenu(false); setLinkOpen(false); }, [targetKey]);

  useEffect(() => {
    if (!menu) return;
    const frame = requestAnimationFrame(() => menuRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [menu]);

  const openLink = () => {
    let range = { from: editor.state.selection.from, to: editor.state.selection.to };
    if (!canMutateAt(editor, range.from, range.to)) return;
    if (range.from === range.to) {
      if (!editor.isActive('link')) return;
      editor.chain().focus().extendMarkRange('link').run();
      range = { from: editor.state.selection.from, to: editor.state.selection.to };
    }
    if (!canMutateAt(editor, range.from, range.to)) return;
    rangeRef.current = range; setMenu(false); setUrl(editor.getAttributes('link').href ?? ''); setBadUrl(false); setLinkOpen(true); updatePosition();
  };
  const applyLink = () => {
    const range = rangeRef.current;
    if (!range || !canMutateAt(editor, range.from, range.to)) return;
    const value = url.trim();
    if (!validateLinkUrl(value)) { setBadUrl(true); return; }
    editor.commands.setTextSelection(range);
    if (!canMutateAt(editor, range.from, range.to)) return;
    editor.chain().focus().setLink({ href: value }).run(); setLinkOpen(false); setBadUrl(false);
  };
  const openMenu = () => {
    const range = { from: editor.state.selection.from, to: editor.state.selection.to };
    if (!canMutateAt(editor, range.from, range.to)) return;
    rangeRef.current = range; setLinkOpen(false); setActive(0); setMenu(true);
  };
  const insert = (index: number) => {
    const range = rangeRef.current;
    if (!range || !canMutateAt(editor, range.from, range.to)) return;
    editor.commands.setTextSelection(range);
    if (!canMutateAt(editor, range.from, range.to)) return;
    if (insertItems[index].label === '画像') {
      // The picker opens from this click; the image goes where the menu was opened once a file is chosen.
      imagePos.current = range.to; setMenu(false); rangeRef.current = null;
      fileRef.current?.click();
      return;
    }
    insertItems[index].run(editor); setMenu(false); rangeRef.current = null;
  };
  const requestInline = () => {
    const range = { from: editor.state.selection.from, to: editor.state.selection.to };
    if (canMutateAt(editor, range.from, range.to)) onInlineRequest();
  };
  const mutateSelection = (action: () => void) => {
    const range = { from: editor.state.selection.from, to: editor.state.selection.to };
    if (canMutateAt(editor, range.from, range.to)) action();
  };
  const menuKeys = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') { event.preventDefault(); setMenu(false); setLinkOpen(false); rangeRef.current = null; if (editor.isEditable) editor.commands.focus(); }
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
    <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden data-testid="image-file-input" onChange={event => { const files = [...(event.target.files ?? [])]; const pos = imagePos.current; event.target.value = ''; imagePos.current = null; if (files.length && pos !== null) onImageFiles(files, pos); }} />
    {!mobile && hasSelection && focused && <div className="writer-selection-tools" style={{ left: position.left, top: position.top + 4 }} role="toolbar" aria-label="書式">
      <select aria-label="ブロックの種類" value={editor.isActive('heading', { level: 3 }) ? 'h3' : editor.isActive('heading', { level: 2 }) ? 'h2' : 'p'} disabled={!canFormat} onChange={event => mutateSelection(() => event.target.value === 'p' ? editor.chain().focus().setParagraph().run() : editor.chain().focus().toggleHeading({ level: Number(event.target.value.slice(1)) as 2 | 3 }).run())}>
        <option value="p">本文</option><option value="h2">見出し2</option><option value="h3">見出し3</option>
      </select>
      <button type="button" aria-label="太字" aria-pressed={editor.isActive('bold')} disabled={!canFormat} onMouseDown={event => event.preventDefault()} onClick={() => mutateSelection(() => editor.chain().focus().toggleBold().run())}>B</button>
      <button type="button" aria-label="斜体" aria-pressed={editor.isActive('italic')} disabled={!canFormat} onMouseDown={event => event.preventDefault()} onClick={() => mutateSelection(() => editor.chain().focus().toggleItalic().run())}><i>I</i></button>
      <button type="button" disabled={!canEditLink} onMouseDown={event => event.preventDefault()} onClick={openLink}>{hasLink ? 'リンクを編集' : 'リンク'}</button>
      <button type="button" disabled={!canFormat} onMouseDown={event => event.preventDefault()} onClick={requestInline}>頼む</button>
    </div>}
    {!mobile && focused && selection.empty && editor.state.selection.$from.parent.type.name === 'paragraph' && editor.state.selection.$from.parent.content.size === 0 && <button type="button" className="writer-empty-plus" aria-label="挿入メニュー" style={{ left: Math.max(8, position.left - 350), top: position.top + 2 }} disabled={!canFormat} onMouseDown={event => event.preventDefault()} onClick={openMenu}>＋</button>}
    {menu && <div ref={menuRef} tabIndex={-1} className={`writer-insert-menu${mobile ? ' mobile' : ''}`} role="menu" aria-label="挿入" onKeyDown={menuKeys}>
      {insertItems.map((item, index) => <button type="button" role="menuitem" key={item.label} autoFocus={index === active} tabIndex={index === active ? 0 : -1} disabled={!rangeCanMutate(rangeRef.current)} aria-label={item.label} className={index === active ? 'active' : ''} onFocus={() => setActive(index)} onClick={() => insert(index)}>{item.label}</button>)}
    </div>}
    {mobile && focused && <div className="writer-mobile-toolbar" role="toolbar" aria-label="編集" onPointerDown={event => event.preventDefault()}>
      <button type="button" aria-label="挿入" disabled={!canFormat} onClick={openMenu}>＋</button>
      <button type="button" aria-label="見出し" disabled={!canFormat} onClick={() => mutateSelection(() => editor.chain().focus().toggleHeading({ level: 2 }).run())}>見出し</button>
      <button type="button" aria-label="太字" disabled={!canFormat} onClick={() => mutateSelection(() => editor.chain().focus().toggleBold().run())}>B</button>
      <button type="button" aria-label="斜体" disabled={!canFormat} onClick={() => mutateSelection(() => editor.chain().focus().toggleItalic().run())}><i>I</i></button>
      <button type="button" aria-label="リスト" disabled={!canFormat} onClick={() => mutateSelection(() => editor.chain().focus().toggleBulletList().run())}>リスト</button>
      <button type="button" aria-label="リンク" disabled={!canEditLink} onClick={openLink}>リンク</button>
      <button type="button" aria-label="頼む" disabled={!canFormat} onClick={requestInline}>頼む</button>
      <button type="button" aria-label="キーボードを閉じる" onClick={() => { (document.activeElement as HTMLElement | null)?.blur(); setMenu(false); setLinkOpen(false); rangeRef.current = null; setFocused(false); }}>↓</button>
    </div>}
    {linkOpen && <div ref={popoverRef} className={`writer-link-popover${mobile ? ' mobile' : ''}`} role="dialog" aria-label="リンク" style={mobile ? undefined : { left: position.left, top: position.top + 8 }}>
      <label>URL<input autoFocus value={url} onChange={event => { setUrl(event.target.value); setBadUrl(false); }} onKeyDown={event => { if (event.key === 'Enter') applyLink(); if (event.key === 'Escape') { event.preventDefault(); setLinkOpen(false); rangeRef.current = null; if (editor.isEditable) editor.commands.focus(); } }} /></label>
      {badUrl && <p role="alert">http、https、mailto のURLを入力してください。</p>}
      <button type="button" onClick={() => { if (validateLinkUrl(url)) window.open(url, '_blank', 'noopener,noreferrer'); else setBadUrl(true); }}>開く</button>
      <button type="button" disabled={!hasLink || !rangeCanMutate(rangeRef.current)} onClick={() => {
        const range = rangeRef.current;
        if (!range || !canMutateAt(editor, range.from, range.to)) return;
        editor.commands.setTextSelection(range);
        if (!canMutateAt(editor, range.from, range.to)) return;
        editor.chain().focus().unsetLink().run(); setLinkOpen(false); rangeRef.current = null;
      }}>外す</button>
      <button type="button" disabled={!rangeCanMutate(rangeRef.current)} onClick={applyLink}>保存</button>
    </div>}
  </>;
}
