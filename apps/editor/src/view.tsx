import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Link from '@tiptap/extension-link';
import { Markdown } from '@tiptap/markdown';
import { Extension, type Editor } from '@tiptap/core';
import { changedBlockIndices, randomUUID } from './model';
import { apiBase as routeApiBase, setConfirmLeave } from './base';
import { findReplacements, previewContext, replaceSelected } from './search-replace.mjs';
import ReviewPanel from './review-panel';
import './suggestions.css';
import { acceptSuggestion, acceptSuggestions, addSuggestion, inlineSuggestionPlugin, locateQuote, rejectSuggestion, restoreSuggestions, serializeSuggestions, suggestionKey, suggestionsFor } from './suggestions.mjs';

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
const statuses: Record<Save, string> = { clean: '保存済み', dirty: '', saving: '保存中…', saved: '保存済み', failed: '保存できませんでした', conflict: 'ファイルが別の場所で変更されました', backupFailed: '変更をこのMacに保持できませんでした' };
const norm = (s: string) => s.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').trim();
const blocks = (s: string) => s.split(/\n\s*\n/).map(x => x.replace(/^#{1,6}\s+|^>\s?|^[-*+]\s+|^\d+\.\s+/gm, '').replace(/[*_`\[\]()]/g, '').trim()).filter(Boolean);
const suggestionExtension = Extension.create({ name: 'inlineSuggestions', addProseMirrorPlugins: () => [inlineSuggestionPlugin] });
const changed = (a: string[], b: string[]) => { const d = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(0)); for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) d[i][j] = a[i] === b[j] ? d[i + 1][j + 1] + 1 : Math.max(d[i + 1][j], d[i][j + 1]); return Math.max(a.length, b.length) - d[0][0]; };
const reviewSectionRange = (doc: import('@tiptap/pm/model').Node, sectionIndex: number) => {
  const headings: number[] = [];
  doc.forEach((node, position) => { if (node.type.name === 'heading') headings.push(position); });
  const hasPreface = doc.childCount > 0 && doc.child(0).type.name !== 'heading';
  if (hasPreface && sectionIndex === 0) return { from: 0, to: headings[0] ?? doc.content.size };
  const headingIndex = sectionIndex - (hasPreface ? 1 : 0);
  const from = headings[headingIndex], to = headings[headingIndex + 1] ?? doc.content.size;
  return Number.isInteger(from) ? { from, to } : null;
};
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


