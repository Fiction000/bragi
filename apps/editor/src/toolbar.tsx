import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { Editor } from '@tiptap/react';
import { validateLinkUrl } from './link-url.mjs';
import { canMutateAt } from './mutation-guard.mjs';
import { isImeComposing } from './ime.mjs';
import { computeSelectionToolbarPosition } from './toolbar-position.mjs';
import { t, type MessageKey } from './i18n';
import { CloseIcon } from './close-icon';
import './toolbar.css';

// Row and column commands for the table the caret is in. GFM has no merged cells, so there is no merge.
const tableItems = [
  { command: 'addRowAfter', label: 'table.addRow' },
  { command: 'addColumnAfter', label: 'table.addColumn' },
  { command: 'deleteRow', label: 'table.deleteRow' },
  { command: 'deleteColumn', label: 'table.deleteColumn' },
] as const satisfies readonly { command: string; label: MessageKey }[];

const insertItems: { id: string; label: MessageKey; run: (editor: Editor) => boolean }[] = [
  { id: 'heading', label: 'block.heading', run: (editor: Editor) => editor.chain().focus().toggleHeading({ level: 2 }).run() },
  { id: 'bullets', label: 'insert.bullets', run: (editor: Editor) => editor.chain().focus().toggleBulletList().run() },
  { id: 'numbers', label: 'insert.numbers', run: (editor: Editor) => editor.chain().focus().toggleOrderedList().run() },
  { id: 'quote', label: 'insert.quote', run: (editor: Editor) => editor.chain().focus().toggleBlockquote().run() },
  { id: 'code', label: 'insert.code', run: (editor: Editor) => editor.chain().focus().toggleCodeBlock().run() },
  { id: 'divider', label: 'insert.divider', run: (editor: Editor) => editor.chain().focus().setHorizontalRule().run() },
  { id: 'image', label: 'insert.image', run: (_editor: Editor) => false },
];

// What the floating tools must stay clear of: the right edge of an open margin rail on the left (0 when it is folded away)
// and the bottom of the top bar, with a kept-text strip right under it counted as part of the bar.
const chromeEdges = () => {
  const rail = document.querySelector('.judgments-rail')?.getBoundingClientRect();
  const railRight = rail && rail.width > 0 && rail.height > 0 && rail.left < window.innerWidth / 2 ? Math.ceil(rail.right) : 0;
  let barBottom = 0;
  for (const el of document.querySelectorAll('header.top, .protected-strip')) {
    const r = el.getBoundingClientRect();
    if (r.height > 0 && r.bottom > 0 && r.top <= barBottom + 16) barBottom = Math.max(barBottom, Math.ceil(r.bottom));
  }
  return { railRight, safeLeft: Math.max(8, railRight + 8), safeTop: Math.max(8, barBottom + 8) };
};

