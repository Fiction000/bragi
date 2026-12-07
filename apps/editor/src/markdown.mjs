import { Extension } from '@tiptap/core';
import { Markdown, MarkdownManager } from '@tiptap/markdown';
import StarterKit from '@tiptap/starter-kit';
import { ImageNode } from './image-node.mjs';
import CodeBlock from '@tiptap/extension-code-block';
import { validateLinkUrl } from './link-url.mjs';
import { fenced, replacedStarterKit, settleStyles, styledExtensions, styledLink, styledTaskItem, styledTaskList } from './markdown-style.mjs';
import { tableExtensions } from './markdown-table.mjs';
import { FootnoteRef, ProtectedBlock } from './protected-block.mjs';
import { lenientText, neighbours, STRICT, strictText } from './markdown-escape.mjs';

// The text between a top-level block and the one before it, as the file wrote it ("\n" for none, "\n\n\n" for two
// blank lines). Null is a blank line. A block split off by Enter is the editor's own, so it starts with a blank line.
export const TOP_LEVEL_BLOCKS = ['paragraph', 'heading', 'blockquote', 'bulletList', 'orderedList', 'taskList', 'codeBlock', 'table', 'horizontalRule', 'protectedBlock'];
const BlockGap = Extension.create({
  name: 'blockGap',
  addGlobalAttributes: () => [{ types: TOP_LEVEL_BLOCKS, attributes: { gap: { default: null, rendered: false, keepOnSplit: false } } }],
});

// The editor's Markdown dialect, shared by the editor and the corpus test.
export function markdownExtensions({ codeBlock, image = ImageNode, footnote = FootnoteRef, protectedBlock = ProtectedBlock } = {}) {
  return [StarterKit.configure(replacedStarterKit), fenced(codeBlock ?? CodeBlock), ...styledExtensions, ...tableExtensions, styledTaskList, styledTaskItem.configure({ nested: true }), styledLink.configure({ openOnClick: false, isAllowedUri: href => validateLinkUrl(href) }), image, footnote, protectedBlock, BlockGap];
}

const norm = s => s.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').trim();
const BLANK_LINE = '\n\n';

const rereader = manager => content => (manager.parseUnshielded ?? manager.parse).call(manager, manager.serialize({ type: 'doc', content: [{ type: 'paragraph', content }] }));

// The blocks marked reads from a text, as their kinds and their text without the separators around them.
const blocksOf = (manager, markdown) => manager.createLexer().lex(markdown).filter(token => token.type !== 'space').map(token => `${token.type}:${token.raw.trim()}`).join('\u0000');
const checked = new WeakMap();

// A separator the file used is kept only where the blocks either side still read as they would with a blank line
// between them: with a heading turned into a paragraph, "H\nbody" would read as one paragraph.
function keeps(manager, before, gap, after) {
  const key = `${before}\u0000${gap}\u0000${after}`;
  let cache = checked.get(manager);
  if (!cache || cache.size > 5000) checked.set(manager, (cache = new Map()));
  let result = cache.get(key);
  if (result === undefined) {
    result = blocksOf(manager, before + gap + after) === blocksOf(manager, before ? before + BLANK_LINE + after : after);
    cache.set(key, result);
  }
  return result;
}


// The document's top-level blocks as Markdown, and the file text they make with the separators between them.
export function serializeBlocks(manager, doc) {
  const settled = settleStyles(doc, rereader(manager));
  if (settled.type !== 'doc') return { blocks: [], markdown: manager.serialize(settled) };
  const nodes = settled.content ?? [];
  const blocks = nodes.map((node, index) => manager.renderNodeToMarkdown(node, settled, index, 0));
  let markdown = '';
  blocks.forEach((block, index) => {
    const gap = nodes[index].attrs?.gap;
    const before = index ? blocks[index - 1] : '';
    const fallback = index ? BLANK_LINE : '';
    markdown += typeof gap === 'string' && gap !== fallback && block && (before || !index) && keeps(manager, before, gap, block) ? gap : fallback;
    markdown += block;
  });
  return { blocks, markdown: manager.isEmptyOutput(markdown) ? '' : markdown };
}

export function serializeMarkdown(manager, doc) {
  return serializeBlocks(manager, doc).markdown;
}

// One top-level block as Markdown, written as the document would write it: what the changed-block mark compares.
export function blockMarkdown(manager, node) {
  return serializeBlocks(manager, { type: 'doc', content: [node] }).blocks[0] ?? '';
}

// The top-level blocks of a file as the changed-block mark compares them, or null for a file the schema cannot hold
// (it opens read-only, and nothing in it is marked).
export function sourceBlocks(manager, schema, source) {
  try {
    return serializeBlocks(manager, schema.nodeFromJSON(manager.parse(source)).toJSON()).blocks;
  } catch {
    return null;
  }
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
// A block's text without the blank lines around it (tiptap's task list tokenizer counts the ones before it).
const blockText = token => (token.raw ?? '').replace(/^(?:[ \t]*\n)+/, '').replace(/\n\s*$/, '');

// Each top-level block with the text between it and the block before, found in the file itself. marked (17.0.6) can
// report a `raw` that is not the text it read (a quote that ends in a lazy line); such a block keeps the file's own
// text, up to where the next block starts.
function locate(tokens, text) {
  const blocks = tokens.filter(token => token.type !== 'space');
  const found = [];
  let cursor = 0;
  blocks.forEach((token, index) => {
    const body = blockText(token);
    let start = cursor;
    while (start < text.length && /\s/.test(text[start]) && !text.startsWith(body, start)) start++;
    if (text.startsWith(body, start)) {
      found.push({ token, gap: text.slice(cursor, start) });
      cursor = start + body.length;
      return;
    }
    const next = blocks[index + 1] ? text.indexOf(blockText(blocks[index + 1]), start + 1) : -1;
    const raw = text.slice(start, next < 0 ? text.length : next).replace(/\n\s*$/, '');
    found.push({ token: kept(raw), gap: text.slice(cursor, start) });
    cursor = start + raw.length;
  });
  return { found, rest: text.slice(cursor) };
}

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
  // Each block remembers the text that separated it from the one before, so a save writes it back.
  manager.parse = markdown => {
    const previous = manager.activeParseLexer;
    const lexer = manager.createLexer();
    manager.activeParseLexer = lexer;
    try {
      const content = [];
      const { found, rest } = locate(lexer.lex(markdown), markdown.replace(/\r\n?/g, '\n'));
      for (const { token, gap } of found) {
        const nodes = manager.parseTokens([holds(token)]);
        if (nodes[0] && gap !== (content.length ? BLANK_LINE : '')) nodes[0] = { ...nodes[0], attrs: { ...nodes[0].attrs, gap } };
        content.push(...nodes);
      }
      // A file that ends in a blank line opens with an empty last line to write on; it writes nothing.
      if (content.length && rest.startsWith(BLANK_LINE)) content.push({ type: 'paragraph' });
      return { type: 'doc', content };
    } finally {
      manager.activeParseLexer = previous;
    }
  };
  return manager;
}

export function createMarkdownManager(extensions) {
  return shieldManager(new MarkdownManager({ extensions }));
}

// A file is editable only when what the editor would write back for it is the text it already holds, from a
// document the schema accepts as it is (the editor would otherwise rearrange it on load).
export function isEditableMarkdown(manager, schema, source) {
  try {
    const doc = schema.nodeFromJSON(manager.parse(source));
    doc.check();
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
