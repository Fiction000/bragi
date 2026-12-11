import { Mark, mergeAttributes } from '@tiptap/core';
import { Fragment, Slice } from '@tiptap/pm/model';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { closeHistory, isHistoryTransaction, undoNoScroll } from '@tiptap/pm/history';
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
const EMPTY = { records: new Map(), detached: new Set(), resolved: new Set(), undone: new Set(), fresh: null, items: [], decorations: DecorationSet.empty };
// `source: 'store_proposal'` marks an agent proposal kept in the sidecar store; the server resolves it there, never in the sidecar file.
const RECORD_FIELDS = ['id', 'origin', 'request', 'base_revision', 'quote', 'replacement', 'rationale', 'author', 'created_at', 'judgments', 'source', 'category', 'author_agent'];
const toRecord = item => Object.fromEntries(RECORD_FIELDS.filter(field => item[field] !== undefined).map(field => [field, item[field]]));
const validRecord = item => item && typeof item.id === 'string' && item.id.trim() !== '' && typeof item.quote === 'string' && item.quote.length > 0 && typeof item.replacement === 'string';
const validSaved = item => validRecord(item) && (item.status === 'pending' || item.status === 'invalid' || (item.status === 'adopted' && typeof item.current === 'string' && item.current.length > 0));
const overlaps = (a, b) => a.from < b.to && a.to > b.from;

// Where each proposal's marks are: one pass over the text. `runs` are the stretches of text the mark covers without a
// gap; a mark in more than one (words dropped or pasted into it, a paragraph put between) no longer marks one span.
function scan(doc, records) {
  const found = new Map();
  doc.descendants((node, pos) => {
    if (!node.isText) return true;
    for (const mark of node.marks) {
      if (!isProposalMark(mark.type.name) || !records.has(mark.attrs.id)) continue;
      const kind = mark.type.name === PROPOSAL_QUOTE ? 'quote' : 'adopted';
      const entry = found.get(mark.attrs.id) ?? {};
      const span = entry[kind] ??= { from: pos, to: pos, runs: [], formatted: false };
      if (!span.runs.length || span.to !== pos) span.runs.push({ from: pos, to: pos });
      span.to = span.runs.at(-1).to = pos + node.nodeSize;
      if (node.marks.length > 1) span.formatted = true;
      found.set(mark.attrs.id, entry);
    }
    return false;
  });
  return found;
}

// What each proposal is right now, read from its marks, in the order proposals were made. A proposal whose mark is
// gone without a decision (the writer deleted its words) shows as invalid, like one the sidecar could not place.
function derive(doc, records, detached, resolved, found) {
  const items = [];
  for (const record of records.values()) {
    const entry = found.get(record.id);
    const runs = (entry?.adopted ?? entry?.quote)?.runs;
    // Its mark in pieces with other text between: no one span to take, write back or reset, so it is no longer usable,
    // and only its pieces count as its words (leaving it removes the mark from them and nothing else).
    if (runs?.length > 1) items.push({ ...record, status: 'invalid', from: 0, to: 0, detached: true, fragments: runs.map(({ from, to }) => ({ from, to })) });
    else if (entry?.adopted) {
      const { from, to, formatted } = entry.adopted;
      const current = doc.textBetween(from, to, '\n');
      // Anything but its own plain words in it (formatting) is an edit, so closing it never writes over that.
      items.push({ ...record, status: 'adopted', from, to, current, touched: formatted || !textOnly(doc, from, to) || current !== record.replacement });
    } else if (entry?.quote) {
      const { from, to, formatted } = entry.quote;
      // Words with formatting can still be taken or left, as before; only plain ones open, since the writer's text
      // replaces them and a reject has to write them back as they were.
      if (doc.textBetween(from, to, '\n') === record.quote) items.push({ ...record, status: 'pending', from, to, ...(formatted && { formatted: true }) });
      else items.push({ ...record, status: 'invalid', from, to });
    } else if (detached.has(record.id) || !resolved.has(record.id)) items.push({ ...record, status: 'invalid', from: 0, to: 0, detached: true });
  }
  return items;
}

// Whether any step of `tr` changes text or marks over from..to (edges included), followed through the steps before it.
function touches(tr, from, to) {
  for (let index = 0; index < tr.steps.length; index++) {
    const step = tr.steps[index];
    if (Number.isInteger(step.from) && step.from <= to && step.to >= from) return true;
    const map = tr.mapping.maps[index];
    from = map.map(from, -1); to = map.map(to, 1);
  }
  return false;
}

