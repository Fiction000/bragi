import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

export const suggestionKey = new PluginKey('inlineSuggestions');

const valid = suggestion => suggestion && typeof suggestion.id === 'string' && suggestion.id.trim().length > 0 && typeof suggestion.quote === 'string' && suggestion.quote.length > 0 && typeof suggestion.replacement === 'string' && Number.isInteger(suggestion.from) && Number.isInteger(suggestion.to) && suggestion.from >= 0 && suggestion.to > suggestion.from && ['pending', 'invalid', 'accepted', 'rejected'].includes(suggestion.status);

function overlaps(from, to, start, end) {
  return start === end ? start > from && start < to : start < to && end > from;
}

function changedRegion(transaction) {
  let region = null;
  for (const stepMap of transaction.mapping.maps) {
    if (region) region = { from: stepMap.map(region.from, -1), to: stepMap.map(region.to, 1) };
    stepMap.forEach((_oldStart, _oldEnd, newStart, newEnd) => { region = region ? { from: Math.min(region.from, newStart), to: Math.max(region.to, newEnd) } : { from: newStart, to: newEnd }; });
  }
  return region;
}

// Map a range so text inserted right at its edges is not absorbed, except for a step that replaces exactly
// this range (the accept itself, or its undo/redo), which re-covers the new text.
function mapResolvedRange(range, transaction) {
  let { from, to } = range;
  for (const stepMap of transaction.mapping.maps) {
    let exact = false;
    stepMap.forEach((oldStart, oldEnd) => { if (oldStart === from && oldEnd === to) exact = true; });
    if (exact) { from = stepMap.map(from, -1); to = stepMap.map(to, 1); }
    else { from = stepMap.map(from, 1); to = Math.max(from, stepMap.map(to, -1)); }
  }
  return { from, to };
}

// Undo/redo of an accept: history may merge adjacent replace steps, so if the exact mapping misses, look for the
// expected text only inside the changed region, and only when this suggestion's own range was part of that change.
function relocateThroughHistory(suggestion, transaction, expected) {
  const mapped = mapResolvedRange(suggestion, transaction);
  if (transaction.doc.textBetween(mapped.from, mapped.to, '\n') === expected) return mapped;
  const region = changedRegion(transaction);
  if (!region) return null;
  const loose = { from: transaction.mapping.map(suggestion.from, -1), to: transaction.mapping.map(suggestion.to, 1) };
  if (loose.from < region.from || loose.to > region.to) return null;
  return locateQuote(transaction.doc, expected, region);
}

function mapSuggestions(suggestions, transaction) {
  if (!transaction.docChanged) return suggestions;
  const history = transaction.getMeta('history$');
  return suggestions.map(suggestion => {
    if (history?.redo === false && suggestion.status === 'accepted') {
      const found = relocateThroughHistory(suggestion, transaction, suggestion.quote);
      if (found) return { ...suggestion, ...found, status: 'pending', historyPending: true };
    }
    if (history?.redo === true && suggestion.status === 'pending' && suggestion.historyPending) {
      const found = relocateThroughHistory(suggestion, transaction, suggestion.replacement);
      if (found) return { ...suggestion, ...found, status: 'accepted' };
    }
    if (suggestion.status === 'accepted' || suggestion.status === 'rejected') return { ...suggestion, ...mapResolvedRange(suggestion, transaction) };
    let from = suggestion.from, to = suggestion.to, invalid = suggestion.status === 'invalid';
    for (const stepMap of transaction.mapping.maps) {
      stepMap.forEach((oldStart, oldEnd) => { if (overlaps(from, to, oldStart, oldEnd)) invalid = true; });
      const mappedFrom = stepMap.mapResult(from, 1), mappedTo = stepMap.mapResult(to, -1);
      from = mappedFrom.pos; to = mappedTo.pos;
      if (mappedFrom.deletedAcross || mappedTo.deletedAcross || to <= from) invalid = true;
    }
    return { ...suggestion, from, to, status: invalid ? 'invalid' : 'pending', ...(history ? {} : { historyPending: false }) };
  });
}

