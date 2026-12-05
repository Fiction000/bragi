import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

export const suggestionKey = new PluginKey('inlineSuggestions');

const valid = suggestion => suggestion && typeof suggestion.id === 'string' && typeof suggestion.quote === 'string' && suggestion.quote.length > 0 && typeof suggestion.replacement === 'string' && Number.isInteger(suggestion.from) && Number.isInteger(suggestion.to) && suggestion.from >= 0 && suggestion.to > suggestion.from && ['pending', 'invalid'].includes(suggestion.status);

function overlaps(from, to, start, end) {
  return start === end ? start > from && start < to : start < to && end > from;
}

function mapSuggestions(suggestions, transaction) {
  if (!transaction.docChanged) return suggestions;
  return suggestions.map(suggestion => {
    let from = suggestion.from, to = suggestion.to, invalid = suggestion.status === 'invalid';
    for (const stepMap of transaction.mapping.maps) {
      stepMap.forEach((oldStart, oldEnd) => { if (overlaps(from, to, oldStart, oldEnd)) invalid = true; });
      const mappedFrom = stepMap.mapResult(from, 1), mappedTo = stepMap.mapResult(to, -1);
      from = mappedFrom.pos; to = mappedTo.pos;
      if (mappedFrom.deletedAcross || mappedTo.deletedAcross || to <= from) invalid = true;
    }
    return { ...suggestion, from, to, status: invalid ? 'invalid' : 'pending' };
  });
}

function decorations(doc, suggestions) {
  const items = [];
  for (const suggestion of suggestions) {
    if (suggestion.status !== 'pending' || suggestion.to > doc.content.size) continue;
    items.push(Decoration.inline(suggestion.from, suggestion.to, { class: 'suggestion-deleted', 'data-suggestion': suggestion.id }));
    if (suggestion.replacement) items.push(Decoration.widget(suggestion.to, () => {
      const node = document.createElement('span');
      node.className = 'suggestion-inserted';
      node.dataset.suggestion = suggestion.id;
      node.textContent = suggestion.replacement;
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
      if (replacement?.removeId) return mapSuggestions(current.filter(item => item.id !== replacement.removeId), transaction);
      return mapSuggestions(current, transaction);
    },
  },
  props: { decorations(state) { return decorations(state.doc, suggestionKey.getState(state) ?? []); } },
});

export function addSuggestion(editor, suggestion) {
  if (!valid(suggestion) || suggestion.to > editor.state.doc.content.size || (suggestionKey.getState(editor.state) ?? []).some(item => item.id === suggestion.id)) throw new TypeError('Invalid suggestion');
  editor.view.dispatch(editor.state.tr.setMeta(suggestionKey, [...(suggestionKey.getState(editor.state) ?? []), suggestion]));
}

export function rejectSuggestion(editor, id) {
  const current = suggestionKey.getState(editor.state) ?? [];
  editor.view.dispatch(editor.state.tr.setMeta(suggestionKey, current.filter(item => item.id !== id)));
}

export function acceptSuggestion(editor, id) {
  const current = suggestionKey.getState(editor.state) ?? [];
  const suggestion = current.find(item => item.id === id);
  if (!suggestion || suggestion.status !== 'pending') return false;
  const text = editor.state.doc.textBetween(suggestion.from, suggestion.to, '\n');
  if (text !== suggestion.quote) return false;
  const transaction = editor.state.tr.insertText(suggestion.replacement, suggestion.from, suggestion.to);
  transaction.setMeta(suggestionKey, { removeId: id });
  editor.view.dispatch(transaction);
  return true;
}

export function suggestionsFor(editor) {
  return suggestionKey.getState(editor.state) ?? [];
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

export function serializeSuggestions(doc, suggestions) {
  return suggestions.map(({ id, origin, request, base_revision, from, to, quote, replacement, rationale, author, status, created_at, judgments }) => {
    const actualQuote = status === 'pending' ? doc.textBetween(from, to, '\n') : quote;
    return { id, origin, request, base_revision, quote: actualQuote || quote, occurrence: doc.textBetween(0, from, '\n').split(actualQuote || quote).length, replacement, rationale, author, status, created_at, ...(judgments ? { judgments } : {}) };
  });
}

export function restoreSuggestions(doc, saved) {
  if (!Array.isArray(saved)) return [];
  return saved.filter(item => item && typeof item.id === 'string' && typeof item.quote === 'string' && item.quote.length > 0 && typeof item.replacement === 'string').map(item => {
    const range = locateQuote(doc, item.quote);
    return range ? { ...item, ...range, status: item.status === 'invalid' ? 'invalid' : 'pending' } : { ...item, from: 0, to: 1, status: 'invalid' };
  });
}