const sameItems = (a, b) => a.length === b.length && a.every((item, index) => { const other = b[index]; return item.id === other.id && item.status === other.status && item.from === other.from && item.to === other.to && item.current === other.current && item.touched === other.touched && item.formatted === other.formatted && item.detached === other.detached && item.replacement === other.replacement && sameRanges(item.fragments, other.fragments); });
const sameRanges = (a, b) => a === b || (a?.length === b?.length && a.every((range, index) => range.from === b[index].from && range.to === b[index].to));
/** The text a proposal's marks cover: its span, each piece of one in pieces, or nothing for one the text has lost. */
export const proposalRanges = item => item.fragments ?? (item.detached ? [] : [{ from: item.from, to: item.to }]);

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
  // One code point at a time, so the caret never lands between the two halves of a surrogate pair.
  for (let index = 0, size; index < text.length; index += size) {
    size = text.data.codePointAt(index) > 0xffff ? 2 : 1;
    range.setStart(text, index); range.setEnd(text, index + size);
    for (const rect of range.getClientRects()) {
      if (event.clientY < rect.top || event.clientY > rect.bottom) continue;
      if (event.clientX >= rect.left && event.clientX <= rect.right) return event.clientX < (rect.left + rect.right) / 2 ? index : index + size;
      const gap = Math.min(Math.abs(event.clientX - rect.left), Math.abs(event.clientX - rect.right));
      if (gap < distance) { distance = gap; best = event.clientX < rect.left ? index : index + size; }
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
      if (!item.formatted) node.dataset.openable = '';
      node.addEventListener('mousedown', event => open(view, item.id, node, event));
      return node;
    }, { side: 1, marks: [], key: `pending-${item.id}-${item.replacement}${item.formatted ? '-formatted' : ''}`, stopEvent: event => event.type === 'mousedown' }));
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
const textOnly = (doc, from, to) => { let ok = true; doc.nodesBetween(from, to, node => { if (node.isInline && !node.isText) ok = false; }); return ok; };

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
  // The window listeners an open left behind (a drag, a double-click), dropped when the view goes.
  const listening = new Map();
  const open = (view, id, node, event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    if (!view.editable || view.composing || !canOpen(view)) return;
    const editor = { get state() { return view.state; }, view };
    const offset = pointerOffset(node, event);
    const editorDocTop = view.dom.getBoundingClientRect().top + window.scrollY;
    if (!openSuggestion(editor, id, offset)) return;
    view.focus();
    // A press that turns into a drag selects from where it started, now in real text.
    const anchor = view.state.selection.anchor;
    const press = { x: event.clientX, y: event.clientY };
    const move = drag => {
      if (view.isDestroyed || !(drag.buttons & 1)) return stop();
      // Opening a proposal updates the list above the editor, which can shift the document down mid-drag;
      // measure that shift in document coordinates so user scrolling still moves the drag target normally.
      const shiftY = view.dom.getBoundingClientRect().top + window.scrollY - editorDocTop;
      const head = view.posAtCoords({ left: drag.clientX, top: drag.clientY + shiftY });
      const size = view.state.doc.content.size;
      if (head) view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, Math.min(anchor, size), Math.min(head.pos, size))));
    };
    const stop = () => { listening.delete(stop); window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', stop); };
    listening.set(stop, view);
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', stop);
    // The first press opened the words, so the second of a double-click lands in text the browser did not see pressed
    // twice; the word is selected here instead.
    const double = event => {
      forget();
      if (view.isDestroyed) return;
      // Only the second press of this double-click: in this editor, where the first press opened the words, with the
      // caret still in them. Its target is the editor itself (the pressed widget is gone) and the element under the
      // pointer can be too, so the press's own spot is what ties it to these words.
      if (!(event.target instanceof Node) || !view.dom.contains(event.target)) return;
      if (Math.abs(event.clientX - press.x) > 4 || Math.abs(event.clientY - press.y) > 4) return;
      const item = suggestionsIn(view.state).find(entry => entry.id === id && entry.status === 'adopted');
      const { from, to } = view.state.selection;
      if (!item || from < item.from || to > item.to) return;
      const word = wordAt(item.current, anchor - item.from);
      if (word) view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, item.from + word[0], item.from + word[1])));
    };
    const forget = () => { listening.delete(forget); clearTimeout(timer); window.removeEventListener('dblclick', double, true); };
    listening.set(forget, view);
    const timer = setTimeout(forget, 800);
    window.addEventListener('dblclick', double, true);
  };
  return new Plugin({
    key: suggestionKey,
    view(view) { current = view; return { destroy() { if (current === view) current = null; for (const [release, owner] of [...listening]) if (owner === view) release(); } }; },
    state: {
      init: () => EMPTY,
      apply(tr, previous, _old, next) {
        const meta = tr.getMeta(suggestionKey);
        let { records, detached, resolved, undone, fresh } = previous;
        if (meta?.reset) {
          const saved = new Set(meta.reset.records.map(record => record.id));
          records = new Map([...(meta.reset.keep ? records : []), ...meta.reset.records.map(record => [record.id, record])]);
          detached = new Set(meta.reset.detached);
          resolved = new Set(meta.reset.keep ? [...resolved].filter(id => !saved.has(id)) : []);
          undone = new Set(meta.reset.keep ? [...undone].filter(id => !saved.has(id)) : []);
          if (!meta.reset.keep || saved.has(fresh)) fresh = null;
        }
        if (meta?.add) records = new Map(records).set(meta.add.id, meta.add);
        // Taken or left: the mark goes away on purpose, so the proposal leaves the list instead of showing as invalid.
        const decided = meta?.drop ?? meta?.resolve;
        if (decided) resolved = new Set(resolved).add(decided);
        if (meta?.drop) { detached = new Set(detached); detached.delete(meta.drop); }
        if (meta?.open) fresh = meta.open;
        if (!tr.docChanged && records === previous.records && detached === previous.detached && resolved === previous.resolved && fresh === previous.fresh) return previous;
        const found = records.size ? scan(next.doc, records) : new Map();
        const replay = isHistoryTransaction(tr);
        const recorded = tr.docChanged && tr.getMeta('addToHistory') !== false;
        // A new edit empties the redo stack, so no undone decision can come back by redo.
        if (recorded && !replay && undone.size) undone = new Set();
        if (tr.docChanged) {
          for (const id of records.keys()) {
            const marked = found.has(id);
            if (marked && id !== decided && (resolved.has(id) || detached.has(id))) {
              // An undo brought a decided proposal back: it is undecided again, and a redo of the decision resolves it again.
              if (resolved.has(id)) { resolved = new Set(resolved); resolved.delete(id); if (replay) undone = new Set(undone).add(id); }
              if (detached.has(id)) { detached = new Set(detached); detached.delete(id); }
            } else if (!marked && replay && undone.has(id)) {
              resolved = new Set(resolved).add(id);
              undone = new Set(undone); undone.delete(id);
            }
          }
        }
        // A look stays fresh while its open is the last step in the undo history: any recorded step after it (typing
        // anywhere, an undo or redo) ends that, and so does an unrecorded one that changes the opened words.
        if (fresh && tr.docChanged && meta?.open !== fresh) {
          const span = previous.items.find(item => item.id === fresh && item.status === 'adopted');
          if (recorded || !span || touches(tr, span.from, span.to)) fresh = null;
        }
        if (fresh && !found.get(fresh)?.adopted) fresh = null;
        const derived = records.size ? derive(next.doc, records, detached, resolved, found) : [];
        const items = sameItems(previous.items, derived) ? previous.items : derived;
        // Built again rather than mapped: mapping drops a widget at a paragraph's start when the paragraph's attributes change.
        return { records, detached, resolved, undone, fresh, items, decorations: items === previous.items && !tr.docChanged ? previous.decorations : decorate(next.doc, items, open) };
      },
    },
    // An opened proposal the writer left without typing closes again, so a look never becomes an edit. It closes by
    // undoing its own open, which is still the last step in the history (see `fresh`), so no other step is moved. Words
    // typed back to the proposal, reset to it or reached by an undo or redo stay open, and the file still gets the
    // original for them, since untouched opened words are read as it.
    appendTransaction(_transactions, _old, state) {
      if (current?.composing) return null;
      const { from, to } = state.selection;
      const item = freshLook(state);
      return item && (to < item.from || from > item.to) ? closeLook(state) : null;
    },
    props: {
      // Typed text takes the marks of the text where the selection starts. Typing over a selection in the proposal's
      // paragraph that holds it from its start (or from before it) replaces the proposal's words, so the typed words stay
      // in it. A selection beyond that paragraph (⌘A, several paragraphs) replaces more than the proposal: not an edit of it.
      handleTextInput(view, from, to, text, deflt) {
        if (from === to || !text) return false;
        const item = suggestionsIn(view.state).find(entry => entry.status === 'adopted' && from <= entry.from && entry.from < to);
        if (!item) return false;
        const $item = view.state.doc.resolve(item.from);
        if (from < $item.start() || to > $item.end()) return false;
        const tr = deflt ? deflt() : view.state.tr.insertText(text, from, to);
        // Where the text went: it ends at the caret the insert leaves. If it is not there, it is left unmarked.
        const end = tr.selection.from, start = end - text.length;
        if (start >= 0 && tr.doc.textBetween(start, end) === text) tr.addMark(start, end, markType(view.state, PROPOSAL_ADOPTED).create({ id: item.id }));
        view.dispatch(tr);
        return true;
      },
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
  if (suggestionsIn(state).some(item => proposalRanges(item).some(range => overlaps(range, { from, to })))) throw new TypeError('Overlapping suggestion');
  if (!textOnly(state.doc, from, to)) throw new TypeError('Invalid suggestion');
  const record = toRecord(suggestion);
  editor.view.dispatch(state.tr.addMark(from, to, markType(state, PROPOSAL_QUOTE).create({ id: record.id })).setMeta(suggestionKey, { add: record }).setMeta('addToHistory', false));
}

// A decision is one undo step of its own: kept apart from the typing just before and after it. closeHistory on the
// decision starts a new group for it, and the empty one after it keeps the next typing out of that group.
function decide(editor, tr, id) {
  editor.view.dispatch(closeHistory(id ? tr.setMeta(suggestionKey, { resolve: id }) : tr));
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
    return decide(editor, item.replacement ? editor.state.tr.replaceWith(item.from, item.to, doc.type.schema.text(item.replacement, marks)) : editor.state.tr.delete(item.from, item.to), id);
  }
  if (item?.status === 'adopted') return decide(editor, editor.state.tr.removeMark(item.from, item.to, markType(editor.state, PROPOSAL_ADOPTED)), id);
  return false;
}

/** Pending or invalid: the original stays. Opened: the original comes back, edits and all undone in one step. */
export function rejectSuggestion(editor, id) {
  const item = find(editor, id);
  if (!item) return false;
  if (item.fragments) {
    // Only the mark goes, piece by piece: whatever lies between the pieces is not the proposal's to remove.
    const tr = editor.state.tr;
    for (const { from, to } of item.fragments) tr.removeMark(from, to, markType(editor.state, PROPOSAL_QUOTE).create({ id })).removeMark(from, to, markType(editor.state, PROPOSAL_ADOPTED).create({ id }));
    return decide(editor, tr, id);
  }
  if (item.detached) { editor.view.dispatch(editor.state.tr.setMeta(suggestionKey, { drop: id })); return true; }
  if (item.status === 'adopted') return decide(editor, writeOver(editor.state.tr, item.from, item.to, item.quote), id);
  return decide(editor, editor.state.tr.removeMark(item.from, item.to, markType(editor.state, PROPOSAL_QUOTE)), id);
}

/** An opened proposal back to the agent's words, still open, with the caret at their end. */
export function resetSuggestion(editor, id) {
  const item = find(editor, id);
  if (item?.status !== 'adopted' || !item.touched) return false;
  const tr = writeOver(editor.state.tr, item.from, item.to, item.replacement, markType(editor.state, PROPOSAL_ADOPTED).create({ id }));
  return decide(editor, tr.setSelection(TextSelection.create(tr.doc, item.from + item.replacement.length)), null);
}

/**
 * Opens a pending proposal: its words become real text in place of the original, with the caret `offset` characters in.
 * The open is an undo step of its own, so the history never has to be mapped around it; a look elsewhere that is still
 * untouched closes first.
 */
export function openSuggestion(editor, id, offset = Infinity) {
  let item = find(editor, id);
  if (item?.status !== 'pending' || item.formatted || !item.replacement) return false;
  const look = freshLook(editor.state);
  if (look && look.id !== id) {
    const closing = closeLook(editor.state);
    if (closing) editor.view.dispatch(closing);
    item = find(editor, id);
    if (item?.status !== 'pending') return false;
  }
  const mark = markType(editor.state, PROPOSAL_ADOPTED).create({ id });
  const tr = writeOver(editor.state.tr, item.from, item.to, item.replacement, mark);
  const caret = item.from + Math.max(0, Math.min(item.replacement.length, Number.isFinite(offset) ? offset : item.replacement.length));
  tr.setSelection(TextSelection.create(tr.doc, caret)).setStoredMarks([mark]);
  editor.view.dispatch(closeHistory(tr.setMeta(suggestionKey, { [VIEW_ONLY]: true, open: id })));
  editor.view.dispatch(closeHistory(editor.state.tr));
  return true;
}

// The opened proposal whose open is the last undo step and which nothing has changed since: closing it is undoing that.
function freshLook(state) {
  const fresh = suggestionKey.getState(state)?.fresh;
  return fresh ? suggestionsIn(state).find(item => item.id === fresh && item.status === 'adopted' && !item.touched) ?? null : null;
}
// The undo of a fresh look, shown only: the caret (and any marks it carries) stays where the writer put it.
function closeLook(state) {
  let tr = null;
  undoNoScroll(state, undoing => { tr = undoing; });
  if (!tr) return null;
  tr.setSelection(state.selection.map(tr.doc, tr.mapping));
  if (state.storedMarks) tr.setStoredMarks(state.storedMarks);
  return tr.setMeta(suggestionKey, { [VIEW_ONLY]: true });
}

/**
 * The document as the file sees it: proposal marks gone, and a proposal opened but not typed in read as its original.
 * A look at the yellow words therefore never reaches Markdown, a save, or the changed-paragraph marks.
 */
export function proposalFreeDoc(state) { return proposalFree(state).doc; }
function proposalFree(state) {
  const tr = state.tr;
  const items = suggestionsIn(state).filter(item => !item.detached);
  if (!items.length) return tr;
  for (const item of items.filter(item => item.status === 'adopted' && !item.touched).sort((a, b) => b.from - a.from)) writeOver(tr, item.from, item.to, item.quote);
  return tr.removeMark(0, tr.doc.content.size, markType(state, PROPOSAL_QUOTE)).removeMark(0, tr.doc.content.size, markType(state, PROPOSAL_ADOPTED));
}

export function locateQuote(doc, quote, occurrence) {
  if (typeof quote !== 'string' || quote.length === 0 || occurrence !== undefined && (!Number.isInteger(occurrence) || occurrence < 1)) return null;
  const found = matches(doc, quote);
  return occurrence === undefined ? (found.length === 1 ? found[0] : null) : found[occurrence - 1] ?? null;
}

// Every exact match of `quote` in the document's words, overlapping ones too, in order.
function matches(doc, quote) {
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
  return found;
}

/**
 * The sidecar (`suggestions.json`): pending and invalid proposals as before, an opened proposal the writer typed in as
 * `status: 'adopted'` with its words in `current`. An opened proposal not typed in is written as still pending.
 */
export function serializeSuggestions(state) {
  // The occurrence counts in the text the file gets, which is what `restoreSuggestions` searches after a reload.
  const free = proposalFree(state);
  return suggestionsIn(state).map(item => {
    const edited = item.status === 'adopted' && item.touched;
    const status = item.status === 'adopted' ? (edited ? 'adopted' : 'pending') : item.status;
    const at = free.mapping.map(item.from, -1);
    const occurrence = 1 + matches(free.doc, edited ? item.current : item.quote).filter(range => range.from < at).length;
    const { id, origin, request, base_revision, quote, replacement, rationale, author, created_at, judgments, source } = item;
    return { id, origin, request, base_revision, quote, occurrence, replacement, ...(edited ? { current: item.current } : {}), rationale, author, status, created_at, ...(judgments ? { judgments } : {}), ...(source ? { source } : {}) };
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
    const words = adopted ? item.current : item.quote;
    // The saved occurrence picks among repeated words; if that one is gone, another match is not it. Only a file from
    // before occurrences were saved looks for the words alone, and needs them unique.
    const range = item.status === 'invalid' ? null : item.occurrence != null ? locateQuote(tr.doc, words, item.occurrence) : locateQuote(tr.doc, words);
    if (!range || taken.some(other => overlaps(other, range)) || !textOnly(tr.doc, range.from, range.to)) { detached.push(item.id); continue; }
    taken.push(range);
    tr.addMark(range.from, range.to, markType(editor.state, adopted ? PROPOSAL_ADOPTED : PROPOSAL_QUOTE).create({ id: item.id }));
  }
  // Putting marks back on words already there changes nothing the file holds: no update, no save, of its own.
  editor.view.dispatch(tr.setMeta(suggestionKey, { [VIEW_ONLY]: true, reset: { records, detached, keep } }).setMeta('addToHistory', false));
  return suggestionsFor(editor);
}