function applySuggestionState(current, transaction) {
  const replacement = transaction.getMeta(suggestionKey);
  if (Array.isArray(replacement)) return replacement;
  if (replacement?.action === 'accepted' || replacement?.action === 'rejected') {
    const resolvedIds = new Set(replacement.ids ?? []);
    const ranges = replacement.ranges ?? {};
    return mapSuggestions(current, transaction).map(item => resolvedIds.has(item.id)
      ? { ...item, ...(ranges[item.id] ?? {}), status: replacement.action, historyPending: replacement.action === 'accepted' }
      : item);
  }
  return mapSuggestions(current, transaction);
}

function decorations(doc, suggestions) {
  const items = [];
  for (const suggestion of suggestions) {
    if (suggestion.status !== 'pending' || suggestion.to > doc.content.size || (suggestion.origin === 'review' && !suggestion.replacement)) continue;
    items.push(Decoration.inline(suggestion.from, suggestion.to, { class: 'suggestion-deleted', 'data-suggestion': suggestion.id }));
    if (suggestion.replacement) items.push(Decoration.widget(suggestion.to, () => {
      const node = document.createElement('span');
      node.className = 'suggestion-widget';
      const inserted = document.createElement('span');
      inserted.className = 'suggestion-inserted';
      inserted.dataset.suggestion = suggestion.id;
      inserted.textContent = suggestion.replacement;
      node.append(inserted);
      const accept = document.createElement('button');
      accept.type = 'button';
      accept.className = 'suggestion-accept-inline';
      accept.dataset.suggestionAccept = suggestion.id;
      accept.setAttribute('aria-label', '提案を採る');
      accept.textContent = '採る';
      node.append(accept);
      return node;
    }, { side: 1, key: `suggestion-${suggestion.id}` }));
  }
  return DecorationSet.create(doc, items);
}

export const inlineSuggestionPlugin = new Plugin({
  key: suggestionKey,
  state: {
    init: () => [],
    apply(transaction, current) {
      const replacement = transaction.getMeta(suggestionKey);
      if (Array.isArray(replacement)) return replacement;
      if (replacement?.action === 'rejected') return applySuggestionState(current, transaction);
      if (replacement?.action === 'accepted') return applySuggestionState(current, transaction);
      return mapSuggestions(current, transaction);
    },
  },
  props: {
    decorations(state) { return decorations(state.doc, suggestionKey.getState(state) ?? []); },
    handleDOMEvents: {
      compositionstart(view) { view.dom.dataset.suggestionComposing = 'true'; return false; },
      compositionend(view) { delete view.dom.dataset.suggestionComposing; return false; },
      click(view, event) {
        const target = event.target instanceof Element ? event.target.closest('[data-suggestion-accept]') : null;
        if (!target || !view.editable || view.composing || view.dom.dataset.suggestionComposing === 'true') return false;
        acceptSuggestion({ state: view.state, view }, target.getAttribute('data-suggestion-accept'));
        return true;
      },
    },
  },
});

export function addSuggestion(editor, suggestion) {
  if (!valid(suggestion) || suggestion.to > editor.state.doc.content.size || (suggestionKey.getState(editor.state) ?? []).some(item => item.id === suggestion.id)) throw new TypeError('Invalid suggestion');
  editor.view.dispatch(editor.state.tr.setMeta(suggestionKey, [...(suggestionKey.getState(editor.state) ?? []), suggestion]));
}

export function rejectSuggestion(editor, id) {
  if (!(suggestionKey.getState(editor.state) ?? []).some(item => item.id === id && ['pending', 'invalid'].includes(item.status))) return false;
  editor.view.dispatch(editor.state.tr.setMeta(suggestionKey, { ids: [id], action: 'rejected' }));
  return true;
}

export function acceptSuggestion(editor, id) {
  return acceptSuggestions(editor, [id]) === 1;
}

