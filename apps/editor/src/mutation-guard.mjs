import { suggestionsFor } from './suggestions.mjs';

export function canMutateAt(editor, from, to) {
  if (!editor.isEditable || from < 0 || to < from || to > editor.state.doc.content.size) return false;
  return !suggestionsFor(editor).some(item => {
    if (item.status !== 'pending') return false;
    return from === to ? item.from < from && item.to > from : item.from < to && item.to > from;
  });
}
