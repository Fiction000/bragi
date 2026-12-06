import StarterKit from '@tiptap/starter-kit';
import Link from '@tiptap/extension-link';
import { validateLinkUrl } from './link-url.mjs';
import { ImageNode } from './image-node.mjs';
import { replacedStarterKit, settleStyles, styledExtensions } from './markdown-style.mjs';
import { tableExtensions } from './markdown-table.mjs';

// The editor's Markdown dialect, shared by the editor and the corpus test.
export function markdownExtensions({ codeBlock, image = ImageNode } = {}) {
  return [StarterKit.configure({ ...replacedStarterKit, ...(codeBlock ? { codeBlock: false } : {}) }), ...(codeBlock ? [codeBlock] : []), ...styledExtensions, ...tableExtensions, Link.configure({ openOnClick: false, isAllowedUri: href => validateLinkUrl(href) }), image];
}

const norm = s => s.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').trim();

export function serializeMarkdown(manager, doc) {
  const reread = content => manager.parse(manager.serialize({ type: 'doc', content: [{ type: 'paragraph', content }] }));
  return manager.serialize(settleStyles(doc, reread));
}

// A file is editable only when what the editor would write back for it is the text it already holds.
export function isEditableMarkdown(manager, schema, source) {
  try {
    const doc = schema.nodeFromJSON(manager.parse(source));
    return norm(serializeMarkdown(manager, doc.toJSON())) === norm(source);
  } catch {
    return false;
  }
}

// What the editor saves: the file keeps its own line endings and final newlines.
export function fileStyle(markdown) {
  const crlf = /\r\n/.test(markdown) && !/(^|[^\r])\n/.test(markdown);
  return { crlf, trailing: markdown.replace(/\r\n/g, '\n').match(/\n*$/)?.[0] ?? '' };
}

export function withFileStyle(markdown, { crlf, trailing }) {
  const text = markdown.replace(/\n*$/, trailing);
  return crlf ? text.replace(/\r?\n/g, '\r\n') : text;
}
