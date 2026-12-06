import { Markdown, MarkdownManager } from '@tiptap/markdown';
import StarterKit from '@tiptap/starter-kit';
import { ImageNode } from './image-node.mjs';
import CodeBlock from '@tiptap/extension-code-block';
import { validateLinkUrl } from './link-url.mjs';
import { fenced, replacedStarterKit, settleStyles, styledExtensions, styledLink } from './markdown-style.mjs';
import { tableExtensions } from './markdown-table.mjs';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { FootnoteRef, ProtectedBlock } from './protected-block.mjs';
import { lenientText, neighbours, STRICT, strictText } from './markdown-escape.mjs';

// The editor's Markdown dialect, shared by the editor and the corpus test.
export function markdownExtensions({ codeBlock, image = ImageNode, footnote = FootnoteRef, protectedBlock = ProtectedBlock } = {}) {
  return [StarterKit.configure(replacedStarterKit), fenced(codeBlock ?? CodeBlock), ...styledExtensions, ...tableExtensions, TaskList, TaskItem.configure({ nested: true }), styledLink.configure({ openOnClick: false, isAllowedUri: href => validateLinkUrl(href) }), image, footnote, protectedBlock];
}

const norm = s => s.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').trim();

export function serializeMarkdown(manager, doc) {
  const reread = content => (manager.parseUnshielded ?? manager.parse).call(manager, manager.serialize({ type: 'doc', content: [{ type: 'paragraph', content }] }));
  return manager.serialize(settleStyles(doc, reread));
}

// Writes text with only the backslashes it needs; text a paragraph could not be read back from plainly is `strict`.
function encodeText(text, node, parentNode) {
  if ((node.marks ?? []).some(mark => (typeof mark === 'string' ? mark : mark.type) === 'code') || parentNode?.type === 'codeBlock') return text;
  if ((node.marks ?? []).some(mark => mark.type === 'link' && mark.attrs?.autolink)) return text;
  if (node[STRICT] || !Array.isArray(parentNode?.content)) return strictText(text);
  const index = parentNode.content.indexOf(node);
  if (index < 0) return strictText(text);
  const [before, after] = neighbours(parentNode.content, index);
  return lenientText(text, before, after);
}

const kept = (raw) => ({ type: 'protected', raw, text: raw });

// Wraps the editor's Markdown manager so a block that does not read back as the text the file holds stays as
// that text. Reading is per top-level block: one block's syntax never costs the rest of the article.
export function shieldManager(manager) {
  if (manager.parseUnshielded) return manager;
  manager.parseUnshielded = manager.parse.bind(manager);
  manager.encodeTextForMarkdown = (text, node, parentNode) => encodeText(text, node, parentNode);
  const holds = token => {
    if (token.type === 'space' || token.type === 'protected') return token;
    const lexer = manager.activeParseLexer;
    try {
      const doc = { type: 'doc', content: manager.parseTokens([token]) };
      return norm(serializeMarkdown(manager, doc)) === norm(token.raw) ? token : kept(token.raw);
    } catch {
      return kept(token.raw);
    } finally {
      manager.activeParseLexer = lexer;
    }
  };
  manager.parse = markdown => {
    const previous = manager.activeParseLexer;
    const lexer = manager.createLexer();
    manager.activeParseLexer = lexer;
    try {
      return { type: 'doc', content: manager.parseTokens(lexer.lex(markdown).map(holds), true) };
    } finally {
      manager.activeParseLexer = previous;
    }
  };
  return manager;
}

export function createMarkdownManager(extensions) {
  return shieldManager(new MarkdownManager({ extensions }));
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

// The editor's Markdown extension, reading and writing through the shielded manager.
export const ShieldedMarkdown = Markdown.extend({
  onBeforeCreate() {
    this.parent?.();
    if (this.editor.markdown) shieldManager(this.editor.markdown);
  },
});
