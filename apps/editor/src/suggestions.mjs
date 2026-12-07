import { Mark, mergeAttributes } from '@tiptap/core';
import { Fragment, Slice } from '@tiptap/pm/model';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { closeHistory } from '@tiptap/pm/history';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

// A proposal lives in the document as a mark, so ProseMirror keeps its position and undo/redo brings it back.
// `proposalQuote` sits on the original words while the proposal waits (pending). `proposalAdopted` sits on the
// proposal's words once the writer has opened it to edit in place; the original then shows as a struck widget.
export const PROPOSAL_QUOTE = 'proposalQuote';
export const PROPOSAL_ADOPTED = 'proposalAdopted';
const isProposalMark = name => name === PROPOSAL_QUOTE || name === PROPOSAL_ADOPTED;

const idAttribute = () => ({ id: { default: null, parseHTML: element => element.getAttribute('data-proposal-id'), renderHTML: attributes => ({ 'data-proposal-id': attributes.id }) } });
// parseHTML lets ProseMirror read its own DOM back (an IME commit, a spellcheck replacement) without losing the mark.
export const ProposalQuote = Mark.create({
  name: PROPOSAL_QUOTE,
  inclusive: false,
  addAttributes: idAttribute,
  parseHTML: () => [{ tag: 'span[data-proposal-quote][data-proposal-id]' }],
  renderHTML: ({ HTMLAttributes }) => ['span', mergeAttributes(HTMLAttributes, { 'data-proposal-quote': '', class: 'suggestion-deleted' }), 0],
});
// Inclusive, so retyping the whole proposal or adding to its end keeps the words inside it.
export const ProposalAdopted = Mark.create({
  name: PROPOSAL_ADOPTED,
  inclusive: true,
  addAttributes: idAttribute,
  parseHTML: () => [{ tag: 'span[data-proposal-adopted][data-proposal-id]' }],
  renderHTML: ({ HTMLAttributes }) => ['span', mergeAttributes(HTMLAttributes, { 'data-proposal-adopted': '', class: 'suggestion-inserted' }), 0],
});

export const suggestionKey = new PluginKey('inlineSuggestions');
const EMPTY = { records: new Map(), detached: new Set(), items: [], decorations: DecorationSet.empty };
const RECORD_FIELDS = ['id', 'origin', 'request', 'base_revision', 'quote', 'replacement', 'rationale', 'author', 'created_at', 'judgments'];
const toRecord = item => Object.fromEntries(RECORD_FIELDS.filter(field => item[field] !== undefined).map(field => [field, item[field]]));
const validRecord = item => item && typeof item.id === 'string' && item.id.trim() !== '' && typeof item.quote === 'string' && item.quote.length > 0 && typeof item.replacement === 'string';
const validSaved = item => validRecord(item) && (item.status === 'pending' || item.status === 'invalid' || (item.status === 'adopted' && typeof item.current === 'string' && item.current.length > 0));
const overlaps = (a, b) => a.from < b.to && a.to > b.from;

// What each proposal is right now, read from the marks: one pass over the text, in the order proposals were made.
function derive(doc, records, detached) {
  const found = new Map();
  doc.descendants((node, pos) => {
    if (!node.isText) return true;
    for (const mark of node.marks) {
      if (!isProposalMark(mark.type.name) || !records.has(mark.attrs.id)) continue;
      const kind = mark.type.name === PROPOSAL_QUOTE ? 'quote' : 'adopted';
      const entry = found.get(mark.attrs.id) ?? {};
      const span = entry[kind] ??= { from: pos, to: pos, broken: false, formatted: false };
      if (span.to !== pos) span.broken = true;
      span.to = pos + node.nodeSize;
      if (node.marks.length > 1) span.formatted = true;
      found.set(mark.attrs.id, entry);
    }
    return false;
  });
  const items = [];
  for (const record of records.values()) {
    const entry = found.get(record.id);
    if (entry?.adopted) {
      const { from, to, formatted } = entry.adopted;
      const current = doc.textBetween(from, to, '\n');
      items.push({ ...record, status: 'adopted', from, to, current, touched: formatted || current !== record.replacement });
    } else if (entry?.quote) {
      const { from, to, broken, formatted } = entry.quote;
      // Words with formatting can still be taken or left, as before; only plain ones open, since the writer's text
      // replaces them and a reject has to write them back as they were.
      if (!broken && doc.textBetween(from, to, '\n') === record.quote) items.push({ ...record, status: 'pending', from, to, ...(formatted && { formatted: true }) });
      else items.push({ ...record, status: 'invalid', from, to });
    } else if (detached.has(record.id)) items.push({ ...record, status: 'invalid', from: 0, to: 0, detached: true });
  }
  return items;
}

