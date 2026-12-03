import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Link from '@tiptap/extension-link';
import WriterToolbar from './toolbar';
import { LanguageCodeBlockExtension } from './code-block';
import { ImageExtension } from './image-view';
import { imageUrlFor } from './image-node.mjs';
import { imageDropExtension, uploadAndInsert, uploadImage } from './images';
import { Markdown } from '@tiptap/markdown';
import { Extension, type Editor } from '@tiptap/core';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { changedBlockIndices, randomUUID } from './model';
import { apiBase as routeApiBase, setConfirmLeave } from './base';
import { FinishJudgments } from './finish-judgments';
import { findReplacements, previewContext, replaceSelected } from './search-replace.mjs';
import { inlineRequestRange, locateInlineQuote } from './inline-request.mjs';
import { validateLinkUrl } from './link-url.mjs';
import ReviewPanel from './review-panel';
import EditorMenu from './editor-menu';
import './suggestions.css';
import { acceptSuggestion, addSuggestion, inlineSuggestionPlugin, locateQuote, rejectSuggestion, restoreSuggestions, serializeSuggestions, suggestionKey, suggestionsFor } from './suggestions.mjs';

type Note = { id: string; anchor: { blockIndex: number; text: string }; body: string };
type State = { markdown: string; notes: Note[] };
type Target = { id: string; title: string; medium: string; version: string; finished: boolean };
type Save = 'clean' | 'dirty' | 'saving' | 'saved' | 'failed' | 'conflict' | 'backupFailed';
type Finish = 'idle' | 'finishing' | 'finished' | 'finishFailed';
type Model = { save: Save; finish: Finish };
type Event = { type: 'edit' | 'saving' | 'saved' | 'failed' | 'conflict' | 'backupFailed' | 'finish' | 'finished' | 'finishFailed' | 'reset' };
const reducer = (m: Model, e: Event): Model => {
  if (e.type === 'reset') return { save: 'clean', finish: 'idle' };
  if (e.type === 'edit') return { save: 'dirty', finish: 'idle' };
  if (e.type === 'saving') return { ...m, save: 'saving' };
  if (e.type === 'saved') return { ...m, save: 'saved' };
  if (e.type === 'failed' || e.type === 'conflict' || e.type === 'backupFailed') return { ...m, save: e.type };
  if (e.type === 'finish') return { ...m, finish: 'finishing' };
  return { ...m, finish: e.type };
};
const statuses: Record<Save, string> = { clean: '保存済み', dirty: '', saving: '保存中…', saved: '保存済み', failed: '保存できませんでした', conflict: 'ファイルが別の場所で変更されました', backupFailed: '変更をこの端末に保持できませんでした' };
const norm = (s: string) => s.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').trim();
const searchQuote = (value: string) => value.replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/(\*\*|__|~~)(.+?)\1/g, '$2').replace(/(`+)(.+?)\1/g, '$2').replace(/(^|\s)([*_~])([^*_~]+)\2(?=$|\s)/g, '$1$3').replace(/^#{1,6}\s+|^>\s+/gm, '');
const blocks = (s: string) => s.split(/\n\s*\n/).map(x => x.replace(/^#{1,6}\s+|^>\s?|^[-*+]\s+|^\d+\.\s+/gm, '').replace(/[*_`\[\]()]/g, '').trim()).filter(Boolean);
type ReviewAnchor = { quote: string; sectionIndex: number; heading: string; hasPreface: boolean; number: number; findingId: string; proposal: string };
type InlineRange = { from: number; to: number; quote: string; context_before: string; context_after: string; occurrence: number };
const reviewAnchorKey = new PluginKey<DecorationSet>('reviewAnchors');
const reviewAnchorMarker = Extension.create({
  name: 'reviewAnchorMarker',
  addProseMirrorPlugins() {
    return [new Plugin<DecorationSet>({
      key: reviewAnchorKey,
      state: {
        init: () => DecorationSet.empty,
        apply: (transaction, decorations) => transaction.getMeta(reviewAnchorKey) ?? (transaction.docChanged ? decorations.map(transaction.mapping, transaction.doc) : decorations),
      },
      props: { decorations: state => reviewAnchorKey.getState(state) ?? DecorationSet.empty },
    })];
  },
});
const suggestionExtension = Extension.create({ name: 'inlineSuggestions', addProseMirrorPlugins: () => [inlineSuggestionPlugin] });
const reviewAnchorDecorations = (doc: Editor['state']['doc'], anchors: ReviewAnchor[], focusFinding: (id: string) => void) => {
  const headings: { position: number }[] = [];
  doc.forEach((node, position) => { if (node.type.name === 'heading') headings.push({ position }); });
  const decorations = [];
  for (const anchor of anchors) {
    if (!anchor.quote) continue;
    let start = 0, end = doc.content.size;
    if (anchor.heading.startsWith('#')) {
      const heading = headings[anchor.sectionIndex - (anchor.hasPreface ? 1 : 0)];
      if (!heading) continue;
      start = heading.position;
      end = headings[anchor.sectionIndex - (anchor.hasPreface ? 1 : 0) + 1]?.position ?? doc.content.size;
    } else if (anchor.hasPreface) end = headings[0]?.position ?? doc.content.size;
    const matches: { from: number; to: number }[] = [];
    doc.nodesBetween(start, end, (node, position) => {
      if (!node.isTextblock) return;
      let text = '';
      const positions: number[] = [];
      node.descendants((child, relative) => {
        if (child.isText) {
          for (let i = 0; i < child.text!.length; i++) { text += child.text![i]; positions.push(position + 1 + relative + i); }
        } else if (child.type.name === 'hardBreak') { text += '\n'; positions.push(position + 1 + relative); }
      });
      let from = 0;
      while ((from = text.indexOf(anchor.quote, from)) !== -1) {
        const last = from + anchor.quote.length - 1;
        if (positions[from] !== undefined && positions[last] !== undefined) matches.push({ from: positions[from], to: positions[last] + 1 });
        from += anchor.quote.length;
      }
    });
    if (matches.length !== 1) continue;
    const badge = ['①','②','③','④','⑤','⑥','⑦','⑧','⑨','⑩'][anchor.number - 1] ?? `#${anchor.number}`;
    const activate = (event: globalThis.Event) => {
      if (event.type === 'keydown' && (event as globalThis.KeyboardEvent).key !== 'Enter' && (event as globalThis.KeyboardEvent).key !== ' ') return;
      event.preventDefault();
      event.stopPropagation();
      focusFinding(anchor.findingId);
    };
    if (anchor.proposal.trim()) decorations.push(Decoration.inline(matches[0].from, matches[0].to, { class: 'suggestion-deleted review-proposal-quote' }));
    decorations.push(Decoration.widget(matches[0].to, () => {
      const element = document.createElement('span');
      element.className = 'review-anchor-widget';
      element.setAttribute('aria-label', `指摘 ${anchor.number}`);
      const label = document.createElement('span');
      label.className = 'review-anchor-badge';
      label.textContent = badge;
      element.append(label);
      if (anchor.proposal.trim()) {
        const preview = document.createElement('span');
        preview.className = 'suggestion-inserted review-proposal-preview';
        preview.dataset.previewFindingId = anchor.findingId;
        preview.setAttribute('role', 'button');
        preview.setAttribute('tabindex', '0');
        preview.setAttribute('aria-label', `提案を確認: ${anchor.proposal}`);
        preview.textContent = anchor.proposal;
        preview.addEventListener('click', activate);
        preview.addEventListener('keydown', activate);
        element.append(preview);
      }
      return element;
    }, { side: 1, key: `review-anchor-${anchor.number}-${anchor.findingId}-${anchor.proposal}` }));
  }
  return DecorationSet.create(doc, decorations);
};
const changed = (a: string[], b: string[]) => { const d = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(0)); for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) d[i][j] = a[i] === b[j] ? d[i + 1][j + 1] + 1 : Math.max(d[i + 1][j], d[i][j + 1]); return Math.max(a.length, b.length) - d[0][0]; };
const changedMarker = Extension.create({
  name: 'changedMarker',
  addGlobalAttributes() {
    return [{
      types: ['paragraph', 'heading', 'blockquote', 'bulletList', 'orderedList', 'listItem'],
      attributes: {
        changed: {
          default: false,
          parseHTML: element => element.getAttribute('data-changed') === 'true',
          renderHTML: attributes => attributes.changed ? { 'data-changed': 'true' } : {},
        },
      },
    }];
  },
});
const markChanged = (editor: Editor, source: string, current: string) => {
  const changed = changedBlockIndices(blocks(source), blocks(current));
  const transaction = editor.state.tr;
  let index = 0;
  transaction.doc.forEach((node, position) => {
    const shouldMark = changed.has(index++);
    if (node.attrs.changed !== shouldMark) transaction.setNodeMarkup(position, undefined, { ...node.attrs, changed: shouldMark });
  });
  transaction.setMeta('addToHistory', false);
  if (transaction.docChanged) editor.view.dispatch(transaction);
};