// `suspended`: the text is being replaced by an accepted proposal, so the formatting tools step aside until it is done.
// `onAsk` (Ask) changes nothing, so it stays available wherever the selection can be read.
export default function WriterToolbar({ editor, onInlineRequest, onAsk, onImageFiles, targetKey, suspended = false }: { editor: Editor; onInlineRequest: () => void; onAsk?: () => void; onImageFiles: (files: File[], pos: number) => void; targetKey: string; suspended?: boolean }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const imagePos = useRef<number | null>(null);
  const [active, setActive] = useState(0);
  const [menu, setMenu] = useState(false);
  const [focused, setFocused] = useState(editor.isFocused);
  const [selectionToolsFocused, setSelectionToolsFocused] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [url, setUrl] = useState('');
  const [badUrl, setBadUrl] = useState(false);
  const errId = useId();
  const [, setMarks] = useState('');
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const [selectionAnchor, setSelectionAnchor] = useState({
    anchorX: 0,
    anchorTop: 0,
    anchorBottom: 0,
    anchorStartBottom: 0,
    safeTop: 8,
    safeLeft: 8,
    headingBottom: null as number | null,
    viewportWidth: typeof window !== 'undefined' ? window.innerWidth : 1024,
    viewportHeight: typeof window !== 'undefined' ? window.innerHeight : 768,
  });
  const [toolbarSize, setToolbarSize] = useState({ width: 0, height: 0 });
  const [popoverSize, setPopoverSize] = useState({ width: 0, height: 0 });
  const selectionToolsRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const rangeRef = useRef<{ from: number; to: number } | null>(null);
  const selection = editor.state.selection;
  const rangeCanMutate = (range: { from: number; to: number } | null) => !!range && canMutateAt(editor, range.from, range.to);
  const canFormat = canMutateAt(editor, selection.from, selection.to);
  const canEditLink = canFormat && (!selection.empty || editor.isActive('link'));
  const hasLink = editor.isActive('link');
  const hasSelection = !selection.empty;
  const inTable = editor.isEditable && editor.isActive('table');
  // On a desktop the table tools sit just above the table, so they never cover one of its rows.
  const tableToolsAt = () => {
    const { node } = editor.view.domAtPos(editor.state.selection.from);
    const box = (node instanceof Element ? node : node.parentElement)?.closest('.tableWrapper')?.getBoundingClientRect();
    return box ? { left: box.left, top: box.top - 6, transform: 'translateY(-100%)' } : { left: position.left, top: position.top + 4 };
  };
  // The empty-line insert button sits in the gutter 4px left of the text (32px wide), never on an open margin rail.
  const emptyPlusLeft = () => Math.max(8, chromeEdges().railRight + 4, editor.view.dom.getBoundingClientRect().left - 36);
  const [mobile, setMobile] = useState(() => typeof window !== 'undefined' && window.matchMedia('(max-width: 759px) and (pointer: coarse)').matches);
  // The link popover replaces the toolbar while it is open, so the two never stack.
  const showSelectionTools = !mobile && hasSelection && focused && !suspended && !linkOpen;
  const mobileRef = useRef(mobile);
  mobileRef.current = mobile;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const suspendedRef = useRef(suspended);
  suspendedRef.current = suspended;
  const rafRef = useRef<number | null>(null);

  const measureToolbar = useCallback(() => {
    const el = selectionToolsRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) return;
    setToolbarSize(prev => (Math.abs(prev.width - rect.width) > 0.5 || Math.abs(prev.height - rect.height) > 0.5
      ? { width: rect.width, height: rect.height }
      : prev));
  }, []);

  const updatePosition = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (editor.isDestroyed) return;
    const { from, to, empty } = editor.state.selection;
    const coords = editor.view.coordsAtPos(empty ? from : Math.min(to, from + 1));
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const nextLeft = Math.max(8, Math.min((coords.left + coords.right) / 2, viewportWidth - 8));
    const nextTop = coords.top;
    setPosition(prev => (Math.abs(prev.left - nextLeft) <= 0.5 && Math.abs(prev.top - nextTop) <= 0.5
      ? prev
      : { left: nextLeft, top: nextTop }));

    if (mobileRef.current || suspendedRef.current || empty || (!focusedRef.current && !editor.isFocused)) return;

    let anchorX = (coords.left + coords.right) / 2;
    let anchorTop = coords.top;
    let anchorStartBottom = coords.bottom;
    let anchorBottom = coords.bottom;
    try {
      const first = editor.view.coordsAtPos(from, 1);
      const last = editor.view.coordsAtPos(to, -1);
      anchorTop = Math.min(coords.top, first.top);
      anchorStartBottom = Math.max(coords.bottom, first.bottom);
      anchorBottom = Math.max(anchorStartBottom, last.bottom);
      anchorX = Math.abs(first.top - last.top) < 4 && last.right > first.left
        ? (first.left + last.right) / 2
        : (first.left + first.right) / 2;
    } catch {
      // Keep fallback start coordinates when a non-text selection cannot resolve side offsets.
    }

    const { safeTop, safeLeft } = chromeEdges();

    let headingBottom: number | null = null;
    try {
      const { node } = editor.view.domAtPos(from);
      const anchorEl = node instanceof Element ? node : node.parentElement;
      const activeHeading = anchorEl?.closest('h1, h2, h3');
      for (const heading of editor.view.dom.querySelectorAll('h1, h2, h3')) {
        if (heading === activeHeading) continue;
        const rect = heading.getBoundingClientRect();
        if (rect.height <= 0 || rect.bottom > anchorTop + 2) continue;
        if (headingBottom === null || rect.bottom > headingBottom) headingBottom = rect.bottom;
      }
    } catch {
      // Ignore transient DOM resolution errors during document swaps.
    }

    setSelectionAnchor(prev => {
      const sameHeading = prev.headingBottom === headingBottom
        || (prev.headingBottom !== null && headingBottom !== null && Math.abs(prev.headingBottom - headingBottom) <= 0.5);
      if (
        Math.abs(prev.anchorX - anchorX) <= 0.5 &&
        Math.abs(prev.anchorTop - anchorTop) <= 0.5 &&
        Math.abs(prev.anchorBottom - anchorBottom) <= 0.5 &&
        Math.abs(prev.anchorStartBottom - anchorStartBottom) <= 0.5 &&
        Math.abs(prev.safeTop - safeTop) <= 0.5 &&
        prev.safeLeft === safeLeft &&
        sameHeading &&
        prev.viewportWidth === viewportWidth &&
        prev.viewportHeight === viewportHeight
      ) {
        return prev;
      }
      return { anchorX, anchorTop, anchorBottom, anchorStartBottom, safeTop, safeLeft, headingBottom, viewportWidth, viewportHeight };
    });
    measureToolbar();
  }, [editor, measureToolbar]);

  const schedulePositionUpdate = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      updatePosition();
    });
  }, [updatePosition]);

  useEffect(() => () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const selectionToolsPos = computeSelectionToolbarPosition({
    ...selectionAnchor,
    toolbarWidth: toolbarSize.width,
    toolbarHeight: toolbarSize.height,
  });
  const selectionToolsHasFocus = selectionToolsRef.current
    ? typeof document !== 'undefined' && selectionToolsRef.current.contains(document.activeElement)
    : selectionToolsFocused;
  const keepSelectionToolsVisible = selectionToolsHasFocus || menu;
  const selectionToolsHidden = !selectionToolsPos.visible && !keepSelectionToolsVisible;

  // The desktop link popover takes the toolbar's place over the selection: above it, or below when the top bar is in the way,
  // and never past either edge of the window or onto the margin rail.
  const linkPos = computeSelectionToolbarPosition({
    ...selectionAnchor,
    toolbarWidth: popoverSize.width,
    toolbarHeight: popoverSize.height,
    gap: 8,
  });
  const linkBox = {
    left: linkPos.left - popoverSize.width / 2,
    top: linkPos.placement === 'above' ? linkPos.top - popoverSize.height : linkPos.top,
  };

  useLayoutEffect(() => {
    const el = popoverRef.current;
    if (!linkOpen || mobile || !el) return;
    const { width, height } = el.getBoundingClientRect();
    setPopoverSize(prev => (Math.abs(prev.width - width) > 0.5 || Math.abs(prev.height - height) > 0.5 ? { width, height } : prev));
  }, [linkOpen, mobile, badUrl, selectionAnchor]);

  useEffect(() => {
    if (!showSelectionTools) setSelectionToolsFocused(false);
  }, [showSelectionTools]);

  useLayoutEffect(() => {
    if (!showSelectionTools) return;
    updatePosition();
  }, [showSelectionTools, updatePosition]);

  useLayoutEffect(() => {
    if (!showSelectionTools) return;
    measureToolbar();
    const el = selectionToolsRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => schedulePositionUpdate());
    observer.observe(el);
    observer.observe(editor.view.dom);
    const shell = editor.view.dom.closest('.editor-shell');
    if (shell) observer.observe(shell);
    if (document.body) observer.observe(document.body);
    return () => observer.disconnect();
  }, [editor, showSelectionTools, measureToolbar, schedulePositionUpdate]);

  useEffect(() => {
    let alive = true;
    const syncUpdate = () => { if (alive) updatePosition(); };
    const throttledUpdate = () => { if (alive) schedulePositionUpdate(); };
    // B or I at a bare caret changes only the stored marks, which move nothing on screen: re-render when a mark flips.
    const syncMarks = () => { if (alive && !editor.isDestroyed) setMarks(`${+editor.isActive('bold')}${+editor.isActive('italic')}${+editor.isActive('link')}`); };
    editor.on('transaction', syncMarks);
    editor.on('selectionUpdate', syncUpdate);
    editor.on('transaction', throttledUpdate);
    editor.on('update', throttledUpdate);
    window.addEventListener('scroll', throttledUpdate, true);
    window.addEventListener('resize', throttledUpdate);
    window.visualViewport?.addEventListener('scroll', throttledUpdate);
    window.visualViewport?.addEventListener('resize', throttledUpdate);
    document.fonts?.addEventListener?.('loadingdone', throttledUpdate);
    void document.fonts?.ready.then(throttledUpdate);
    updatePosition();
    return () => {
      alive = false;
      editor.off('transaction', syncMarks);
      editor.off('selectionUpdate', syncUpdate);
      editor.off('transaction', throttledUpdate);
      editor.off('update', throttledUpdate);
      window.removeEventListener('scroll', throttledUpdate, true);
      window.removeEventListener('resize', throttledUpdate);
      window.visualViewport?.removeEventListener('scroll', throttledUpdate);
      window.visualViewport?.removeEventListener('resize', throttledUpdate);
      document.fonts?.removeEventListener?.('loadingdone', throttledUpdate);
    };
  }, [editor, updatePosition, schedulePositionUpdate]);

  useEffect(() => {
    const query = window.matchMedia('(max-width: 759px) and (pointer: coarse)');
    const update = (event: MediaQueryListEvent) => setMobile(event.matches);
    setMobile(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    const dom = editor.view.dom;
    // A kept block's raw text sits inside the editor's element but is a plain field: the formatting tools do not reach it.
    const inKept = (node: EventTarget | Node | null) => {
      const element = node instanceof Element ? node : node instanceof Node ? node.parentElement : null;
      return !!element?.closest('.protected-block');
    };
    const focus = () => setFocused(true);
    const focusIn = (event: FocusEvent) => setFocused(!inKept(event.target));
    const blur = () => requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active && !inKept(active) && (dom.contains(active) || insideOverlay(active))) { setFocused(true); return; }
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
    };
    const insideOverlay = (node: Node) => !!(menuRef.current?.contains(node) || popoverRef.current?.contains(node) || (node instanceof Element && node.closest('.writer-selection-tools, .writer-table-tools, .writer-empty-plus, .writer-mobile-toolbar, .writer-insert-menu, .writer-link-popover')));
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
      if (node && dom.contains(node) && !inKept(node)) { setFocused(true); return; }
      if (node && insideOverlay(node)) return;
      setMenu(false);
      setLinkOpen(false);
      rangeRef.current = null;
      setFocused(false);
    };
    dom.addEventListener('focusin', focusIn);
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
      dom.removeEventListener('focusin', focusIn); document.removeEventListener('focusin', onFocusIn); document.removeEventListener('pointerdown', onPointerDown);
      dom.removeEventListener('keydown', key); dom.removeEventListener('click', clickLink);
      editor.off('focus', focus); editor.off('blur', blur); editor.off('selectionUpdate', update); editor.off('transaction', update); editor.off('update', update);
    };
  }, [editor, targetKey, updatePosition]);

  useEffect(() => { rangeRef.current = null; setMenu(false); setLinkOpen(false); }, [targetKey]);

  useEffect(() => {
    if (!menu) return;
    // The active item takes focus (the menu itself only when no item can), so a tap never rings the whole sheet.
    const frame = requestAnimationFrame(() => (menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"][tabindex="0"]:not(:disabled)') ?? menuRef.current)?.focus());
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
  const closeLink = () => { setLinkOpen(false); setBadUrl(false); rangeRef.current = null; if (editor.isEditable) editor.commands.focus(); };
  const openMenu = () => {
    const range = { from: editor.state.selection.from, to: editor.state.selection.to };
    if (!canMutateAt(editor, range.from, range.to)) return;
    rangeRef.current = range; setLinkOpen(false); setActive(0); setMenu(true);
  };
  const closeMenu = () => { setMenu(false); rangeRef.current = null; if (editor.isEditable) editor.commands.focus(); };
  const insert = (index: number) => {
    const range = rangeRef.current;
    if (!range || !canMutateAt(editor, range.from, range.to)) return;
    editor.commands.setTextSelection(range);
    if (!canMutateAt(editor, range.from, range.to)) return;
    if (insertItems[index].id === 'image') {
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
    {showSelectionTools && (
      <div
        ref={selectionToolsRef}
        className="writer-selection-tools"
        data-placement={selectionToolsPos.placement}
        data-hidden={selectionToolsHidden ? 'true' : undefined}
        aria-hidden={selectionToolsHidden || undefined}
        inert={selectionToolsHidden}
        style={{ left: selectionToolsPos.left, top: selectionToolsPos.top }}
        role="toolbar"
        aria-label={t('toolbar.format')}
        onFocus={() => setSelectionToolsFocused(true)}
        onBlur={event => {
          const next = event.relatedTarget as Node | null;
          if (!next || !event.currentTarget.contains(next)) setSelectionToolsFocused(false);
        }}
      >
      <select aria-label={t('toolbar.blockType')} value={editor.isActive('heading', { level: 3 }) ? 'h3' : editor.isActive('heading', { level: 2 }) ? 'h2' : 'p'} disabled={!canFormat} onChange={event => mutateSelection(() => event.target.value === 'p' ? editor.chain().focus().setParagraph().run() : editor.chain().focus().toggleHeading({ level: Number(event.target.value.slice(1)) as 2 | 3 }).run())}>
        <option value="p">{t('toolbar.body')}</option><option value="h2">{t('toolbar.h2')}</option><option value="h3">{t('toolbar.h3')}</option>
      </select>
      <button type="button" aria-label={t('toolbar.bold')} aria-pressed={editor.isActive('bold')} disabled={!canFormat} onMouseDown={event => event.preventDefault()} onClick={() => mutateSelection(() => editor.chain().focus().toggleBold().run())}>B</button>
      <button type="button" aria-label={t('toolbar.italic')} aria-pressed={editor.isActive('italic')} disabled={!canFormat} onMouseDown={event => event.preventDefault()} onClick={() => mutateSelection(() => editor.chain().focus().toggleItalic().run())}><i>I</i></button>
      <button type="button" disabled={!canEditLink} onMouseDown={event => event.preventDefault()} onClick={openLink}>{t(hasLink ? 'toolbar.editLink' : 'toolbar.link')}</button>
      <button type="button" disabled={!canFormat} onMouseDown={event => event.preventDefault()} onClick={requestInline}>{t('toolbar.ask')}</button>
      {onAsk && <button type="button" onMouseDown={event => event.preventDefault()} onClick={onAsk}>{t('toolbar.question')}</button>}
    </div>
    )}
    {!mobile && focused && selection.empty && editor.state.selection.$from.parent.type.name === 'paragraph' && editor.state.selection.$from.parent.content.size === 0 && <button type="button" className="writer-empty-plus" aria-label={t('toolbar.insertMenu')} style={{ left: emptyPlusLeft(), top: position.top + 2 }} disabled={!canFormat} onMouseDown={event => event.preventDefault()} onClick={openMenu}>{t('icon.plus')}</button>}
    {menu && <div ref={menuRef} tabIndex={-1} className={`writer-insert-menu${mobile ? ' mobile' : ''}`} role="menu" aria-label={t('toolbar.insert')} onKeyDown={menuKeys}>
      {insertItems.map((item, index) => <button type="button" role="menuitem" key={item.id} autoFocus={index === active} tabIndex={index === active ? 0 : -1} disabled={!rangeCanMutate(rangeRef.current)} aria-label={t(item.label)} className={index === active ? 'active' : ''} onFocus={() => setActive(index)} onClick={() => insert(index)}>{t(item.label)}</button>)}
    </div>}
    {mobile && focused && !suspended && <div className="writer-mobile-toolbar" role="toolbar" aria-label={t('toolbar.edit')} onPointerDown={event => event.preventDefault()}>
      <button type="button" aria-label={t('toolbar.insert')} aria-expanded={menu} disabled={!canFormat && !menu} onClick={menu ? closeMenu : openMenu}>{t('icon.plus')}</button>
      <button type="button" aria-label={t('toolbar.bold')} aria-pressed={editor.isActive('bold')} disabled={!canFormat} onClick={() => mutateSelection(() => editor.chain().focus().toggleBold().run())}>B</button>
      <button type="button" aria-label={t('toolbar.italic')} aria-pressed={editor.isActive('italic')} disabled={!canFormat} onClick={() => mutateSelection(() => editor.chain().focus().toggleItalic().run())}><i>I</i></button>
      <button type="button" aria-label={t('toolbar.link')} disabled={!canEditLink} onClick={openLink}>{t('toolbar.link')}</button>
      <button type="button" aria-label={t('toolbar.ask')} disabled={!canFormat} onClick={requestInline}>{t('toolbar.ask')}</button>
      {onAsk && <button type="button" aria-label={t('toolbar.question')} onClick={onAsk}>{t('toolbar.question')}</button>}
      <button type="button" aria-label={t('toolbar.hideKeyboard')} onClick={() => { (document.activeElement as HTMLElement | null)?.blur(); setMenu(false); setLinkOpen(false); rangeRef.current = null; setFocused(false); }}>↓</button>
    </div>}
    {focused && inTable && !suspended && (mobile || !hasSelection) && <div className={`writer-table-tools${mobile ? ' mobile' : ' writer-selection-tools'}`} style={mobile ? undefined : tableToolsAt()} role="toolbar" aria-label={t('table.tools')} onPointerDown={mobile ? event => event.preventDefault() : undefined}>
      {tableItems.map(({ command, label }) => <button type="button" key={command} data-table-action={command} disabled={!canFormat || !editor.can()[command]()} onMouseDown={event => event.preventDefault()} onClick={() => mutateSelection(() => editor.chain().focus()[command]().run())}>{t(label)}</button>)}
    </div>}
    {linkOpen && <div ref={popoverRef} className={`writer-link-popover${mobile ? ' mobile' : ''}`} role="dialog" aria-label={t('toolbar.link')} style={mobile ? undefined : linkBox}>
      <label>URL<input autoFocus value={url} aria-invalid={badUrl || undefined} aria-describedby={badUrl ? errId : undefined} onChange={event => { setUrl(event.target.value); setBadUrl(false); }} onKeyDown={event => { if (isImeComposing(event)) return; if (event.key === 'Enter') applyLink(); if (event.key === 'Escape') { event.preventDefault(); closeLink(); } }} /></label>
      <div className="writer-link-actions">
        <button type="button" disabled={!url.trim()} onClick={() => { if (validateLinkUrl(url)) window.open(url, '_blank', 'noopener,noreferrer'); else setBadUrl(true); }}>{t('action.open')}</button>
        <button type="button" disabled={!hasLink || !rangeCanMutate(rangeRef.current)} onClick={() => {
          const range = rangeRef.current;
          if (!range || !canMutateAt(editor, range.from, range.to)) return;
          editor.commands.setTextSelection(range);
          if (!canMutateAt(editor, range.from, range.to)) return;
          editor.chain().focus().unsetLink().run(); setLinkOpen(false); rangeRef.current = null;
        }}>{t('toolbar.unlink')}</button>
        <button type="button" disabled={!rangeCanMutate(rangeRef.current)} onClick={applyLink}>{t('action.save')}</button>
        {mobile && <button type="button" className="writer-link-close" aria-label={t('action.close')} onClick={closeLink}><CloseIcon /></button>}
      </div>
      {badUrl && <p id={errId} role="alert">{t('toolbar.badUrl')}</p>}
    </div>}
  </>;
}