const sameItems = (a, b) => a.length === b.length && a.every((item, index) => { const other = b[index]; return item.id === other.id && item.status === other.status && item.from === other.from && item.to === other.to && item.current === other.current && item.touched === other.touched && item.formatted === other.formatted && item.replacement === other.replacement; });

function widget(text, className, id) {
  const node = document.createElement('span');
  node.className = className;
  node.dataset.proposalWidget = id;
  node.textContent = text;
  return node;
}

// Where in the yellow words the pointer landed, as a character offset: the nearer edge of the character under it, or of
// the nearest one on that line. Measured, because the browser's own caret lookup skips text it cannot edit.
function pointerOffset(node, event) {
  const text = node.firstChild;
  if (!text || text.nodeType !== 3) return node.textContent.length;
  const range = node.ownerDocument.createRange();
  let best = text.length, distance = Infinity;
  for (let index = 0; index < text.length; index++) {
    range.setStart(text, index); range.setEnd(text, index + 1);
    for (const rect of range.getClientRects()) {
      if (event.clientY < rect.top || event.clientY > rect.bottom) continue;
      if (event.clientX >= rect.left && event.clientX <= rect.right) return event.clientX < (rect.left + rect.right) / 2 ? index : index + 1;
      const gap = Math.min(Math.abs(event.clientX - rect.left), Math.abs(event.clientX - rect.right));
      if (gap < distance) { distance = gap; best = event.clientX < rect.left ? index : index + 1; }
    }
  }
  return best;
}

// The word around `offset`, as [start, end] in `text`; Japanese words come from the platform's segmenter.
function wordAt(text, offset) {
  if (!text) return null;
  const segments = [...new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text)];
  const hit = segments.find(entry => offset >= entry.index && offset < entry.index + entry.segment.length) ?? segments.at(-1);
  return [hit.index, hit.index + hit.segment.length];
}

function decorate(doc, items, open) {
  const decorations = [];
  for (const item of items) {
    if (item.status === 'pending' && item.replacement) decorations.push(Decoration.widget(item.to, view => {
      const node = widget(item.replacement, 'suggestion-inserted', item.id);
      node.dataset.suggestion = item.id;
      node.addEventListener('mousedown', event => open(view, item.id, node, event));
      return node;
    }, { side: 1, marks: [], key: `pending-${item.id}-${item.replacement}`, stopEvent: event => event.type === 'mousedown' }));
    if (item.status === 'adopted') decorations.push(Decoration.widget(item.from, () => widget(item.quote, 'suggestion-deleted', item.id), { side: -1, marks: [], key: `adopted-${item.id}-${item.quote}`, ignoreSelection: true }));
  }
  return DecorationSet.create(doc, decorations);
}

const otherMarks = marks => marks.filter(mark => !isProposalMark(mark.type.name));
// An opened proposal is about plain words (only those open), so its sides are written as plain text, with at most the
// proposal's own mark.
function writeOver(tr, from, to, text, mark) {
  return text ? tr.replaceWith(from, to, tr.doc.type.schema.text(text, mark ? [mark] : [])) : tr.delete(from, to);
}
const textOnly = (doc, from, to, plain = false) => { let ok = true; doc.nodesBetween(from, to, node => { if (node.isInline && (!node.isText || plain && node.marks.length)) ok = false; }); return ok; };

function stripFragment(fragment) {
  const children = [];
  fragment.forEach(node => children.push(node.isText ? node.mark(otherMarks(node.marks)) : node.copy(stripFragment(node.content))));
  return Fragment.fromArray(children);
}
/** A pasted or copied slice never carries a proposal: its marks are dropped, the words stay. */
export const stripSlice = slice => new Slice(stripFragment(slice.content), slice.openStart, slice.openEnd);

