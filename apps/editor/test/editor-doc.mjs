import { EditorState } from '@tiptap/pm/state';

// The document the editor holds after `setContent`: @tiptap/core replaces the whole document with the parsed one,
// and ProseMirror fits whatever the schema would not take (inline nodes straight under the document, for one).
export function editorDoc(manager, schema, markdown) {
  const state = EditorState.create({ schema });
  return state.apply(state.tr.replaceWith(0, state.doc.content.size, [schema.nodeFromJSON(manager.parse(markdown))])).doc;
}