export default function App({ onBack }: { onBack?: () => void } = {}) {
  // Fixed for this editor's lifetime: work still in flight after leaving must reach the run it started in.
  const [apiBase] = useState(routeApiBase);
  const [targets, setTargets] = useState<Target[]>([]);
  const [target, setTarget] = useState<Target>();
  const [source, setSource] = useState('');
  const [draft, setDraft] = useState<State>({ markdown: '', notes: [] });
  const [model, dispatch] = useReducer(reducer, { save: 'clean', finish: 'idle' });
  const shellRef = useRef<HTMLElement | null>(null);
  const [noteTops, setNoteTops] = useState<Record<string, number>>({});
  const [suggestions, setSuggestions] = useState<ReturnType<typeof suggestionsFor>>([]);
  const [reviewResolutionVersion, setReviewResolutionVersion] = useState(0);
  const [reviewResolutionError, setReviewResolutionError] = useState('');
  const reviewResolutionTasks = useRef(new Map<string, { run: () => Promise<boolean>; pending?: Promise<boolean> }>());
  const [plusTops, setPlusTops] = useState<{ index: number; top: number }[]>([]);
  const [activeBlock, setActiveBlock] = useState(-1);
  const [readonly, setReadonly] = useState(false);
  const [switcher, setSwitcher] = useState(false);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [searchText, setSearchText] = useState('');
  const [replaceText, setReplaceText] = useState('');
  const [bulkOptions, setBulkOptions] = useState({ caseSensitive: false, wordBoundary: false, regex: false, excludeCode: true });
  const [selectedHits, setSelectedHits] = useState<boolean[]>([]);
  const selectedHitsIdentity = useRef('');
  const [bulkResult, setBulkResult] = useState('');
  const [selected, setSelected] = useState('');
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
  const acceptedReviewSuggestions = useRef(new Map<string, { suggestion: ReturnType<typeof suggestionsFor>[number]; from: number; to: number }>());
  const loading = useRef(false);
  const readonlyReviewApplied = useRef(false);
  const runId = useRef('run');
  const storageKey = (id: string) => `wle:${runId.current}:${id}`;
  const queueReviewResolution = (sessionId: string, findingId: string, action: 'accepted' | 'discarded' | 'undone') => {
    const targetId = currentTarget.current?.id;
    if (!targetId) return;
    const key = `${targetId}:${sessionId}:${findingId}:${action}`;
    const existing = reviewResolutionTasks.current.get(key);
    if (existing) return;
    const task: { run: () => Promise<boolean>; pending?: Promise<boolean> } = { run: () => Promise.resolve(false) };
    task.run = () => {
      if (task.pending) return task.pending;
      task.pending = fetch(`${apiBase}/api/reviews/${sessionId}/discard?target=${encodeURIComponent(targetId)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ findingId, action }), keepalive: true }).then(response => response.ok).catch(() => false).then(ok => {
        if (ok) {
          reviewResolutionTasks.current.delete(key);
          setReviewResolutionError('');
          if (currentTarget.current?.id === targetId) setReviewResolutionVersion(version => version + 1);
        } else setReviewResolutionError('レビューの採否を保存できません。保存が終わるまで移動できません。');
        return ok;
      }).finally(() => { task.pending = undefined; });
      return task.pending;
    };
    reviewResolutionTasks.current.set(key, task);
    void task.run();
  };
  const flushReviewResolutions = async () => {
    for (const task of reviewResolutionTasks.current.values()) if (!await task.run()) return false;
    return reviewResolutionTasks.current.size === 0;
  };
  const readEditorMarkdown = () => {
    const markdown = editor?.getMarkdown() ?? '';
    return markdown.replace(/\n*$/, trailingNewlines.current);
  };
  const editor = useEditor({
    extensions: [StarterKit, Link.configure({ openOnClick: false }), Markdown, changedMarker, suggestionExtension],
    content: '',
    onTransaction: ({ editor: e, transaction }) => {
      setSuggestions(suggestionsFor(e));
      const resolution = transaction.getMeta(suggestionKey);
      const resolvedIds: string[] = resolution?.removeIds ?? (resolution?.removeId ? [resolution.removeId] : []);
      if (transaction.docChanged) {
        for (const [id, item] of acceptedReviewSuggestions.current) {
          const from = transaction.mapping.map(item.from, -1), to = transaction.mapping.map(item.to, 1);
          acceptedReviewSuggestions.current.set(id, { ...item, from, to });
        }
      }
      if (resolution?.action === 'accepted') {
        for (const suggestion of resolution.resolvedSuggestions ?? []) {
          if (suggestion.origin === 'review') acceptedReviewSuggestions.current.set(suggestion.id, { suggestion, from: transaction.mapping.map(suggestion.from, -1), to: transaction.mapping.map(suggestion.to, 1) });
        }
      }
      if (['accepted', 'discarded'].includes(resolution?.action)) {
        for (const id of resolvedIds) {
          const match = id.match(/^review-([a-f0-9]{32})-([A-Za-z0-9_-]{1,80})$/);
          if (match) queueReviewResolution(match[1], match[2], resolution.action);
        }
      }
      if (!loading.current && transaction.getMeta(suggestionKey) !== undefined) { dispatch({ type: 'edit' }); planSave(); }
    },
    onUpdate: ({ editor: e }) => { if (loading.current || e.view.composing) return; composing.current = false; const markdown = readEditorMarkdown(); if (bulkUndo.current !== undefined && markdown !== bulkUndoApplied.current) bulkUndo.current = undefined; markChanged(e, source, markdown); state.current = { ...state.current, markdown }; setDraft(state.current); dispatch({ type: 'edit' }); planSave(); },
    onSelectionUpdate: ({ editor: e }) => setSelected(e.state.doc.textBetween(e.state.selection.from, e.state.selection.to, ' ')),
  });
  const saveInFlight = useRef<Promise<boolean> | null>(null);
  const loadSequence = useRef(0);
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
    const sequence = ++loadSequence.current;
    clearTimeout(timer.current);
    timer.current = undefined;
    readonlyReviewApplied.current = false;
    const r = await fetch(`${apiBase}/api/drafts/${id}`);
    if (!r.ok || sequence !== loadSequence.current) return;
    const data = await r.json();
    if (sequence !== loadSequence.current) return;
    readonlyReviewApplied.current = false;
    loading.current = true; acceptedReviewSuggestions.current.clear(); bulkUndo.current = undefined; bulkUndoApplied.current = undefined; selectedHitsIdentity.current = ''; setSelectedHits([]); setBulkResult(''); setBulkOpen(false); setSwitcher(false); base.current = data.revision; runId.current = r.headers.get('x-editor-run-id') ?? runId.current;
    trailingNewlines.current = data.state.markdown.match(/\n*$/)?.[0] ?? '';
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
  useEffect(() => {
    if (!editor || new URLSearchParams(location.search).get('__test') !== '1') return;
    const testWindow = window as Window & { __bragiInjectSuggestion?: (quote: string, replacement: string) => boolean };
    const inject = (quote: string, replacement: string) => { const range = locateQuote(editor.state.doc, quote); if (!range) return false; addSuggestion(editor, { id: randomUUID(), origin: 'inline', request: 'test injection', base_revision: base.current, ...range, quote, replacement, rationale: '', author: 'test-agent', status: 'pending', created_at: new Date().toISOString() }); return true; };
    testWindow.__bragiInjectSuggestion = inject;
    return () => { if (testWindow.__bragiInjectSuggestion === inject) delete testWindow.__bragiInjectSuggestion; };
  }, [editor]);
  useEffect(() => { if (!editor) return; const dom = editor.view.dom; const start = () => { composing.current = true; clearTimeout(timer.current); if (!readonlyRef.current) dispatch({ type: 'edit' }); }; const end = () => { composing.current = false; const markdown = readEditorMarkdown(); if (bulkUndo.current !== undefined && markdown !== bulkUndoApplied.current) bulkUndo.current = undefined; if (markdown !== state.current.markdown && !readonlyRef.current) { setDraft(s => ({ ...s, markdown })); dispatch({ type: 'edit' }); } if (!readonlyRef.current) planSave(); }; dom.addEventListener('compositionstart', start); dom.addEventListener('compositionend', end); return () => { dom.removeEventListener('compositionstart', start); dom.removeEventListener('compositionend', end); }; }, [editor, planSave]);
  useEffect(() => { const fn = (e: BeforeUnloadEvent) => { if (['dirty', 'saving', 'failed', 'conflict', 'backupFailed'].includes(model.save) || reviewResolutionTasks.current.size) { e.preventDefault(); e.returnValue = ''; } }; window.addEventListener('beforeunload', fn); return () => window.removeEventListener('beforeunload', fn); }, [model.save]);
  useEffect(() => { const fn = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); setBulkOpen(false); setSwitcher(true); } if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'h') { e.preventDefault(); if (!readonlyRef.current && currentTarget.current) { setSwitcher(false); setBulkOpen(true); } } if (e.key === 'Escape' && !e.isComposing) { setSwitcher(false); setBulkOpen(false); } }; window.addEventListener('keydown', fn); return () => window.removeEventListener('keydown', fn); }, []);
  useEffect(() => {
    if (!editor) return;
    const fn = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'z' || e.defaultPrevented || e.altKey) return;
      if (e.isComposing || e.keyCode === 229 || readonlyRef.current || !editor.isEditable) {
        e.stopImmediatePropagation();
        return;
      }
      e.preventDefault();
      if (e.shiftKey) editor.commands.redo();
      else if (editor.commands.undo()) {
        const restored = [];
        const undone: string[] = [];
        for (const [id, item] of acceptedReviewSuggestions.current) {
          if (editor.state.doc.textBetween(item.from, item.to, '\n') === item.suggestion.quote) {
            restored.push({ ...item.suggestion, from: item.from, to: item.to, status: 'pending' as const });
            acceptedReviewSuggestions.current.delete(id);
            undone.push(id);
          }
        }
        if (restored.length) {
          editor.view.dispatch(editor.state.tr.setMeta(suggestionKey, [...suggestionsFor(editor), ...restored]).setMeta('addToHistory', false));
          void flushReviewResolutions().finally(() => {
            for (const id of undone) {
              const match = id.match(/^review-([a-f0-9]{32})-([A-Za-z0-9_-]{1,80})$/);
              if (match) queueReviewResolution(match[1], match[2], 'undone');
            }
          });
        }
      }
    };
    editor.view.dom.addEventListener('keydown', fn, true);
    return () => editor.view.dom.removeEventListener('keydown', fn, true);
  }, [editor]);

  const acceptSuggestionFromPanel = (id: string) => {
    if (!editor || readonlyRef.current || composing.current || editor.view.composing) return;
    acceptSuggestion(editor, id);
  };
  const acceptAllSuggestionsFromPanel = (ids: string[]) => {
    if (!editor || readonlyRef.current || composing.current || editor.view.composing) return;
    acceptSuggestions(editor, ids);
  };
  const focusSuggestion = (id: string) => {
    const suggestion = editor && suggestionsFor(editor).find(item => item.id === id && item.status === 'pending');
    if (suggestion) editor!.chain().focus().setTextSelection({ from: suggestion.from, to: suggestion.to }).scrollIntoView().run();
  };
  const createReviewSuggestion = useCallback((session: { id: string; section_sha: string; section_index: number }, finding: { finding_id: string; anchor: { quote: string }; proposal: string; rationale: string }) => {
    if (!editor || readonlyRef.current) return;
    const id = `review-${session.id}-${finding.finding_id}`;
    const section = reviewSectionRange(editor.state.doc, session.section_index);
    const range = section && locateQuote(editor.state.doc, finding.anchor.quote, section);
    if (!range) return;
    const suggestion = { id, origin: 'review', request: `review:${finding.finding_id}`, base_revision: session.section_sha, ...range, quote: finding.anchor.quote, replacement: finding.proposal, rationale: finding.rationale, author: 'Bragi review', status: 'pending' as const, created_at: new Date().toISOString() };
    const current = suggestionsFor(editor);
    if (current.some(item => item.id === id)) editor.view.dispatch(editor.state.tr.setMeta(suggestionKey, [...current.filter(item => item.id !== id), suggestion]).setMeta('addToHistory', false));
    else addSuggestion(editor, suggestion);
  }, [editor]);
  const rejectSuggestionFromPanel = (id: string) => {
    if (!editor || readonlyRef.current || composing.current || editor.view.composing) return;
    rejectSuggestion(editor, id);
  };
  const updateNote = (id: string, body: string) => { readonlyReviewApplied.current = false; const notes = state.current.notes.map(n => n.id === id ? { ...n, body } : n).filter(n => n.body.trim()); setDraft(s => ({ ...s, notes })); dispatch({ type: 'edit' }); planSave(); };
  const addNote = (index: number) => { readonlyReviewApplied.current = false; const list = blocks(state.current.markdown); const note = { id: randomUUID(), anchor: { blockIndex: index, text: list[index] ?? '' }, body: '' }; setDraft(s => ({ ...s, notes: [...s.notes, note] })); dispatch({ type: 'edit' }); planSave(); setTimeout(() => document.querySelector<HTMLElement>(`[data-note="${note.id}"]`)?.focus(), 0); };
  const switchTo = async (id: string) => {
    if (!await flushReviewResolutions()) return;
    if (saveInFlight.current) {
      const saved = await saveInFlight.current;
      if (!saved && ['dirty', 'failed', 'conflict', 'backupFailed'].includes(status.current.save) && !await save()) return;
    }
    if (['dirty', 'failed', 'conflict', 'backupFailed'].includes(status.current.save) && !await save()) return;
    setSwitcher(false);
    await load(id);
  };
  const canLeave = useCallback(() => !['dirty', 'saving', 'failed', 'conflict', 'backupFailed'].includes(status.current.save) && !reviewResolutionTasks.current.size || window.confirm('未保存の変更があります。ページを移動しますか？'), []);
  useEffect(() => { setConfirmLeave(canLeave); return () => setConfirmLeave(undefined); }, [canLeave]);
  const goBack = () => {
    if (!canLeave()) return;
    if (onBack) onBack(); else location.assign('/');
  };
  const finish = async () => { if (['dirty', 'failed'].includes(status.current.save) && !await save()) return; dispatch({ type: 'finish' }); try { const r = await fetch(`${apiBase}/api/drafts/${target!.id}/finish`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ baseRevision: base.current }) }); if (!r.ok) throw new Error(); const result = await r.json(); (state.current as State & { changedBlocks?: number }).changedBlocks = result.changedBlocks; dispatch({ type: 'finished' }); setTargets(xs => xs.map(x => x.id === target!.id ? { ...x, finished: true } : x)); } catch { dispatch({ type: 'finishFailed' }); } };
  const openServerVersion = async (saveBackup: boolean) => { const key = storageKey(target!.id); try { const b = localStorage.getItem(key); if (b && saveBackup) localStorage.setItem(`${key}:conflict-${Date.now()}`, b); localStorage.removeItem(key); } catch {} await load(target!.id); };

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

  const search = bulkOpen ? findReplacements(draft.markdown, searchText, { ...bulkOptions, replacement: replaceText }) : { matches: [], error: '' };
  const hitIdentity = JSON.stringify([target?.id ?? '', search.matches.map(({ start, end, text }) => [start, end, text])]);
  useEffect(() => { if (selectedHitsIdentity.current === hitIdentity) return; selectedHitsIdentity.current = hitIdentity; setSelectedHits(search.matches.map(() => true)); }, [hitIdentity]);
  const checkedHits = selectedHitsIdentity.current === hitIdentity && selectedHits.length === search.matches.length ? selectedHits : search.matches.map(() => true);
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
  const original = blocks(source), edited = blocks(draft.markdown), count = changed(original, edited);
  return <main className="app">
    <header className="top"><button className="doc-title" onClick={() => { setBulkOpen(false); setSwitcher(true); }}>{target.title}　／　{target.medium}・{target.version}</button><button type="button" className="search-replace-open" disabled={readonly} onClick={() => { if (!readonlyRef.current) { setSwitcher(false); setBulkOpen(true); } }}>検索・置換　⌘⇧H</button>{apiBase && <a className="to-list" href="/" onClick={e => { if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); goBack(); }}>一覧へ</a>}<span role="status" data-save-state={model.save} className={`save-state ${model.save}`}>{statuses[model.save]}</span></header>
    {readonly && <p className="unsupported">この原稿には、この画面で保てない書式があります。</p>}
    {model.save === 'failed' && <aside className="error"><strong>保存できませんでした</strong><p>変更はこのMacに保持されています。</p><button onClick={() => void save()}>再試行</button></aside>}
    {model.save === 'backupFailed' && <aside className="error"><strong>変更をこのMacに保持できませんでした</strong><p>このページを閉じないでください。</p></aside>}
    {model.save === 'conflict' && <aside className="error"><strong>ファイルが別の場所で変更されました</strong><p>自分の変更はこのMacに保持されています。</p><button onClick={async () => { const r = await fetch(`${apiBase}/api/drafts/${target.id}/fork`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ state: state.current }) }); if (r.ok) await openServerVersion(false); }}>自分の版を別に保存</button><button onClick={() => void openServerVersion(true)}>別の版を開く</button></aside>}
    {model.finish === 'finishFailed' && <aside className="error"><strong>完了を記録できませんでした</strong><button onClick={() => void finish()}>再試行</button></aside>}
    {model.finish === 'finished' ? <section className="completion"><h1>直し終えました</h1><p>編集版を保存しました。</p><p>元の原稿も残っています。</p><p>変更 {(state.current as State & { changedBlocks?: number }).changedBlocks ?? count}か所　理由 {draft.notes.length}件</p>{targets.find(x => !x.finished) && <article className="next"><h2>{targets.find(x => !x.finished)?.title}</h2><p>{targets.find(x => !x.finished)?.medium}・{targets.find(x => !x.finished)?.version}</p><button onClick={() => void switchTo(targets.find(x => !x.finished)!.id)}>次の原稿を開く</button></article>}</section> : <>
      <div className="review-layout"><div className="review-editor"><section className="editor-shell" ref={shellRef}>
      {suggestions.length > 0 && <div className="suggestion-list" aria-label="インライン提案">{suggestions.map(suggestion => <article className={`suggestion-item ${suggestion.status}`} key={suggestion.id}><p><del>{suggestion.quote}</del><ins>{suggestion.replacement}</ins>{suggestion.status === 'invalid' && <strong>範囲が編集されたため無効</strong>}</p><button type="button" disabled={suggestion.status !== 'pending' || readonly} onClick={() => acceptSuggestionFromPanel(suggestion.id)}>採る</button><button type="button" onClick={() => rejectSuggestionFromPanel(suggestion.id)} disabled={readonly}>捨てる</button></article>)}</div>}
      <EditorContent editor={editor} />
      <div className="plus-layer">{!readonly && plusTops.map(p => <button key={p.index} type="button" className={`add-note${p.index === activeBlock || p.index === caretBlock ? ' visible' : ''}`} style={{ top: p.top }} aria-label="理由を書く" onMouseDown={e => e.preventDefault()} onClick={() => addNote(p.index)}>＋</button>)}</div>
      <div className="notes-layer">{draft.notes.map(note => <label className="note" key={note.id} style={{ top: noteTops[note.id] ?? 0 }}><textarea data-note={note.id} aria-label="理由" value={note.body} onChange={e => updateNote(note.id, e.target.value)} onBlur={e => { if (!e.target.value.trim()) updateNote(note.id, ''); }} /></label>)}</div></section>
      <div className="actions"><button disabled={readonly || model.finish === 'finishing'} onClick={() => void finish()}>直し終えた</button></div></div>
      <ReviewPanel key={target.id} apiBase={apiBase} targetId={target.id} revision={base.current} resolutionVersion={reviewResolutionVersion} resolutionError={reviewResolutionError} save={save} suggestions={suggestions} onCreateSuggestion={createReviewSuggestion} onAcceptSuggestion={acceptSuggestionFromPanel} onRejectSuggestion={rejectSuggestionFromPanel} onAcceptAll={acceptAllSuggestionsFromPanel} onFocusSuggestion={focusSuggestion} />
      </div>
    </>}
    {selected && !readonly && <div className="selection-tools"><button onMouseDown={e => e.preventDefault()} onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}>見出し</button><button onMouseDown={e => e.preventDefault()} onClick={() => editor.chain().focus().toggleBold().run()}>太字</button><button onMouseDown={e => e.preventDefault()} onClick={() => editor.chain().focus().toggleBlockquote().run()}>引用</button><button onMouseDown={e => e.preventDefault()} onClick={() => { const href = prompt('リンク'); if (href) editor.chain().focus().setLink({ href }).run(); }}>リンク</button><button onMouseDown={e => e.preventDefault()} onClick={() => addNote(Math.max(0, editor.state.selection.$from.index(0)))}>理由</button></div>}
    {switcher && <div className="switcher-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) setSwitcher(false); }}><section className="switcher" role="dialog" aria-modal="true" aria-label="原稿を開く　⌘O"><h2>原稿を開く　⌘O</h2>{targets.map((item, i) => <button key={item.id} autoFocus={i === 0} onKeyDown={e => { const all = [...e.currentTarget.parentElement!.querySelectorAll('button')]; if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); all[(i + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length].focus(); } if (e.key === 'Enter') void switchTo(item.id); }} onClick={() => void switchTo(item.id)}><span>{item.title}</span><small>{item.medium}・{item.version}</small></button>)}</section></div>}
    {bulkOpen && !readonly && <div className="switcher-backdrop search-replace-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) setBulkOpen(false); }}><section className="search-replace" role="dialog" aria-modal="true" aria-label="検索・置換"><header><h2>検索・置換</h2><button type="button" onClick={() => setBulkOpen(false)} aria-label="閉じる">閉じる</button></header><label>検索語<input autoFocus value={searchText} onChange={e => { setSearchText(e.target.value); setBulkResult(''); }} /></label><label>置換後<input value={replaceText} onChange={e => { setReplaceText(e.target.value); setBulkResult(''); }} /></label><fieldset><legend>検索オプション</legend><label><input type="checkbox" checked={bulkOptions.caseSensitive} onChange={e => { setBulkOptions(o => ({ ...o, caseSensitive: e.target.checked })); setBulkResult(''); }} />大文字小文字を区別</label><label><input type="checkbox" checked={bulkOptions.wordBoundary} onChange={e => { setBulkOptions(o => ({ ...o, wordBoundary: e.target.checked })); setBulkResult(''); }} />単語単位</label><label><input type="checkbox" checked={bulkOptions.regex} onChange={e => { setBulkOptions(o => ({ ...o, regex: e.target.checked })); setBulkResult(''); }} />正規表現</label><label><input type="checkbox" checked={bulkOptions.excludeCode} onChange={e => { setBulkOptions(o => ({ ...o, excludeCode: e.target.checked })); setBulkResult(''); }} />コード部分を除外</label></fieldset>{search.error && <p className="search-error" role="alert">正規表現エラー：{search.error}</p>}<p className="search-count">該当 {search.matches.length} 件</p><ol className="search-hits">{search.matches.map((match, i) => { const context = previewContext(draft.markdown, match); return <li key={`${match.start}-${match.end}`}><label><input type="checkbox" aria-label={`置換候補 ${i + 1}`} checked={checkedHits[i] ?? true} onChange={e => setSelectedHits(search.matches.map((_, index) => index === i ? e.target.checked : (checkedHits[index] ?? true)))} /><span className="search-context">{context.before}<mark>{context.hit}</mark><span className="replacement-preview"> → {match.replacement ?? replaceText}</span>{context.after}</span></label></li>; })}</ol><p role="status" className="bulk-result">{bulkResult}</p><footer><button type="button" disabled={readonly || !checkedHits.some(Boolean) || !!search.error} onClick={applyBulk}>選択した {checkedHits.filter(Boolean).length} 件を置換</button>{bulkUndo.current !== undefined && <button type="button" disabled={readonly} onClick={undoBulk}>元に戻す</button>}</footer></section></div>}
  </main>;
}