/** Inline JSON content without proposal marks, for writing a span as Markdown. */
export function stripProposalMarks(content) {
  return (content ?? []).map(node => {
    const next = { ...node };
    if (Array.isArray(node.marks)) { const marks = node.marks.filter(mark => !isProposalMark(mark.type)); if (marks.length) next.marks = marks; else delete next.marks; }
    if (Array.isArray(node.content)) next.content = stripProposalMarks(node.content);
    return next;
  });
}

const VIEW_ONLY = 'view';
/** A transaction that only swaps how a proposal is shown (opened, or closed again untouched): the file does not change. */
export const isViewOnly = transaction => transaction.getMeta(suggestionKey)?.[VIEW_ONLY] === true;

/**
 * The proposals plugin. `canOpen(view)` says whether a click on the yellow words may open them for editing right now
 * (not read-only, finished, waiting on ⌘K or a review, or composing).
 */
export function createSuggestionPlugin({ canOpen = () => true } = {}) {
  let current = null;
  const open = (view, id, node, event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    if (!view.editable || view.composing || !canOpen(view)) return;
    const editor = { get state() { return view.state; }, view };
    const offset = pointerOffset(node, event);
    if (!openSuggestion(editor, id, offset)) return;
    view.focus();
    // A press that turns into a drag selects from where it started, now in real text.
    const anchor = view.state.selection.anchor;
    const move = drag => {
      if (!(drag.buttons & 1)) return stop();
      const head = view.posAtCoords({ left: drag.clientX, top: drag.clientY });
      const size = view.state.doc.content.size;
      if (head) view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, Math.min(anchor, size), Math.min(head.pos, size))));
    };
    const stop = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', stop); };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', stop);
    // The first press opened the words, so the second of a double-click lands in text the browser did not see pressed
    // twice; the word is selected here instead.
    const double = () => {
      forget();
      const item = suggestionsIn(view.state).find(entry => entry.id === id && entry.status === 'adopted');
      const word = item && wordAt(item.current, anchor - item.from);
      if (word) view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, item.from + word[0], item.from + word[1])));
    };
    const forget = () => { clearTimeout(timer); window.removeEventListener('dblclick', double, true); };
    const timer = setTimeout(forget, 800);
    window.addEventListener('dblclick', double, true);
  };
  return new Plugin({
    key: suggestionKey,
    view(view) { current = view; return { destroy() { if (current === view) current = null; } }; },
    state: {
      init: () => EMPTY,
      apply(tr, previous, _old, next) {
        const meta = tr.getMeta(suggestionKey);
        let { records, detached } = previous;
        if (meta?.reset) {
          records = new Map([...(meta.reset.keep ? records : []), ...meta.reset.records.map(record => [record.id, record])]);
          detached = new Set(meta.reset.detached);
        }
        if (meta?.add) records = new Map(records).set(meta.add.id, meta.add);
        if (meta?.drop) { detached = new Set(detached); detached.delete(meta.drop); }
        if (!tr.docChanged && records === previous.records && detached === previous.detached) return previous;
        const derived = records.size ? derive(next.doc, records, detached) : [];
        const items = sameItems(previous.items, derived) ? previous.items : derived;
        // Built again rather than mapped: mapping drops a widget at a paragraph's start when the paragraph's attributes change.
        return { records, detached, items, decorations: items === previous.items && !tr.docChanged ? previous.decorations : decorate(next.doc, items, open) };
      },
    },
    // An opened proposal the writer left without typing closes again, so a look never becomes an edit.
    appendTransaction(_transactions, _old, state) {
      if (current?.composing) return null;
      const { from, to } = state.selection;
      const leaving = suggestionsIn(state).filter(item => item.status === 'adopted' && !item.touched && (to < item.from || from > item.to)).sort((a, b) => b.from - a.from);
      if (!leaving.length) return null;
      const tr = state.tr;
      for (const item of leaving) writeOver(tr, item.from, item.to, item.quote, state.schema.marks[PROPOSAL_QUOTE].create({ id: item.id }));
      return tr.setMeta(suggestionKey, { [VIEW_ONLY]: true }).setMeta('addToHistory', false);
    },
    props: {
      decorations: state => suggestionKey.getState(state)?.decorations ?? DecorationSet.empty,
      transformPasted: stripSlice,
      transformCopied: stripSlice,
    },
  });
}

export const inlineSuggestionPlugin = createSuggestionPlugin();