export function acceptSuggestions(editor, ids) {
  const current = suggestionKey.getState(editor.state) ?? [];
  const selected = [...new Set(ids)].map(id => current.find(item => item.id === id)).filter(suggestion => {
    if (!suggestion || suggestion.status !== 'pending') return false;
    return editor.state.doc.textBetween(suggestion.from, suggestion.to, '\n') === suggestion.quote;
  }).sort((a, b) => b.from - a.from || b.to - a.to);
  const nonOverlapping = [];
  let boundary = Infinity;
  for (const suggestion of selected) {
    if (suggestion.to > boundary) continue;
    nonOverlapping.push(suggestion);
    boundary = suggestion.from;
  }
  if (!nonOverlapping.length) return 0;
  const transaction = editor.state.tr;
  const steps = [];
  for (const suggestion of nonOverlapping) { steps.push(transaction.steps.length); transaction.insertText(suggestion.replacement, suggestion.from, suggestion.to); }
  // Exact post-accept range of each replacement: its own step leaves [from, from+len]; later steps are at or before it.
  const ranges = {};
  nonOverlapping.forEach((suggestion, index) => {
    const after = transaction.mapping.slice(steps[index] + 1);
    const from = after.map(suggestion.from, 1), to = Math.max(from, after.map(suggestion.from + suggestion.replacement.length, -1));
    ranges[suggestion.id] = { from, to };
  });
  transaction.setMeta(suggestionKey, { ids: nonOverlapping.map(item => item.id), action: 'accepted', ranges });
  editor.view.dispatch(transaction);
  return nonOverlapping.length;
}

export function suggestionsFor(editor) {
  return suggestionKey.getState(editor.state) ?? [];
}

export function locateQuote(doc, quote, scope) {
  if (typeof quote !== 'string' || quote.length === 0) return null;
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
      if ((!scope || range.from >= scope.from && range.to <= scope.to) && doc.textBetween(range.from, range.to, '\n') === quote) found.push(range);
    }
    offset += 1;
  }
  return found.length === 1 ? found[0] : null;
}

function reviewSectionRange(doc, sectionIndex) {
  const headings = [];
  doc.forEach((node, position) => { if (node.type.name === 'heading') headings.push(position); });
  const hasPreface = doc.childCount > 0 && doc.child(0).type.name !== 'heading';
  if (hasPreface && sectionIndex === 0) return { from: 0, to: headings[0] ?? doc.content.size };
  const headingIndex = sectionIndex - (hasPreface ? 1 : 0);
  const from = headings[headingIndex], to = headings[headingIndex + 1] ?? doc.content.size;
  return Number.isInteger(from) ? { from, to } : null;
}

export function serializeSuggestions(doc, suggestions) {
  return suggestions.map(({ from, to, historyPending, ...item }) => {
    const actualQuote = item.status === 'pending' ? doc.textBetween(from, to, '\n') : item.quote;
    const quote = item.quote;
    return { ...item, quote: actualQuote || quote, occurrence: doc.textBetween(0, from, '\n').split(actualQuote || quote).length };
  });
}

export function restoreSuggestions(doc, saved) {
  if (!Array.isArray(saved)) return [];
  return saved.filter(item => item && typeof item.id === 'string' && item.id.trim().length > 0 && typeof item.quote === 'string' && item.quote.length > 0 && typeof item.replacement === 'string').map(item => {
    const scope = Number.isInteger(item.section_index) ? reviewSectionRange(doc, item.section_index) : undefined;
    const status = ['accepted', 'rejected', 'invalid'].includes(item.status) ? item.status : 'pending';
    const range = scope === null ? null : locateQuote(doc, status === 'accepted' ? item.replacement : item.quote, scope);
    return range ? { ...item, ...range, status, historyPending: false } : ['accepted', 'rejected'].includes(status) ? { ...item, from: 0, to: 1, status, historyPending: false } : { ...item, from: 0, to: 1, status: 'invalid', historyPending: false };
  });
}