export default function App({ onBack, onOpen }: { onBack?: () => void; onOpen?: (path: string) => void } = {}) {
  // Fixed for this editor's lifetime: work still in flight after leaving must reach the run it started in.
  const [apiBase] = useState(routeApiBase);
  const [targets, setTargets] = useState<Target[]>([]);
  const [target, setTarget] = useState<Target>();
  const [source, setSource] = useState('');
  const [draft, setDraft] = useState<State>({ markdown: '', notes: [] });
  const [model, dispatch] = useReducer(reducer, { save: 'clean', finish: 'idle' });
  const shellRef = useRef<HTMLElement | null>(null);
  const targetIdRef = useRef<string | undefined>(undefined);
  const [imageStatus, setImageStatus] = useState('');
  const draftGenRef = useRef(0);
  const uploadsRef = useRef(0);
  const imageErrorRef = useRef(false);
  const addImages = (e: Editor, files: File[], pos: number) => {
    const id = targetIdRef.current, generation = draftGenRef.current;
    if (!id) return;
    // Several batches can run at once; the notice clears only when the last one finishes, and errors stay up.
    uploadsRef.current += 1;
    // An error stays until the writer closes it or leaves the draft; progress and success from other batches don't replace it.
    const report = (message: string) => {
      if (draftGenRef.current !== generation || imageErrorRef.current) return;
      if (message && !message.startsWith('画像を追加中')) { imageErrorRef.current = true; setImageStatus(message); return; }
      if (message || uploadsRef.current <= 1) setImageStatus(message);
    };
    void uploadAndInsert(e as never, files, pos, file => uploadImage(apiBase, id, file), report, () => draftGenRef.current === generation && !e.isDestroyed)
      .finally(() => { if (draftGenRef.current === generation) uploadsRef.current = Math.max(0, uploadsRef.current - 1); });
  };
  const [noteTops, setNoteTops] = useState<Record<string, number>>({});
  const [reviewAnchors, setReviewAnchors] = useState<ReviewAnchor[]>([]);
  const reviewFindingFocus = useRef<(id: string) => void>(() => {});
  const [suggestions, setSuggestions] = useState<ReturnType<typeof suggestionsFor>>([]);
  const [reviewApplyBusy, setReviewApplyBusy] = useState(false);
  const reviewApplyBusyRef = useRef(false);
  const reviewAnchorsRef = useRef(reviewAnchors);
  reviewAnchorsRef.current = reviewAnchors;
  const publishReviewAnchors = useCallback((anchors: ReviewAnchor[]) => setReviewAnchors(anchors), []);
  const setReviewFindingFocus = useCallback((focus: (id: string) => void) => { reviewFindingFocus.current = focus; }, []);
  const focusReviewAnchor = useCallback((id: string) => { const anchor = reviewAnchorsRef.current.find(item => item.findingId === id); if (!anchor) return; document.querySelector<HTMLElement>(`.review-anchor-widget[aria-label="指摘 ${anchor.number}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, []);
  const setReviewOpen = useCallback((open: boolean) => { setSheet(open ? 'review' : 'none'); setExpanded(open); }, []);
  const [plusTops, setPlusTops] = useState<{ index: number; top: number }[]>([]);
  const [activeBlock, setActiveBlock] = useState(-1);
  const [inlineRange, setInlineRange] = useState<InlineRange>();
  const [inlineRequestText, setInlineRequestText] = useState('');
  const [inlineError, setInlineError] = useState('');
  const [inlineBusy, setInlineBusy] = useState(false);
  const inlineBusyRef = useRef(false);
  const inlineAbort = useRef<AbortController | undefined>(undefined);
  const inlineGeneration = useRef(0);
  const [focusedSuggestion, setFocusedSuggestion] = useState('');
  const [readonly, setReadonly] = useState(false);
  const [switcher, setSwitcher] = useState(false);
  const [sheet, setSheet] = useState<'none' | 'review' | 'suggestions' | 'search' | 'menu'>('none');
  const sheetRef = useRef(sheet); sheetRef.current = sheet;
  const [expanded, setExpanded] = useState(false);
  const searchFocusIndex = useRef(-1);
  const suggestionFocusIndex = useRef(-1);
  const [headerHidden, setHeaderHidden] = useState(false);
  const lastScrollY = useRef(0);
  useEffect(() => {
    lastScrollY.current = window.scrollY;
    const onScroll = () => { const next = window.scrollY; setHeaderHidden(next > 72 && next > lastScrollY.current); if (next <= 72) setHeaderHidden(false); lastScrollY.current = next; };
    const onPointerMove = (event: PointerEvent) => { if (event.clientY <= 24) setHeaderHidden(false); };
    window.addEventListener('scroll', onScroll, { passive: true }); window.addEventListener('pointermove', onPointerMove, { passive: true });
    return () => { window.removeEventListener('scroll', onScroll); window.removeEventListener('pointermove', onPointerMove); };
  }, []);
  const [searchText, setSearchText] = useState('');
  const [replaceText, setReplaceText] = useState('');
  const [bulkOptions, setBulkOptions] = useState({ caseSensitive: false, wordBoundary: false, regex: false, excludeCode: true });
  const [selectedHits, setSelectedHits] = useState<boolean[]>([]);
  const selectedHitsIdentity = useRef('');
  const [bulkResult, setBulkResult] = useState('');
  const base = useRef('source');
  const state = useRef(draft); state.current = draft;
  const currentTarget = useRef(target); currentTarget.current = target;
  const status = useRef(model); status.current = model;
  const readonlyRef = useRef(readonly); readonlyRef.current = readonly;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const composing = useRef(false);
  const trailingNewlines = useRef('');
  const bulkUndo = useRef<string | undefined>(undefined);
  const bulkUndoApplied = useRef<string | undefined>(undefined);
  const loading = useRef(false);
  const readonlyReviewApplied = useRef(false);
  const runId = useRef('run');
  const storageKey = (id: string) => `wle:${runId.current}:${id}`;
  const readEditorMarkdown = () => {
    const markdown = editor?.getMarkdown() ?? '';
    return markdown.replace(/\n*$/, trailingNewlines.current);
  };
  const editor = useEditor({
    extensions: [StarterKit.configure({ codeBlock: false }), LanguageCodeBlockExtension, Link.configure({ openOnClick: false, isAllowedUri: href => validateLinkUrl(href) }), ImageExtension.configure({ resolveSrc: (src: string) => imageUrlFor(src, { apiBase, targetId: targetIdRef.current }) }), imageDropExtension((e, files, pos) => addImages(e as never, files, pos)), Markdown, changedMarker, reviewAnchorMarker, suggestionExtension],
    content: '',
    onTransaction: ({ editor: e, transaction }) => {
      setSuggestions(suggestionsFor(e));
      if (!loading.current && transaction.getMeta(suggestionKey) !== undefined) { dispatch({ type: 'edit' }); planSave(); }
    },
    onUpdate: ({ editor: e }) => { if (loading.current || e.view.composing) return; composing.current = false; const markdown = readEditorMarkdown(); if (bulkUndo.current !== undefined && markdown !== bulkUndoApplied.current) bulkUndo.current = undefined; markChanged(e, source, markdown); state.current = { ...state.current, markdown }; setDraft(state.current); dispatch({ type: 'edit' }); planSave(); },
  });
  useEffect(() => { if (!editor) return; editor.view.dispatch(editor.state.tr.setMeta(reviewAnchorKey, reviewAnchorDecorations(editor.state.doc, reviewAnchors, id => reviewFindingFocus.current(id))).setMeta('addToHistory', false)); }, [editor, reviewAnchors, draft.markdown]);
  useEffect(() => { setReviewAnchors([]); }, [target?.id]);
  useEffect(() => () => { inlineGeneration.current++; inlineAbort.current?.abort(); }, []);
  const saveInFlight = useRef<Promise<boolean> | null>(null);
  const save = useCallback(async () => {
    if (saveInFlight.current) return saveInFlight.current;
    const operation = (async () => {
      const t = currentTarget.current;
      if (readonlyRef.current && readonlyReviewApplied.current && status.current.save === 'dirty') { dispatch({ type: 'reset' }); return true; }
      if (!t || !editor || readonlyRef.current || !['dirty', 'failed', 'conflict'].includes(status.current.save)) return status.current.save === 'saved' || status.current.save === 'clean';
      if (composing.current || editor.view.composing) return false;
      const snapshot = structuredClone(state.current);
      const suggestionsSnapshot = serializeSuggestions(editor.state.doc, suggestionsFor(editor));
      const encodedSuggestions = JSON.stringify(suggestionsSnapshot);
      try { localStorage.setItem(storageKey(t.id), JSON.stringify({ state: snapshot, suggestions: suggestionsSnapshot, baseRevision: base.current, savedAt: new Date().toISOString() })); }
      catch { dispatch({ type: 'backupFailed' }); return false; }
      dispatch({ type: 'saving' });
      try {
        const r = await fetch(`${apiBase}/api/drafts/${t.id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ state: snapshot, suggestions: suggestionsSnapshot, baseRevision: base.current }) });
        if (r.status === 409) { dispatch({ type: 'conflict' }); return false; }
        if (!r.ok) throw new Error();
        const result = await r.json(); base.current = result.revision;
        const latestSuggestions = JSON.stringify(serializeSuggestions(editor.state.doc, suggestionsFor(editor)));
        if (JSON.stringify(state.current) === JSON.stringify(snapshot) && latestSuggestions === encodedSuggestions) { localStorage.removeItem(storageKey(t.id)); dispatch({ type: 'reset' }); dispatch({ type: 'saved' }); return true; }
        dispatch({ type: 'edit' });
        planSave();
        return false;
      } catch { dispatch({ type: 'failed' }); return false; }
    })();
    saveInFlight.current = operation;
    try { return await operation; }
    finally { if (saveInFlight.current === operation) saveInFlight.current = null; }
  }, [apiBase, editor]);
  const planSave = useCallback(() => { clearTimeout(timer.current); timer.current = setTimeout(() => { if (!composing.current && !editor?.view.composing) void save(); }, 800); }, [editor, save]);

  const load = useCallback(async (id: string, preserve = false) => {
    readonlyReviewApplied.current = false;
    draftGenRef.current += 1; uploadsRef.current = 0; imageErrorRef.current = false; setImageStatus(''); // in-flight image uploads belong to the draft being left
    const r = await fetch(`${apiBase}/api/drafts/${id}`);
    if (!r.ok) return;
    const data = await r.json();
    readonlyReviewApplied.current = false;
    loading.current = true; setReviewApplyBusy(false); bulkUndo.current = undefined; bulkUndoApplied.current = undefined; selectedHitsIdentity.current = ''; setSelectedHits([]); setBulkResult(''); setSheet('none'); setExpanded(false); setSwitcher(false); base.current = data.revision; runId.current = r.headers.get('x-editor-run-id') ?? runId.current;
    trailingNewlines.current = data.state.markdown.match(/\n*$/)?.[0] ?? '';
    targetIdRef.current = data.target.id; draftGenRef.current += 1; setImageStatus('');
    setTarget({ ...data.target, finished: data.finished }); setSource(data.sourceMarkdown); setDraft(data.state); dispatch({ type: 'reset' });
    const parsed = editor?.markdown?.parse(data.sourceMarkdown);
    const serialized = parsed ? editor?.markdown?.serialize(parsed) : data.sourceMarkdown;
    const unsupported = norm(serialized ?? data.sourceMarkdown) !== norm(data.sourceMarkdown); setReadonly(unsupported);
    editor?.setEditable(!unsupported); editor?.commands.setContent(data.state.markdown, { contentType: 'markdown' });
    if (editor) {
      markChanged(editor, data.sourceMarkdown, data.state.markdown);
      const restored = restoreSuggestions(editor.state.doc, data.suggestions);
      editor.view.dispatch(editor.state.tr.setMeta(suggestionKey, restored).setMeta('addToHistory', false));
      setSuggestions(restored);
    }
    const k = storageKey(id); const backupKey = preserve ? `${k}:conflict-${Date.now()}` : k;
    try {
      const raw = localStorage.getItem(k);
      if (raw) { const backup = JSON.parse(raw); const backupSuggestions = backup.suggestions ?? data.suggestions; if (JSON.stringify(backup.state) !== JSON.stringify(data.state) || JSON.stringify(backupSuggestions) !== JSON.stringify(data.suggestions)) { if (preserve) localStorage.setItem(backupKey, raw); setDraft(backup.state); base.current = backup.baseRevision; editor?.commands.setContent(backup.state.markdown, { contentType: 'markdown' }); if (editor) { markChanged(editor, data.sourceMarkdown, backup.state.markdown); const restored = restoreSuggestions(editor.state.doc, backupSuggestions); editor.view.dispatch(editor.state.tr.setMeta(suggestionKey, restored).setMeta('addToHistory', false)); setSuggestions(restored); } dispatch({ type: 'edit' }); if (!unsupported) setTimeout(() => void save(), 0); } }
    } catch {}
    loading.current = false;
  }, [apiBase, editor, save]);
  useEffect(() => { fetch(`${apiBase}/api/targets`).then(r => r.json()).then((items: Target[]) => { setTargets(items); if (items[0]) void load(items[0].id); }); }, [apiBase, load]);
  useEffect(() => { if (!editor || new URLSearchParams(location.search).get('__test') !== '1') return; const testWindow = window as Window & { __bragiInjectSuggestion?: (quote: string, replacement: string, occurrence?: number) => boolean }; const inject = (quote: string, replacement: string, occurrence?: number) => { const range = locateQuote(editor.state.doc, quote, occurrence); if (!range) return false; addSuggestion(editor, { id: randomUUID(), origin: 'inline', request: 'test injection', base_revision: base.current, ...range, quote, replacement, rationale: '', author: 'test-agent', status: 'pending', created_at: new Date().toISOString() }); return true; }; testWindow.__bragiInjectSuggestion = inject; }, [editor]);
  useEffect(() => {
    const viewport = window.visualViewport;
    const syncViewport = () => {
      const keyboardInset = viewport ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) : 0;
      document.documentElement.style.setProperty('--writer-keyboard-inset', `${keyboardInset}px`);
    };
    syncViewport();
    viewport?.addEventListener('resize', syncViewport);
    viewport?.addEventListener('scroll', syncViewport);
    window.addEventListener('resize', syncViewport);
    return () => {
      viewport?.removeEventListener('resize', syncViewport);
      viewport?.removeEventListener('scroll', syncViewport);
      window.removeEventListener('resize', syncViewport);
      document.documentElement.style.removeProperty('--writer-keyboard-inset');
    };
  }, []);
  useEffect(() => { if (!editor) return; const dom = editor.view.dom; const start = () => { composing.current = true; clearTimeout(timer.current); if (!readonlyRef.current) dispatch({ type: 'edit' }); }; const end = () => { composing.current = false; const markdown = readEditorMarkdown(); if (bulkUndo.current !== undefined && markdown !== bulkUndoApplied.current) bulkUndo.current = undefined; if (markdown !== state.current.markdown && !readonlyRef.current) { setDraft(s => ({ ...s, markdown })); dispatch({ type: 'edit' }); } if (!readonlyRef.current) planSave(); }; dom.addEventListener('compositionstart', start); dom.addEventListener('compositionend', end); return () => { dom.removeEventListener('compositionstart', start); dom.removeEventListener('compositionend', end); }; }, [editor, planSave]);
  useEffect(() => { const fn = (e: BeforeUnloadEvent) => { if (['dirty', 'saving', 'failed', 'conflict', 'backupFailed'].includes(model.save)) { e.preventDefault(); e.returnValue = ''; } }; window.addEventListener('beforeunload', fn); return () => window.removeEventListener('beforeunload', fn); }, [model.save]);
  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      const inField = target?.matches('input, textarea, [contenteditable="true"]') && !target.closest('.ProseMirror');
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); cancelInlineRequest(); setSheet('none'); setExpanded(false); setSwitcher(true); return; }
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'h') { e.preventDefault(); cancelInlineRequest(); if (!readonlyRef.current && currentTarget.current) { setSwitcher(false); setSheet('search'); setExpanded(true); } return; }
      if (e.key === 'Escape' && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
        if (inlineRange || inlineError || inlineBusy) { e.preventDefault(); cancelInlineRequest(); return; }
        if (switcher) { e.preventDefault(); setSwitcher(false); return; }
        if (sheet === 'search') { e.preventDefault(); setSheet('none'); setExpanded(false); return; }
        if (sheet !== 'none') { e.preventDefault(); setSheet('none'); setExpanded(false); return; }
      }
      if (inField) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault(); openInlineRequest(); return;
      }
      if (!focusedSuggestion || !suggestions.some(item => item.id === focusedSuggestion && item.status === 'pending')) return;
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' || e.key === 'Tab' && target?.closest('.ProseMirror')) {
        e.preventDefault(); acceptSuggestionFromPanel(focusedSuggestion);
      }
    };
    window.addEventListener('keydown', fn);
    return () => window.removeEventListener('keydown', fn);
  }, [editor, inlineRange, inlineError, inlineBusy, focusedSuggestion, suggestions, switcher, sheet, reviewApplyBusy]);
  useEffect(() => {
    if (!editor) return;
    const fn = (e: KeyboardEvent) => {
      const shortcut = e.key.toLowerCase();
      if (!e.isComposing && e.keyCode !== 229 && !e.defaultPrevented && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (shortcut === 'k' || shortcut === 'b')) {
        const selection = window.getSelection();
        const root = editor.view.dom;
        if (selection?.anchorNode && selection.focusNode && root.contains(selection.anchorNode) && root.contains(selection.focusNode)) {
          const anchor = editor.view.posAtDOM(selection.anchorNode, selection.anchorOffset);
          const head = editor.view.posAtDOM(selection.focusNode, selection.focusOffset);
          if (anchor !== editor.state.selection.anchor || head !== editor.state.selection.head) {
            editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, anchor, head)));
          }
        }
      }
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'z' || e.defaultPrevented || e.altKey) return;
      if (e.isComposing || e.keyCode === 229 || readonlyRef.current || !editor.isEditable) {
        e.stopImmediatePropagation();
        return;
      }
      e.preventDefault();
      if (e.shiftKey) editor.commands.redo(); else editor.commands.undo();
    };
    editor.view.dom.addEventListener('keydown', fn, true);
    return () => editor.view.dom.removeEventListener('keydown', fn, true);
  }, [editor]);

  const openInlineRequest = () => {
    if (!editor || readonlyRef.current || reviewApplyBusy || composing.current || editor.view.composing || inlineBusyRef.current) return;
    const selectedRange = inlineRequestRange(editor);
    if ('error' in selectedRange) {
      setInlineRange(undefined);
      setInlineError(selectedRange.error);
    } else {
      setInlineRange(selectedRange);
      setInlineError('');
    }
    setInlineRequestText('');
  };
  const cancelInlineRequest = () => {
    inlineGeneration.current++;
    inlineAbort.current?.abort();
    inlineAbort.current = undefined;
    inlineBusyRef.current = false;
    setInlineBusy(false);
    setInlineRange(undefined);
    setInlineError('');
    setInlineRequestText('');
  };
  const sendInlineRequest = async () => {
    if (!editor || editor.isDestroyed || !target || !inlineRange || !inlineRequestText.trim() || inlineBusyRef.current || composing.current || editor.view.composing || reviewApplyBusyRef.current) return;
    inlineBusyRef.current = true;
    const generation = ++inlineGeneration.current;
    const controller = new AbortController();
    inlineAbort.current = controller;
    const requestTarget = target.id;
    const requestedRange = inlineRange;
    const requestText = inlineRequestText.trim();
    const revision = base.current;
    setInlineBusy(true);
    setInlineError('');
    try {
      const started = await fetch(`${apiBase}/api/edits`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ target: requestTarget, revision, quote: requestedRange.quote, occurrence: requestedRange.occurrence, context_before: requestedRange.context_before, context_after: requestedRange.context_after, request: requestText }), signal: controller.signal });
      if (generation !== inlineGeneration.current) return;
      if (started.status === 409) throw new Error('本文が更新されています。もう一度選択してください。');
      if (!started.ok) throw new Error('依頼を送れませんでした。');
      const session = await started.json();
      for (let attempt = 0; attempt < 60; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 700));
        if (generation !== inlineGeneration.current) return;
        const response = await fetch(`${apiBase}/api/edits/${session.id}?target=${encodeURIComponent(requestTarget)}`, { signal: controller.signal });
        if (generation !== inlineGeneration.current) return;
        if (!response.ok) throw new Error('依頼の結果を取得できませんでした。');
        const result = await response.json();
        if (result.status === 'failed' || result.status === 'invalid' || result.status === 'stale') throw new Error(result.error || '依頼に失敗しました。');
        if (result.status !== 'completed') continue;
        if (editor.isDestroyed || currentTarget.current?.id !== requestTarget) return;
        if (readonlyRef.current || reviewApplyBusyRef.current) throw new Error('編集中または読み取り専用のため、提案を作れません。');
        if (composing.current || editor.view.composing) continue;
        const range = locateInlineQuote(editor.state.doc, requestedRange.quote, requestedRange.occurrence, requestedRange.context_before, requestedRange.context_after);
        if (!range || editor.state.doc.textBetween(range.from, range.to, '') !== requestedRange.quote) throw new Error('対象の文が編集されたため、提案を作れません。');
        const id = randomUUID();
        addSuggestion(editor, { id, origin: 'inline', request: requestText, base_revision: base.current, ...range, quote: requestedRange.quote, replacement: result.replacement, rationale: result.rationale, author: 'Agent', status: 'pending', created_at: new Date().toISOString() });
        setFocusedSuggestion(id);
        setInlineRange(undefined);
        setInlineRequestText('');
        setInlineError('');
        editor.commands.focus();
        return;
      }
      throw new Error('依頼の結果を待てませんでした。');
    } catch (error) {
      if (generation === inlineGeneration.current && !(error instanceof DOMException && error.name === 'AbortError')) setInlineError(error instanceof Error ? error.message : '依頼に失敗しました。');
    } finally {
      if (generation === inlineGeneration.current) {
        inlineAbort.current = undefined;
        inlineBusyRef.current = false;
        setInlineBusy(false);
      }
    }
  };
  const acceptSuggestionFromPanel = (id: string) => {
    if (!editor || readonlyRef.current || reviewApplyBusyRef.current || composing.current || editor.view.composing) return;
    acceptSuggestion(editor, id);
    setFocusedSuggestion('');
  };
  const rejectSuggestionFromPanel = (id: string) => {
    if (!editor || readonlyRef.current || reviewApplyBusyRef.current || composing.current || editor.view.composing) return;
    rejectSuggestion(editor, id);
    if (focusedSuggestion === id) setFocusedSuggestion('');
  };
  const updateNote = (id: string, body: string) => { readonlyReviewApplied.current = false; const notes = state.current.notes.map(n => n.id === id ? { ...n, body } : n).filter(n => n.body.trim()); setDraft(s => ({ ...s, notes })); dispatch({ type: 'edit' }); planSave(); };
  const addNote = (index: number) => { readonlyReviewApplied.current = false; const list = blocks(state.current.markdown); const note = { id: randomUUID(), anchor: { blockIndex: index, text: list[index] ?? '' }, body: '' }; setDraft(s => ({ ...s, notes: [...s.notes, note] })); dispatch({ type: 'edit' }); planSave(); setTimeout(() => document.querySelector<HTMLElement>(`[data-note="${note.id}"]`)?.focus(), 0); };
  const switchTo = async (id: string) => {
    cancelInlineRequest();
    if (saveInFlight.current) await saveInFlight.current;
    if (!reviewApplyBusy && ['dirty', 'failed', 'conflict', 'backupFailed'].includes(status.current.save) && !await save()) return;
    setSwitcher(false);
    await load(id);
  };
  const canLeave = useCallback(() => !['dirty', 'saving', 'failed', 'conflict', 'backupFailed'].includes(status.current.save) || window.confirm('未保存の変更があります。ページを移動しますか？'), []);
  useEffect(() => { setConfirmLeave(canLeave); return () => setConfirmLeave(undefined); }, [canLeave]);
  const goBack = () => {
    if (!canLeave()) return;
    cancelInlineRequest();
    if (onBack) onBack(); else location.assign('/');
  };
  const finish = async () => { if (inlineBusyRef.current) return; cancelInlineRequest(); if (['dirty', 'failed'].includes(status.current.save) && !await save()) return; dispatch({ type: 'finish' }); try { const r = await fetch(`${apiBase}/api/drafts/${target!.id}/finish`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ baseRevision: base.current }) }); if (!r.ok) throw new Error(); const result = await r.json(); (state.current as State & { changedBlocks?: number }).changedBlocks = result.changedBlocks; dispatch({ type: 'finished' }); setTargets(xs => xs.map(x => x.id === target!.id ? { ...x, finished: true } : x)); } catch { dispatch({ type: 'finishFailed' }); } };
  const openServerVersion = async (saveBackup: boolean) => { cancelInlineRequest(); const key = storageKey(target!.id); try { const b = localStorage.getItem(key); if (b && saveBackup) localStorage.setItem(`${key}:conflict-${Date.now()}`, b); localStorage.removeItem(key); } catch {} await load(target!.id); };

  // Align each note to the real top of its anchored block; stack downward so notes never overlap.
  useLayoutEffect(() => {
    const shell = shellRef.current;
    if (!editor || !shell) return;
    const measure = () => {
      const list = blocks(state.current.markdown);
      const children = Array.from(editor.view.dom.children) as HTMLElement[];
      const shellTop = shell.getBoundingClientRect().top;
      const next: Record<string, number> = {};
      let floor = 0;
      for (const note of draft.notes) {
        let idx = list.indexOf(note.anchor.text);
        if (idx < 0) idx = note.anchor.blockIndex;
        const el = children[Math.min(Math.max(idx, 0), children.length - 1)];
        const top = Math.max(el ? el.getBoundingClientRect().top - shellTop : 0, floor);
        next[note.id] = Math.round(top);
        const label = shell.querySelector<HTMLElement>(`[data-note="${note.id}"]`)?.parentElement;
        floor = top + (label?.offsetHeight ?? 44) + 12;
      }
      setNoteTops(prev => JSON.stringify(prev) === JSON.stringify(next) ? prev : next);
      const noted = new Set(draft.notes.map(n => { const i = list.indexOf(n.anchor.text); return i < 0 ? n.anchor.blockIndex : i; }));
      const plus = children.flatMap((el, index) => el.dataset.changed === 'true' && !noted.has(index) ? [{ index, top: Math.round(el.getBoundingClientRect().top - shellTop) }] : []);
      setPlusTops(prev => JSON.stringify(prev) === JSON.stringify(plus) ? prev : plus);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(editor.view.dom);
    return () => ro.disconnect();
  });

  // The ＋ lives in the right margin, outside the paragraph box, so track the row band (column + both margins) rather than CSS :hover.
  useEffect(() => {
    if (!editor) return;
    const rowAt = (y: number) => (Array.from(editor.view.dom.children) as HTMLElement[]).findIndex(el => { const r = el.getBoundingClientRect(); return y >= r.top - 15 && y <= r.bottom + 15; });
    const onMove = (e: MouseEvent) => {
      const shell = shellRef.current; if (!shell) return;
      const r = shell.getBoundingClientRect();
      setActiveBlock(e.clientX >= r.left - 60 && e.clientX <= r.right + 90 ? rowAt(e.clientY) : -1);
    };
    window.addEventListener('mousemove', onMove);
    return () => window.removeEventListener('mousemove', onMove);
  }, [editor]);
  const [, setFocusTick] = useState(0);
  useEffect(() => { if (!editor) return; const f = () => setFocusTick(t => t + 1); editor.on('focus', f); editor.on('blur', f); editor.on('selectionUpdate', f); return () => { editor.off('focus', f); editor.off('blur', f); editor.off('selectionUpdate', f); }; }, [editor]);
  const caretBlock = editor && !editor.isDestroyed && editor.isFocused ? editor.state.selection.$from.index(0) : -1;

  useEffect(() => { const onResize = () => { if (window.innerWidth > 900 && sheet !== 'none' && sheet !== 'search') { setSheet('none'); setExpanded(false); } }; window.addEventListener('resize', onResize); return () => window.removeEventListener('resize', onResize); }, [sheet]);
  const search = sheet === 'search' ? findReplacements(draft.markdown, searchText, { ...bulkOptions, replacement: replaceText }) : { matches: [], error: '' };
  const hitIdentity = JSON.stringify([target?.id ?? '', search.matches.map(({ start, end, text }) => [start, end, text])]);
  useEffect(() => { searchFocusIndex.current = -1; }, [hitIdentity]);
  useEffect(() => { if (selectedHitsIdentity.current === hitIdentity) return; selectedHitsIdentity.current = hitIdentity; setSelectedHits(search.matches.map(() => true)); }, [hitIdentity]);
  const checkedHits = selectedHitsIdentity.current === hitIdentity && selectedHits.length === search.matches.length ? selectedHits : search.matches.map(() => true);
  // Close any open sheet once the text is finished; nothing it acts on is on screen any more.
  useEffect(() => { if (model.finish === 'finished') { setSheet('none'); setExpanded(false); } }, [model.finish]);
  // 節レビュー (spec): hovering or putting the caret in a heading shows 「この節をレビュー」 in the left margin.
  const [reviewStart, setReviewStartState] = useState<((ordinal: number, text: string) => void) | null>(null);
  const setReviewStart = useCallback((start: ((ordinal: number, text: string) => void) | null) => setReviewStartState(() => start), []);
  const [hoverHeading, setHoverHeading] = useState<{ ordinal: number; top: number } | null>(null);
  const [triggerFocused, setTriggerFocused] = useState<{ ordinal: number; top: number } | null>(null);
  const headingElements = () => editor && !editor.isDestroyed ? [...editor.view.dom.querySelectorAll<HTMLElement>(':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6')] : [];
  // Track the pointer on the whole page, not just the text column, so it can cross the margin to the trigger.
  // The band around a heading reaches left into the margin and up over the spot where narrow layouts put the trigger.
  useEffect(() => {
    if (!reviewStart || !editor) { setHoverHeading(null); return; }
    const track = (event: MouseEvent) => {
      const shell = shellRef.current;
      if (!shell) return;
      const box = shell.getBoundingClientRect();
      const inBand = event.clientX >= box.left - 160 && event.clientX <= box.right;
      const found = inBand ? headingElements().map((el, ordinal) => ({ ordinal, rect: el.getBoundingClientRect() })).find(({ rect }) => event.clientY >= rect.top - 36 && event.clientY <= rect.bottom + 6) : undefined;
      setHoverHeading(current => {
        if (!found) return current ? null : current;
        const top = found.rect.top - box.top;
        return current && current.ordinal === found.ordinal && Math.abs(current.top - top) < 1 ? current : { ordinal: found.ordinal, top };
      });
    };
    const clear = () => setHoverHeading(null);
    window.addEventListener('mousemove', track);
    window.addEventListener('scroll', clear, true); window.addEventListener('resize', clear);
    editor.on('update', clear);
    return () => { window.removeEventListener('mousemove', track); window.removeEventListener('scroll', clear, true); window.removeEventListener('resize', clear); editor.off('update', clear); };
  }, [reviewStart, editor]);
  // A new draft or a new review panel: nothing from the old one may linger.
  useEffect(() => { setHoverHeading(null); setTriggerFocused(null); }, [target?.id, reviewStart]);
  // After 直し終えた: the next unfinished version in this run, or else the next draft on the author's turn in the list.
  const [nextDraft, setNextDraft] = useState<{ title: string; href: string } | null>(null);
  const nextTarget = targets.find(x => !x.finished && x.id !== target?.id);
  useEffect(() => {
    if (model.finish !== 'finished' || nextTarget || !apiBase) { setNextDraft(null); return; }
    let live = true;
    fetch('/api/dashboard').then(r => (r.ok ? r.json() : Promise.reject())).then((scan: { drafts: { title: string; waitingOn: string; stage: string; editorRuns: { key: string; targets: { finished: boolean }[] }[] }[] }) => {
      const here = apiBase.replace(/\/$/, '');
      const pick = scan.drafts.filter(d => d.waitingOn === 'author' && d.stage !== 'published').sort((a, b) => a.title.localeCompare(b.title, 'ja'))
        .map(d => ({ title: d.title, run: d.editorRuns.find(r => r.targets.some(t => !t.finished)) }))
        .find(d => d.run && `/r/${encodeURIComponent(d.run.key)}` !== here && `/r/${d.run.key}` !== here);
      if (live) setNextDraft(pick ? { title: pick.title, href: `/r/${encodeURIComponent(pick.run!.key)}/` } : null);
    }).catch(() => { if (live) setNextDraft(null); });
    return () => { live = false; };
  }, [model.finish, nextTarget, apiBase]);
  if (targets.length === 0) return <main className="empty"><header>原稿</header><p>直す原稿はありません</p></main>;
  if (!target || !editor) return <main />;
  const applyBulk = () => {
    if (readonlyRef.current) return;
    const count = checkedHits.filter(Boolean).length;
    if (!count) return;
    const previous = state.current.markdown;
    const previousUndo = bulkUndo.current;
    const previousUndoApplied = bulkUndoApplied.current;
    const next = replaceSelected(previous, search.matches, checkedHits, replaceText);
    if (next === previous) { setBulkResult(''); return; }
    bulkUndo.current = previous;
    editor.commands.setContent(next, { contentType: 'markdown', emitUpdate: false });
    const serialized = readEditorMarkdown();
    if (serialized === previous) { bulkUndo.current = previousUndo; bulkUndoApplied.current = previousUndoApplied; setBulkResult(''); return; }
    bulkUndoApplied.current = serialized;
    markChanged(editor, source, serialized);
    setDraft(s => ({ ...s, markdown: serialized }));
    dispatch({ type: 'edit' }); planSave();
    setBulkResult(`${count}件を置換しました。`);
    setSelectedHits([]);
  };
  const undoBulk = () => {
    if (readonlyRef.current || bulkUndo.current === undefined) return;
    const previous = bulkUndo.current;
    bulkUndo.current = undefined;
    bulkUndoApplied.current = undefined;
    editor.commands.setContent(previous, { contentType: 'markdown', emitUpdate: true });
    setBulkResult('置換を元に戻しました。');
  };
  const scrollEditorTo = (pos: number) => {
    if (pos < 0 || pos > editor.state.doc.content.size) return;
    const node = editor.view.domAtPos(pos).node;
    const anchor = node instanceof HTMLElement ? node : node.parentElement;
    const block = anchor?.closest('p,h1,h2,h3,li,blockquote') ?? anchor;
    if (!block) return;
    const target = block.getBoundingClientRect();
    const top = document.querySelector('.top')?.getBoundingClientRect().bottom ?? 0;
    const sheetElement = sheetRef.current === 'search' ? document.querySelector('.search-replace') : sheetRef.current === 'suggestions' ? document.querySelector('.suggestion-list') : sheetRef.current === 'review' ? document.querySelector('.review-sheet') : null;
    const sheetTop = sheetElement?.getBoundingClientRect().top ?? window.innerHeight;
    const delta = target.top < top ? target.top - top - 12 : target.bottom > sheetTop ? target.bottom - sheetTop + 12 : 0;
    if (delta !== 0) window.scrollBy({ top: delta, behavior: 'smooth' });
  };
  const focusNextSearchHit = () => {
    if (!search.matches.length) return;
    searchFocusIndex.current = (searchFocusIndex.current + 1) % search.matches.length;
    const hit = search.matches[searchFocusIndex.current];
    const editorQuote = searchQuote(hit.text);
    const occurrence = search.matches.slice(0, searchFocusIndex.current).filter(match => searchQuote(match.text) === editorQuote).length + 1;
    setSheet('search'); setExpanded(true);
    requestAnimationFrame(() => { const range = locateQuote(editor.state.doc, editorQuote, occurrence); if (range) scrollEditorTo(range.from); });
  };
  const focusNextSuggestion = () => {
    const pending = suggestions.filter(item => item.status === 'pending');
    if (!pending.length) return;
    suggestionFocusIndex.current = (suggestionFocusIndex.current + 1) % pending.length;
    const next = pending[suggestionFocusIndex.current];
    setSheet('suggestions'); setExpanded(true);
    requestAnimationFrame(() => { const live = suggestionsFor(editor).find(item => item.id === next.id); if (live) scrollEditorTo(live.from); });
  };
  const original = blocks(source), edited = blocks(draft.markdown), count = changed(original, edited);
  const inlineAnchor = inlineRange || inlineError ? editor.view.coordsAtPos(Math.min(editor.state.doc.content.size, Math.max(0, inlineRange?.from ?? editor.state.selection.from))) : null;
  const next: { title: string; targetId?: string; href?: string } | null = nextTarget ? { title: nextTarget.title, targetId: nextTarget.id } : nextDraft;
  const caretHeading = (() => {
    if (!reviewStart || caretBlock < 0 || editor.state.doc.maybeChild(caretBlock)?.type.name !== 'heading' || !shellRef.current) return null;
    let ordinal = 0;
    for (let i = 0; i < caretBlock; i++) if (editor.state.doc.child(i).type.name === 'heading') ordinal++;
    const el = headingElements()[ordinal];
    return el ? { ordinal, top: el.getBoundingClientRect().top - shellRef.current.getBoundingClientRect().top } : null;
  })();
  const sectionTrigger = reviewStart && model.finish !== 'finished' ? hoverHeading ?? caretHeading ?? triggerFocused : null;
  // One rule for every 直し終えた button: header, ⋯ menu and the end of the text.
  // A draft that is not safely saved cannot be finished (spec D-15): retry or resolve the conflict first.
  const finishBlocked = readonly || inlineBusy || model.finish === 'finishing' || model.finish === 'finished' || ['failed', 'conflict', 'backupFailed'].includes(model.save);
  return <main className={`app${expanded ? ' has-expanded-mobile-sheet' : ''}`}>
    <header className={`top${headerHidden ? ' is-hidden' : ''}`}><button className="doc-title" aria-label={`${target.title}　／　${target.medium}・${target.version}`} title={`${target.title}　／　${target.medium}・${target.version}`} onClick={() => { setSheet('none'); setExpanded(false); setSwitcher(true); }}>{target.title}</button><span className="doc-medium">{target.medium}</span><span role="status" data-save-state={model.save} className={`save-state ${model.save}`}>{statuses[model.save]}</span><button type="button" className="mobile-menu-trigger" aria-label="編集メニュー" aria-expanded={sheet === 'menu'} onClick={() => { setSheet(sheet === 'menu' ? 'none' : 'menu'); setExpanded(false); }}>⋯</button>{model.finish === 'finished' ? <span className="finished-mark" role="status"><span className="finished-check" aria-hidden="true" />確定済み</span> : <button type="button" className="btn-primary finish-primary" disabled={finishBlocked} onClick={() => void finish()}>直し終えた</button>}{sheet === 'menu' && <EditorMenu version={`${target.medium}・${target.version}`} readonly={readonly} finished={model.finish === 'finished'} pendingSuggestions={suggestions.length > 0 ? suggestions.filter(item => item.status === 'pending').length : null} showList={Boolean(apiBase)} finishBlocked={finishBlocked}
      onSwitch={() => { setSheet('none'); setExpanded(false); setSwitcher(true); }}
      onSearch={() => { searchFocusIndex.current = -1; setSheet('search'); setExpanded(!window.matchMedia('(max-width: 760px)').matches); }}
      onReview={() => { setSheet('review'); setExpanded(true); }}
      onSuggestions={() => { setSheet('suggestions'); setExpanded(false); }}
      onList={() => { setSheet('none'); goBack(); }}
      onFinish={() => { setSheet('none'); setExpanded(false); void finish(); }} />}
    {model.save === 'failed' && <aside className="error save-notice" aria-label="保存できませんでした"><strong>保存できませんでした</strong><p>変更はこの端末に保持されています。</p><button onClick={() => void save()}>再試行</button></aside>}
    {model.save === 'backupFailed' && <aside className="error save-notice" aria-label="変更をこの端末に保持できませんでした"><strong>変更をこの端末に保持できませんでした</strong><p>このページを閉じないでください。</p></aside>}
    {model.save === 'conflict' && <aside className="error save-notice is-conflict" aria-label="ファイルが別の場所で変更されました"><strong>ファイルが別の場所で変更されました</strong><p>自分の変更はこの端末に保持されています。</p><button onClick={async () => { const r = await fetch(`${apiBase}/api/drafts/${target.id}/fork`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ state: state.current }) }); if (r.ok) await openServerVersion(false); }}>自分の版を別に保存</button><button onClick={() => void openServerVersion(true)}>別の版を開く</button></aside>}
    </header>
    {readonly && <p className="unsupported">この原稿には、この画面で保てない書式があります。</p>}
    {model.finish === 'finishFailed' && <aside className="error"><strong>完了を記録できませんでした</strong><button onClick={() => void finish()}>再試行</button></aside>}
    {model.finish === 'finished' ? <section className="completion" aria-label="確定しました">
      <div className="completion-band"><div><h1>確定しました</h1><p>{next ? <>次は「{next.title}」</> : '次の原稿はありません'}　／　変更 {(state.current as State & { changedBlocks?: number }).changedBlocks ?? count}か所・理由 {draft.notes.length}件</p></div>
        <div className="completion-actions">{apiBase && <a className="to-list" href="/" onClick={e => { if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); goBack(); }}>一覧へ</a>}
          {next && (next.targetId ? <button type="button" className="btn-secondary" onClick={() => void switchTo(next.targetId!)}>次の原稿を開く</button> : <a className="btn-secondary" href={next.href} onClick={e => { if (!onOpen || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); onOpen(next.href!); }}>次の原稿を開く</a>)}</div></div>
      <FinishJudgments key={target.id} apiBase={apiBase} targetId={target.id} medium={target.medium} />
      <p className="completion-note">編集版を保存しました。元の原稿も残っています。</p></section> : <>
      <div className="review-layout"><div className="review-editor"><section className="editor-shell" ref={shellRef}>
      {suggestions.length > 0 && sheet !== 'review' && sheet !== 'search' && sheet !== 'menu' && <div className={`suggestion-list${sheet === 'suggestions' && expanded ? ' is-open' : ''}`} aria-label="インライン提案"><div className="suggestion-sheet-peek"><span>提案 {suggestions.filter(item => item.status === 'pending').length}件</span><button type="button" disabled={!suggestions.some(item => item.status === 'pending')} onClick={focusNextSuggestion}>次へ</button><button type="button" aria-label={sheet === 'suggestions' && expanded ? '提案を閉じる' : '提案を開く'} onClick={() => { setSheet(sheet === 'suggestions' && expanded ? 'none' : 'suggestions'); setExpanded(!(sheet === 'suggestions' && expanded)); }}>{sheet === 'suggestions' && expanded ? '閉じる' : '開く'}</button></div>{suggestions.map(suggestion => <article className={`suggestion-item ${suggestion.status}`} key={suggestion.id}><p><del>{suggestion.quote}</del><ins>{suggestion.replacement}</ins>{suggestion.status === 'invalid' && <strong>範囲が編集されたため無効</strong>}</p><button type="button" disabled={reviewApplyBusy || suggestion.status !== 'pending' || readonly} onClick={() => acceptSuggestionFromPanel(suggestion.id)}>採る</button><button type="button" onClick={() => rejectSuggestionFromPanel(suggestion.id)} disabled={reviewApplyBusy || readonly}>捨てる</button></article>)}</div>}
      <EditorContent editor={editor} />
      <WriterToolbar editor={editor} targetKey={target.id} onInlineRequest={openInlineRequest} onImageFiles={(files, pos) => addImages(editor, files, pos)} />{imageStatus && <p className="writer-image-status" role="status">{imageStatus}<button type="button" aria-label="閉じる" onClick={() => { imageErrorRef.current = false; setImageStatus(''); }}>×</button></p>}
      {(inlineRange || inlineError) && inlineAnchor && <form className="inline-request" role="dialog" aria-label="インライン依頼" style={{ left: Math.max(8, Math.min(inlineAnchor.left, window.innerWidth - 360)), top: Math.min(inlineAnchor.bottom + 8, window.innerHeight - 190) }} onSubmit={event => { event.preventDefault(); void sendInlineRequest(); }}><header><strong>⌘K で依頼</strong><button type="button" aria-label="閉じる" onClick={cancelInlineRequest}>×</button></header>{inlineRange && <><p><q>{inlineRange.quote}</q></p><label>依頼<input autoFocus value={inlineRequestText} onChange={event => setInlineRequestText(event.target.value)} placeholder="短くして" disabled={inlineBusy} /></label></>}{inlineError && <p className="inline-request-error" role="alert">{inlineError}</p>}{inlineBusy && <p role="status">提案を作成中…</p>}{inlineRange && <button type="submit" disabled={inlineBusy || !inlineRequestText.trim()}>送る</button>}</form>}
      {sectionTrigger && <button type="button" className="section-review-trigger" aria-label={`「${headingElements()[sectionTrigger.ordinal]?.textContent ?? ''}」の節をレビュー`} style={{ top: sectionTrigger.top }} onMouseDown={e => e.preventDefault()} onFocus={() => setTriggerFocused(sectionTrigger)} onBlur={() => setTriggerFocused(null)} onClick={() => { reviewStart!(sectionTrigger.ordinal, headingElements()[sectionTrigger.ordinal]?.textContent ?? ''); setTriggerFocused(null); setHoverHeading(null); }}>この節をレビュー</button>}
      <div className="plus-layer">{!readonly && plusTops.map(p => <button key={p.index} type="button" className={`add-note${p.index === activeBlock || p.index === caretBlock ? ' visible' : ''}`} style={{ top: p.top }} aria-label="理由を書く" onMouseDown={e => e.preventDefault()} onClick={() => addNote(p.index)}>＋</button>)}</div>
      <div className="notes-layer">{draft.notes.map(note => <label className="note" key={note.id} style={{ top: noteTops[note.id] ?? 0 }}><textarea data-note={note.id} aria-label="理由" disabled={reviewApplyBusy} value={note.body} onChange={e => updateNote(note.id, e.target.value)} onBlur={e => { if (!e.target.value.trim()) updateNote(note.id, ''); }} /></label>)}</div></section>
      <div className="actions"><button className="btn-primary" disabled={finishBlocked} onClick={() => void finish()}>直し終えた</button></div></div>
      <div className="review-sheet"><ReviewPanel key={target.id} apiBase={apiBase} targetId={target.id} revision={base.current} markdown={draft.markdown} save={save} mobileOpen={sheet === 'review' && expanded} onMobileOpenChange={setReviewOpen} onAnchorFocus={focusReviewAnchor} onAnchors={publishReviewAnchors} onFocusFindingReady={setReviewFindingFocus} onSectionStartReady={setReviewStart} onApplyBusyChange={busy => { if (busy) cancelInlineRequest(); reviewApplyBusyRef.current = busy; setReviewApplyBusy(busy); editor.setEditable(!readonly && !busy); }} onApplied={(markdown, revision) => { loading.current = true; readonlyReviewApplied.current = readonly; base.current = revision; trailingNewlines.current = markdown.endsWith('\n') ? '\n' : ''; setDraft(s => ({ ...s, markdown })); editor.commands.setContent(markdown, { contentType: 'markdown', emitUpdate: false }); dispatch({ type: 'reset' }); queueMicrotask(() => { loading.current = false; }); }} /></div>
      </div>
    </>}
    {switcher && <div className="switcher-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) setSwitcher(false); }}><section className="switcher" role="dialog" aria-modal="true" aria-label="原稿を開く　⌘O"><h2>原稿を開く　⌘O</h2>{targets.map((item, i) => <button key={item.id} autoFocus={i === 0} onKeyDown={e => { const all = [...e.currentTarget.parentElement!.querySelectorAll('button')]; if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); all[(i + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length].focus(); } if (e.key === 'Enter') void switchTo(item.id); }} onClick={() => void switchTo(item.id)}><span>{item.title}</span><small>{item.medium}・{item.version}</small></button>)}</section></div>}
    {sheet === 'search' && !readonly && <div className={`switcher-backdrop search-replace-backdrop${!expanded ? ' is-collapsed' : ''}`} onMouseDown={e => { if (e.target === e.currentTarget) { setSheet('none'); setExpanded(false); } }}><section className={`search-replace${!expanded ? ' is-collapsed' : ''}`} role="dialog" aria-modal="true" aria-label="検索・置換"><div className="search-sheet-peek"><span>検索・置換 {search.matches.length}件</span><button type="button" disabled={!search.matches.length} onClick={focusNextSearchHit}>次へ</button><button type="button" aria-label={!expanded ? '検索・置換を展開' : '検索・置換を折りたたむ'} onClick={() => setExpanded(value => !value)}>{expanded ? '閉じる' : '開く'}</button><button type="button" aria-label="閉じる" onClick={() => { setSheet('none'); setExpanded(false); }}>×</button></div><header><h2>検索・置換</h2><button type="button" onClick={() => { setSheet('none'); setExpanded(false); }} aria-label="閉じる">閉じる</button></header><label>検索語<input autoFocus value={searchText} onChange={e => { setSearchText(e.target.value); setBulkResult(''); }} /></label><label>置換後<input value={replaceText} onChange={e => { setReplaceText(e.target.value); setBulkResult(''); }} /></label><fieldset><legend>検索オプション</legend><label><input type="checkbox" checked={bulkOptions.caseSensitive} onChange={e => { setBulkOptions(o => ({ ...o, caseSensitive: e.target.checked })); setBulkResult(''); }} />大文字小文字を区別</label><label><input type="checkbox" checked={bulkOptions.wordBoundary} onChange={e => { setBulkOptions(o => ({ ...o, wordBoundary: e.target.checked })); setBulkResult(''); }} />単語単位</label><label><input type="checkbox" checked={bulkOptions.regex} onChange={e => { setBulkOptions(o => ({ ...o, regex: e.target.checked })); setBulkResult(''); }} />正規表現</label><label><input type="checkbox" checked={bulkOptions.excludeCode} onChange={e => { setBulkOptions(o => ({ ...o, excludeCode: e.target.checked })); setBulkResult(''); }} />コード部分を除外</label></fieldset>{search.error && <p className="search-error" role="alert">正規表現エラー：{search.error}</p>}<p className="search-count">該当 {search.matches.length} 件</p><ol className="search-hits">{search.matches.map((match, i) => { const context = previewContext(draft.markdown, match); return <li key={`${match.start}-${match.end}`}><label><input type="checkbox" aria-label={`置換候補 ${i + 1}`} checked={checkedHits[i] ?? true} onChange={e => setSelectedHits(search.matches.map((_, index) => index === i ? e.target.checked : (checkedHits[index] ?? true)))} /><span className="search-context">{context.before}<mark>{context.hit}</mark><span className="replacement-preview"> → {match.replacement ?? replaceText}</span>{context.after}</span></label></li>; })}</ol><p role="status" className="bulk-result">{bulkResult}</p><footer><button type="button" disabled={readonly || !checkedHits.some(Boolean) || !!search.error} onClick={applyBulk}>選択した {checkedHits.filter(Boolean).length} 件を置換</button>{bulkUndo.current !== undefined && <button type="button" disabled={readonly} onClick={undoBulk}>元に戻す</button>}</footer></section></div>}
  </main>;
}