/** Every proposal of this session that still shows: pending, opened (`adopted`) or `invalid`. Accepted and rejected ones are gone. */
export const suggestionsIn = state => suggestionKey.getState(state)?.items ?? [];
export const suggestionsFor = editor => suggestionsIn(editor.state);
/** The opened proposal the selection sits in, if any. */
export const adoptedAtSelection = state => { const { from, to } = state.selection; return suggestionsIn(state).find(item => item.status === 'adopted' && from >= item.from && to <= item.to) ?? null; };

const markType = (state, name) => state.schema.marks[name];

export function addSuggestion(editor, suggestion) {
  const { state } = editor;
  const { from, to } = suggestion ?? {};
  const known = suggestionKey.getState(state)?.records ?? EMPTY.records;
  if (!validRecord(suggestion) || !Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to <= from || to > state.doc.content.size || known.has(suggestion.id) || state.doc.textBetween(from, to, '\n') !== suggestion.quote) throw new TypeError('Invalid suggestion');
  if (suggestionsIn(state).some(item => !item.detached && overlaps(item, { from, to }))) throw new TypeError('Overlapping suggestion');
  if (!textOnly(state.doc, from, to)) throw new TypeError('Invalid suggestion');
  const record = toRecord(suggestion);
  editor.view.dispatch(state.tr.addMark(from, to, markType(state, PROPOSAL_QUOTE).create({ id: record.id })).setMeta(suggestionKey, { add: record }).setMeta('addToHistory', false));
}

// A decision is one undo step of its own: kept apart from the typing just before and after it.
function decide(editor, tr) {
  editor.view.dispatch(closeHistory(tr));
  editor.view.dispatch(closeHistory(editor.state.tr));
  return true;
}
const find = (editor, id) => suggestionsFor(editor).find(item => item.id === id);

/** Pending: the proposal's words replace the original. Opened: the writer's words stay as they are. */
export function acceptSuggestion(editor, id) {
  const item = find(editor, id);
  if (item?.status === 'pending') {
    // The proposal's words take the formatting the original starts with, as typing over it would.
    const { doc } = editor.state;
    const marks = otherMarks(doc.resolve(item.from).marksAcross(doc.resolve(item.to)) ?? []);
    return decide(editor, item.replacement ? editor.state.tr.replaceWith(item.from, item.to, doc.type.schema.text(item.replacement, marks)) : editor.state.tr.delete(item.from, item.to));
  }
  if (item?.status === 'adopted') return decide(editor, editor.state.tr.removeMark(item.from, item.to, markType(editor.state, PROPOSAL_ADOPTED)));
  return false;
}

/** Pending or invalid: the original stays. Opened: the original comes back, edits and all undone in one step. */
export function rejectSuggestion(editor, id) {
  const item = find(editor, id);
  if (!item) return false;
  if (item.detached) { editor.view.dispatch(editor.state.tr.setMeta(suggestionKey, { drop: id })); return true; }
  if (item.status === 'adopted') return decide(editor, writeOver(editor.state.tr, item.from, item.to, item.quote));
  return decide(editor, editor.state.tr.removeMark(item.from, item.to, markType(editor.state, PROPOSAL_QUOTE)));
}

/** An opened proposal back to the agent's words, still open, with the caret at their end. */
export function resetSuggestion(editor, id) {
  const item = find(editor, id);
  if (item?.status !== 'adopted' || !item.touched) return false;
  const tr = writeOver(editor.state.tr, item.from, item.to, item.replacement, markType(editor.state, PROPOSAL_ADOPTED).create({ id }));
  return decide(editor, tr.setSelection(TextSelection.create(tr.doc, item.from + item.replacement.length)));
}

/** Opens a pending proposal: its words become real text in place of the original, with the caret `offset` characters in. */
export function openSuggestion(editor, id, offset = Infinity) {
  const item = find(editor, id);
  if (item?.status !== 'pending' || item.formatted || !item.replacement) return false;
  const mark = markType(editor.state, PROPOSAL_ADOPTED).create({ id });
  const tr = writeOver(editor.state.tr, item.from, item.to, item.replacement, mark);
  const caret = item.from + Math.max(0, Math.min(item.replacement.length, Number.isFinite(offset) ? offset : item.replacement.length));
  tr.setSelection(TextSelection.create(tr.doc, caret)).setStoredMarks([mark]);
  editor.view.dispatch(tr.setMeta(suggestionKey, { [VIEW_ONLY]: true }).setMeta('addToHistory', false));
  return true;
}

