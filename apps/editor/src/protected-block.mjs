import { Node, mergeAttributes } from '@tiptap/core';

// Syntax the editor cannot rewrite faithfully stays exactly as the file wrote it: a block that does not survive
// the document model is held as raw text, so the rest of the article stays editable.

const FOOTNOTE_DEFINITION = /^ {0,3}\[\^[^\]\s]+\]:/;

export function protectedKind(raw) {
  const text = raw.trimStart();
  if (FOOTNOTE_DEFINITION.test(raw)) return 'footnote';
  if (/^>\s*\[![^\]]*\]/.test(text)) return 'callout';
  if (text.startsWith('<!--')) return 'comment';
  if (/^<details[\s>]/i.test(text)) return 'details';
  if (text.startsWith('<')) return 'html';
  return 'markdown';
}

// A run of footnote definitions, with the indented lines that continue them.
function footnoteDefinitions(src) {
  const lines = src.split('\n');
  if (!FOOTNOTE_DEFINITION.test(lines[0])) return undefined;
  let end = 1;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (FOOTNOTE_DEFINITION.test(line) || (/^(\t| {2,})\S/.test(line))) { end = i + 1; continue; }
    if (!line.trim()) {
      const next = lines.slice(i + 1).find(candidate => candidate.trim());
      if (next !== undefined && (FOOTNOTE_DEFINITION.test(next) || /^(\t| {4})\S/.test(next))) continue;
    }
    break;
  }
  const raw = lines.slice(0, end).join('\n');
  return { raw: end < lines.length ? `${raw}\n` : raw, text: raw };
}

const BLOCK_TAGS = 'details|div|section|article|aside|figure|table|center|nav|header|footer|main';
const BLOCK_OPEN = new RegExp(`^ {0,3}<(${BLOCK_TAGS})(?=[\\s>/])`, 'i');

// An HTML element with its contents, even where they hold blank lines (a plain HTML block would end there).
function htmlElement(src) {
  const open = BLOCK_OPEN.exec(src);
  if (!open) return undefined;
  const name = open[1];
  const tags = new RegExp(`<(/?)${name}(?=[\\s>/])[^>]*>`, 'gi');
  let depth = 0;
  for (const tag of src.matchAll(tags)) {
    if (tag[0].endsWith('/>')) continue;
    depth += tag[1] ? -1 : 1;
    if (depth === 0) {
      const newline = src.indexOf('\n', tag.index + tag[0].length);
      const raw = newline < 0 ? src : src.slice(0, newline + 1);
      return { raw, text: raw.replace(/\n+$/, '') };
    }
  }
  return undefined;
}

export const normalizeRaw = raw => String(raw ?? '').replace(/\r\n?/g, '\n').replace(/\n+$/, '');

// A kept text longer than this is drawn in parts of whole lines, each laid out only as it scrolls into view (a whole
// file the editor cannot rewrite can run to thousands of lines). Joined, the parts are the text exactly; null: one part.
const LONG_RAW = 50_000;
const PART_LINES = 200;
export function rawParts(raw) {
  if (raw.length <= LONG_RAW) return null;
  const lines = raw.split('\n');
  const parts = [];
  for (let at = 0; at < lines.length; at += PART_LINES) {
    const slice = lines.slice(at, at + PART_LINES);
    parts.push({ text: slice.join('\n') + (at + PART_LINES < lines.length ? '\n' : ''), lines: slice.length });
  }
  return parts;
}

export const ProtectedBlock = Node.create({
  name: 'protectedBlock',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: false,
  addAttributes() {
    return { raw: { default: '' } };
  },
  parseHTML() {
    return [{ tag: 'div[data-protected]', getAttrs: element => ({ raw: element.textContent ?? '' }) }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return ['div', mergeAttributes({ class: 'protected-block', 'data-protected': protectedKind(node.attrs.raw) }, HTMLAttributes), node.attrs.raw];
  },
  markdownTokenName: 'protected',
  markdownTokenizer: {
    name: 'protected',
    level: 'block',
    start: src => src.search(new RegExp(`^ {0,3}(\\[\\^[^\\]\\s]+\\]:|<(${BLOCK_TAGS})[\\s>/])`, 'mi')),
    tokenize: src => {
      const found = footnoteDefinitions(src) ?? htmlElement(src);
      return found ? { type: 'protected', raw: found.raw, text: found.text } : undefined;
    },
  },
  parseMarkdown: (token, helpers) => helpers.createNode('protectedBlock', { raw: normalizeRaw(token.raw) }),
  renderMarkdown: node => normalizeRaw(node.attrs?.raw),
});

export const FootnoteRef = Node.create({
  name: 'footnoteRef',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addOptions() {
    return { label: id => `[^${id}]` };
  },
  addAttributes() {
    return { id: { default: '' } };
  },
  parseHTML() {
    return [{ tag: 'span[data-footnote]', getAttrs: element => ({ id: element.getAttribute('data-footnote') ?? '' }) }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return ['span', mergeAttributes({ class: 'footnote-ref', 'data-footnote': node.attrs.id }, HTMLAttributes), this.options.label(node.attrs.id)];
  },
  markdownTokenName: 'footnoteRef',
  markdownTokenizer: {
    name: 'footnoteRef',
    level: 'inline',
    start: src => src.indexOf('[^'),
    tokenize: src => {
      const match = /^\[\^([^\]\s]+)\](?!:)/.exec(src);
      return match ? { type: 'footnoteRef', raw: match[0], id: match[1] } : undefined;
    },
  },
  parseMarkdown: (token, helpers) => helpers.createNode('footnoteRef', { id: token.id }),
  renderMarkdown: node => `[^${node.attrs?.id ?? ''}]`,
});