/**
 * The document as the file sees it: proposal marks gone, and a proposal opened but not typed in read as its original.
 * A look at the yellow words therefore never reaches Markdown, a save, or the changed-paragraph marks.
 */
export function proposalFreeDoc(state) {
  const items = suggestionsIn(state).filter(item => !item.detached);
  if (!items.length) return state.doc;
  const tr = state.tr;
  for (const item of items.filter(item => item.status === 'adopted' && !item.touched).sort((a, b) => b.from - a.from)) writeOver(tr, item.from, item.to, item.quote);
  tr.removeMark(0, tr.doc.content.size, markType(state, PROPOSAL_QUOTE)).removeMark(0, tr.doc.content.size, markType(state, PROPOSAL_ADOPTED));
  return tr.doc;
}

export function locateQuote(doc, quote, occurrence) {
  if (typeof quote !== 'string' || quote.length === 0 || occurrence !== undefined && (!Number.isInteger(occurrence) || occurrence < 1)) return null;
  const text = [], positions = [];
  let previousParent = null;
  doc.descendants((node, pos, parent) => {
    if (node.isText) {
      if (previousParent && parent !== previousParent) { text.push('\n'); positions.push(null); }
      const value = node.text ?? '';
      text.push(value);
      for (let index = 0; index < value.length; index++) positions.push(pos + index);
      previousParent = parent;
    } else if (node.isInline) {
      text.push('\u0000');
      positions.push(null);
      previousParent = null;
    }
  });
  const joined = text.join('');
  const found = [];
  let offset = 0;
  while ((offset = joined.indexOf(quote, offset)) !== -1) {
    const from = positions[offset], last = positions[offset + quote.length - 1];
    if (Number.isInteger(from) && Number.isInteger(last)) {
      const range = { from, to: last + 1 };
      if (doc.textBetween(range.from, range.to, '\n') === quote) found.push(range);
    }
    offset += 1;
  }
  return occurrence === undefined ? (found.length === 1 ? found[0] : null) : found[occurrence - 1] ?? null;
}

/**
 * The sidecar (`suggestions.json`): pending and invalid proposals as before, an opened proposal the writer typed in as
 * `status: 'adopted'` with its words in `current`. An opened proposal not typed in is written as still pending.
 */
export function serializeSuggestions(state) {
  return suggestionsIn(state).map(item => {
    const edited = item.status === 'adopted' && item.touched;
    const status = item.status === 'adopted' ? (edited ? 'adopted' : 'pending') : item.status;
    const occurrence = state.doc.textBetween(0, item.from, '\n').split(edited ? item.current : item.quote).length;
    const { id, origin, request, base_revision, quote, replacement, rationale, author, created_at, judgments } = item;
    return { id, origin, request, base_revision, quote, occurrence, replacement, ...(edited ? { current: item.current } : {}), rationale, author, status, created_at, ...(judgments ? { judgments } : {}) };
  });
}

/**
 * Puts saved proposals back on the text, outside the undo history: a pending one on its `quote`, an opened one on its
 * `current` words. One that can't be found exactly once shows as invalid. `keep` holds on to this session's earlier
 * proposals (after the whole text was replaced), so an undo past the replacement still finds them.
 */
export function restoreSuggestions(editor, saved, { keep = false } = {}) {
  const tr = editor.state.tr;
  const records = [], detached = [], taken = [];
  for (const item of Array.isArray(saved) ? saved.filter(validSaved) : []) {
    if (records.some(record => record.id === item.id)) continue;
    records.push(toRecord(item));
    const adopted = item.status === 'adopted';
    const range = item.status === 'invalid' ? null : locateQuote(tr.doc, adopted ? item.current : item.quote);
    if (!range || taken.some(other => overlaps(other, range)) || !textOnly(tr.doc, range.from, range.to, adopted)) { detached.push(item.id); continue; }
    taken.push(range);
    tr.addMark(range.from, range.to, markType(editor.state, adopted ? PROPOSAL_ADOPTED : PROPOSAL_QUOTE).create({ id: item.id }));
  }
  editor.view.dispatch(tr.setMeta(suggestionKey, { reset: { records, detached, keep } }).setMeta('addToHistory', false));
  return suggestionsFor(editor);
}
