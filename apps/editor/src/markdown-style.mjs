import { literalBoldPairs } from './bold-boundary.mjs';
import { Extension } from '@tiptap/core';
import { Bold } from '@tiptap/extension-bold';
import { HardBreak } from '@tiptap/extension-hard-break';
import { HorizontalRule } from '@tiptap/extension-horizontal-rule';
import { Italic } from '@tiptap/extension-italic';
import { BulletList, ListItem, OrderedList, TaskItem, TaskList } from '@tiptap/extension-list';
import { Paragraph } from '@tiptap/extension-paragraph';
import { Heading } from '@tiptap/extension-heading';
import CodeBlock from '@tiptap/extension-code-block';
import { Link } from '@tiptap/extension-link';
import { IN_CELL, settleEscapes } from './markdown-escape.mjs';

// CommonMark has several spellings for the same thing. Each node and mark keeps the one its file used,
// so saving an article does not respell it. A null attribute means "written in the editor" and takes the default.

const kept = (name, data) => ({
  [name]: {
    default: null,
    parseHTML: element => element.getAttribute(data),
    renderHTML: attributes => (attributes[name] ? { [data]: attributes[name] } : {}),
  },
});

// Loose lists keep their blank lines between items, and a nested list keeps the extra indent its file gave it.
const listLayout = {
  addAttributes() {
    return { ...this.parent?.(), ...kept('loose', 'data-loose'), ...kept('lead', 'data-lead') };
  },
};

function listAttrs(list, token, attrs = {}) {
  const lead = /^[ \t]*/.exec(token.raw ?? '')?.[0];
  if (!list.type) return list;
  return { ...list, attrs: { ...list.attrs, ...attrs, ...(token.loose ? { loose: 'true' } : {}), ...(lead ? { lead } : {}) }, content: itemGaps(list.content, token.items) };
}

// The separator before each block inside an item after its first, as the item wrote it. A blank line is kept by
// the block (a fence or a nested list can follow its paragraph with or without one); where the item's blocks did
// not come one per token, the item is left to the stock layout.
export function separators(tokens = []) {
  const gaps = [];
  let gap = null;
  for (const token of tokens) {
    if (token.type === 'space') { gap = (gap ?? '') + (token.raw ?? ''); continue; }
    gaps.push(gap);
    const raw = token.raw ?? '';
    const end = raw.search(/\n\s*$/);
    gap = end < 0 ? '' : raw.slice(end);
  }
  return gaps;
}

function itemGaps(items = [], tokens = []) {
  return items.map((item, index) => {
    const gaps = separators(tokens[index]?.tokens);
    if (item.type !== 'listItem' || !item.content || gaps.length !== item.content.length) return item;
    return { ...item, content: item.content.map((child, i) => (i && gaps[i] !== null ? { ...child, attrs: { ...child.attrs, gap: gaps[i] } } : child)) };
  });
}

const blankLine = gap => /\n[ \t]*\n/.test(gap);

// An item lays out its blocks as its file did: a blank line before a block where there was one, none where there was
// none (two paragraphs always need one), and nothing but the newline on an empty line.
const styledListItem = ListItem.extend({
  renderMarkdown: (node, helpers, context) => {
    const children = node.content ?? [];
    if (!children.some((child, index) => index && typeof child.attrs?.gap === 'string')) return ListItem.config.renderMarkdown(node, helpers, context);
    const prefix = context?.parentType === 'orderedList' ? `${(context.meta?.parentAttrs?.start ?? 1) + (context.index || 0)}. ` : '- ';
    const indent = context?.parentType === 'orderedList' ? ' '.repeat(Math.max(prefix.length, helpers.indent('').length)) : helpers.indent('');
    return children.map((child, index) => {
      const text = helpers.renderChild(child, index);
      if (!index) return `${prefix}${text.split('\n').map((line, at) => (at && line ? indent + line : line)).join('\n')}`;
      const before = children[index - 1];
      const gap = child.attrs?.gap;
      const blank = typeof gap === 'string' ? blankLine(gap) || (before.type === 'paragraph' && child.type === 'paragraph') : child.type === 'paragraph';
      return `${blank ? '\n\n' : '\n'}${text.split('\n').map(line => (line ? indent + line : '')).join('\n')}`;
    }).join('');
  },
});

const indented = (text, lead) => (lead ? text.replace(/^(?=.)/gm, lead) : text);

const styledList = BulletList.extend({
  ...listLayout,
  addAttributes() {
    return { ...listLayout.addAttributes.call(this), ...kept('marker', 'data-marker') };
  },
  parseMarkdown: (token, helpers) => {
    const list = BulletList.config.parseMarkdown(token, helpers);
    const marker = /^\s*([*+-])/.exec(token.items?.[0]?.raw ?? '')?.[1];
    return listAttrs(list, token, marker ? { marker } : {});
  },
});

// The list item renderer always writes "- " first; a list with another marker swaps it.
const markedBulletList = styledList.extend({
  renderMarkdown: (node, helpers) => indented((node.content ?? []).map((item, index) => helpers.renderChild(item, index).replace(/^-/, node.attrs?.marker || '-')).join(node.attrs?.loose ? '\n\n' : '\n'), node.attrs?.lead),
});

// `1)` and `1.` are the same list; a list starting at 0 keeps its 0.
// marked reads ordered lists (with `)`, a start of 0, and indented blocks in their items); the stock tokenizer only
// knows `1.` and loses the indentation of a fence inside an item.
const styledOrderedList = OrderedList.extend({
  ...listLayout,
  markdownTokenizer: null,
  addAttributes() {
    return { ...listLayout.addAttributes.call(this), ...kept('delimiter', 'data-delimiter') };
  },
  parseMarkdown: (token, helpers) => {
    const list = OrderedList.config.parseMarkdown(token, helpers);
    const [, number, delimiter] = /^\s*(\d+)([.)])/.exec(token.raw ?? '') ?? [];
    return listAttrs(list, token, { ...(Number(number) === 0 ? { start: 0 } : {}), ...(delimiter === ')' ? { delimiter } : {}) });
  },
  renderMarkdown: (node, helpers) => {
    if (!node.content) return '';
    const start = node.attrs?.start ?? 1;
    const delimiter = node.attrs?.delimiter ?? '.';
    // The item renderer numbers from 1 with a dot; the list's own start and delimiter replace that number.
    const items = node.content.map((item, index) => helpers.renderChild(item, index).replace(/^\d+\./, `${start + index}${delimiter}`));
    return indented(items.join(node.attrs?.loose ? '\n\n' : '\n'), node.attrs?.lead);
  },
});

// A task list keeps its bullet (`*`, `+`) and an item checked with a capital X keeps it.
const TASK_ITEM = /^(\s*)([-+*])\s+\[([ xX])\]/;

export const styledTaskList = TaskList.extend({
  addAttributes() {
    return { ...this.parent?.(), ...kept('marker', 'data-marker') };
  },
  parseMarkdown: (token, helpers) => {
    const list = TaskList.config.parseMarkdown(token, helpers);
    const lines = (token.raw ?? '').split('\n').map(line => TASK_ITEM.exec(line)).filter(Boolean);
    const items = lines.filter(match => match[1] === lines[0]?.[1]);
    const marker = items[0]?.[2];
    return {
      ...list,
      ...(marker && marker !== '-' ? { attrs: { ...list.attrs, marker } } : {}),
      content: (list.content ?? []).map((item, index) => (items[index]?.[3] === 'X' ? { ...item, attrs: { ...item.attrs, check: 'X' } } : item)),
    };
  },
  renderMarkdown: (node, helpers) => (node.content ?? []).map((item, index) => helpers.renderChild(item, index).replace(/^-/, node.attrs?.marker || '-')).join('\n'),
});

export const styledTaskItem = TaskItem.extend({
  addAttributes() {
    return { ...this.parent?.(), ...kept('check', 'data-check') };
  },
  renderMarkdown: (node, helpers, context) => {
    const text = TaskItem.config.renderMarkdown(node, helpers, context);
    return node.attrs?.checked && node.attrs?.check === 'X' ? text.replace(/^- \[x\]/, '- [X]') : text;
  },
});

// Bragi's images are inline, so an image alone on its line stays in its paragraph; the stock paragraph would lift it
// out to the document, where an inline node cannot stand and the editor would fold neighbouring images together.
const imageParagraph = Paragraph.extend({
  addAttributes: () => ({ escapedStars: { default: false, rendered: false, keepOnSplit: false } }),
  parseMarkdown: (token, helpers) => {
    const tokens = token.tokens ?? [];
    if (tokens.length === 1 && tokens[0].type === 'image') return helpers.createNode('paragraph', undefined, helpers.parseInline(tokens));
    const literal = literalBoldPairs(token, helpers);
    const paragraph = Paragraph.config.parseMarkdown(literal, helpers);
    if (literal === token && token.text?.includes('\\*\\*')) paragraph.attrs = { escapedStars: true };
    return paragraph;
  },
});

// A heading underlined with === or --- keeps its underline; a bare empty ATX heading (`#`) keeps no trailing space.
const styledHeading = Heading.extend({
  addAttributes() {
    return { ...this.parent?.(), ...kept('underline', 'data-underline'), ...kept('bare', 'data-bare') };
  },
  parseMarkdown: (token, helpers) => {
    const heading = Heading.config.parseMarkdown.call({ options: { levels: [1, 2, 3, 4, 5, 6] } }, token, helpers);
    const trimmedRaw = (token.raw ?? '').replace(/\r?\n+$/, '');
    const underline = !/^ {0,3}#/.test(trimmedRaw) && /^ {0,3}(=+|-+)[ \t]*$/.exec(trimmedRaw.split('\n').at(-1))?.[0];
    const bare = !token.text && /^ {0,3}#{1,6}$/.test(trimmedRaw);
    if (heading.type !== 'heading') return heading;
    if (underline) return { ...heading, attrs: { ...heading.attrs, underline } };
    if (bare) return { ...heading, attrs: { ...heading.attrs, bare: 'true' } };
    return heading;
  },
  renderMarkdown: (node, helpers) => {
    const text = node.content ? helpers.renderChildren(node.content) : '';
    const underline = node.attrs?.underline;
    const level = Number(node.attrs?.level ?? 1);
    const marker = underline?.trimStart();
    if (marker && text.trim() && !text.includes('\n') && ((level === 1 && marker.startsWith('=')) || (level === 2 && marker.startsWith('-')))) return `${text}\n${underline}`;
    if (!text) return node.attrs?.bare ? '#'.repeat(level) : `${'#'.repeat(level)} `;
    return Heading.config.renderMarkdown(node, helpers);
  },
});

// A fenced code block keeps the fence it was written with (~~~, or a longer run of backticks).
export const fenced = Base => Base.extend({
  addAttributes() {
    return { ...this.parent?.(), ...kept('fence', 'data-fence') };
  },
  parseMarkdown: (token, helpers) => {
    const block = CodeBlock.config.parseMarkdown(token, helpers);
    const fence = /^ {0,3}(~{3,}|`{4,})/.exec(token.raw ?? '')?.[1];
    return fence && block.type ? { ...block, attrs: { ...block.attrs, fence } } : block;
  },
  renderMarkdown: (node, helpers) => {
    const fence = node.attrs?.fence;
    const body = node.content ? helpers.renderChildren(node.content) : '';
    const char = fence ? fence[0] : '`';
    const longest = Math.max(0, ...[...body.matchAll(new RegExp(`${char === '`' ? '`' : '~'}+`, 'g'))].map(run => run[0].length));
    const length = Math.max(fence?.length ?? 3, longest + 1);
    const used = char.repeat(length);
    return [`${used}${node.attrs?.language || ''}`, body, used].join('\n');
  },
});

// Without the wrapping the emphasis is the editor's own: one run over the link and its neighbour.
function joinedEmphasis(node) {
  return { ...node, marks: node.marks.map(mark => (mark.attrs?.outer ? { ...mark, attrs: { ...mark.attrs, outer: null } } : mark)) };
}

// A link written bare (https://…) or in angle brackets stays that way while its text is still the address.
export const styledLink = Link.extend({
  addAttributes() {
    return { ...this.parent?.(), ...kept('autolink', 'data-autolink'), wrap: { default: null, rendered: false } };
  },
  parseMarkdown: (token, helpers) => {
    const raw = token.raw ?? '';
    const autolink = raw.startsWith('<') ? 'angle' : raw && raw === token.text && !raw.startsWith('[') ? 'bare' : undefined;
    return helpers.applyMark('link', helpers.parseInline(token.tokens || []), { href: token.href, title: token.title || null, ...(autolink ? { autolink } : {}) });
  },
  renderMarkdown: (node, helpers) => {
    const autolink = node.attrs?.autolink;
    const wrap = node.attrs?.wrap ?? '';
    const link = autolink === 'bare' ? helpers.renderChildren(node) : autolink === 'angle' ? `<${helpers.renderChildren(node)}>` : Link.config.renderMarkdown(node, helpers);
    return `${wrap}${link}${[...wrap].reverse().join('')}`;
  },
});

const delimited = (Mark, token, standard, alternative) => Mark.extend({
  addAttributes() {
    return { ...this.parent?.(), ...kept('delimiter', 'data-delimiter'), ...kept('outer', 'data-outer') };
  },
  parseMarkdown: (parsed, helpers) => {
    const attrs = { ...(parsed.raw?.startsWith(alternative) ? { delimiter: alternative } : {}), ...(parsed.tokens?.length === 1 && parsed.tokens[0].type === 'link' ? { outer: 'true' } : {}) };
    return helpers.applyMark(Mark.name, helpers.parseInline(parsed.tokens || []), Object.keys(attrs).length ? attrs : undefined);
  },
  markdownTokenName: token,
  renderMarkdown: (node, helpers) => {
    const delimiter = node.attrs?.delimiter === alternative ? alternative : standard;
    return `${delimiter}${helpers.renderChildren(node)}${delimiter}`;
  },
});

const rule = HorizontalRule.extend({
  addAttributes() {
    return { ...this.parent?.(), ...kept('source', 'data-source') };
  },
  parseMarkdown: (token, helpers) => {
    const source = (token.raw ?? '').replace(/\n+$/, '');
    return helpers.createNode('horizontalRule', source && source !== '---' ? { source } : undefined);
  },
  renderMarkdown: node => node.attrs?.source || '---',
});

const lineBreak = HardBreak.extend({
  addAttributes() {
    return { ...this.parent?.(), ...kept('source', 'data-source') };
  },
  parseMarkdown: token => {
    const source = token.raw ?? '';
    return source && source !== '  \n' ? { type: 'hardBreak', attrs: { source } } : { type: 'hardBreak' };
  },
  renderMarkdown: node => node.attrs?.source || '  \n',
});

// `<br>` is the only way to break a line inside a table cell, so it parses as a line break everywhere.
const htmlBreak = Extension.create({
  name: 'htmlBreak',
  markdownTokenName: 'htmlBreak',
  markdownTokenizer: {
    name: 'htmlBreak',
    level: 'inline',
    start: src => src.search(/<br\s*\/?>/i),
    tokenize: src => {
      const match = /^<br\s*\/?>/i.exec(src);
      return match ? { type: 'br', raw: match[0] } : undefined;
    },
  },
});

export const styledExtensions = [imageParagraph, styledListItem, markedBulletList, styledOrderedList, styledHeading, delimited(Bold, 'strong', '**', '__'), delimited(Italic, 'em', '*', '_'), rule, lineBreak, htmlBreak];

export const replacedStarterKit = { paragraph: false, listItem: false, bulletList: false, orderedList: false, heading: false, link: false, codeBlock: false, bold: false, italic: false, horizontalRule: false, hardBreak: false };

// `_` does not open or close everywhere `*` does: not inside a word, and not against another `_` run. Where an
// edit leaves one that would not be read back, that run is written with asterisks.
const EMPHASIS = new Set(['bold', 'italic']);
const spelled = (node, type) => node?.marks?.some(mark => mark.type === type && mark.attrs?.delimiter?.startsWith('_'));

// Every bold or italic character with its marks: what writing and reading a block back must preserve.
function emphasisOf(node) {
  if (node.type !== 'text') return (node.content ?? []).map(emphasisOf).join('');
  const types = [...new Set((node.marks ?? []).map(mark => mark.type).filter(type => EMPHASIS.has(type)))].sort();
  return types.length ? [...node.text.replace(/\s/g, '')].map(char => `${char}:${types} `).join('') : '';
}

function underscoreRuns(content) {
  const runs = [];
  for (const type of EMPHASIS) {
    for (let start = 0; start < content.length; start++) {
      if (!spelled(content[start], type)) continue;
      let end = start;
      while (spelled(content[end + 1], type)) end++;
      runs.push({ type, start, end });
      start = end;
    }
  }
  return runs;
}

const withAsterisks = (content, runs) => content.map((node, i) => (node.marks ? { ...node, marks: node.marks.map(mark => (runs.some(run => run.type === mark.type && i >= run.start && i <= run.end) ? { ...mark, attrs: { ...mark.attrs, delimiter: null } } : mark)) } : node));

function readableEmphasis(content, reread) {
  const runs = underscoreRuns(content);
  if (!runs.length) return content;
  const wanted = emphasisOf({ content });
  const reads = candidate => emphasisOf(reread(candidate)) === wanted;
  if (reads(content)) return content;
  // Start from all asterisks and give each run its underscores back where the block still reads the same.
  let respelled = runs;
  for (const run of runs) {
    const fewer = respelled.filter(other => other !== run);
    if (reads(withAsterisks(content, fewer))) respelled = fewer;
  }
  return withAsterisks(content, respelled);
}

// Bold or italic written around a link goes outside it. The editor keeps the link outermost, so the delimiters
// move onto the link, which writes them around itself.
function wrapLink(node) {
  const outer = node.marks.filter(mark => mark.attrs?.outer);
  const wrap = outer.map(mark => (mark.type === 'bold' ? mark.attrs?.delimiter ?? '**' : mark.attrs?.delimiter ?? '*')).join('');
  const marks = node.marks.filter(mark => !outer.includes(mark)).map(mark => (mark.type === 'link' ? { ...mark, attrs: { ...mark.attrs, wrap } } : mark));
  return { ...node, marks };
}

// A link written bare is only that while its text is still its address; edited text needs the full form.
function spelledLink(node) {
  const marks = node.marks.map(mark => {
    const { href, autolink } = mark.attrs ?? {};
    if (mark.type !== 'link' || !autolink) return mark;
    if ([href, href?.replace(/^(https?:\/\/|mailto:)/, '')].includes(node.text)) return mark;
    // Editing the address of a bare link edits the link; any other text makes it an ordinary link.
    if (autolink === 'bare' && /^https?:\/\/[^\s<>]+$/.test(node.text)) return { ...mark, attrs: { ...mark.attrs, href: node.text } };
    return { ...mark, attrs: { ...mark.attrs, autolink: null } };
  });
  return { ...node, marks };
}

// Adjusts a document just before it is written, where a spelling depends on the node's surroundings.
// A neighbour with the same emphasis would fuse with the delimiters moved around the link (`****`), so such a link keeps them inside.
function canWrap(content, index) {
  const own = (content[index].marks ?? []).filter(mark => mark.attrs?.outer).map(mark => mark.type);
  return ![content[index - 1], content[index + 1]].some(sibling => sibling?.type === 'text' && (sibling.marks ?? []).some(mark => own.includes(mark.type)));
}

// A line break left at either end of a paragraph (deleting the first line of a lazy continuation) would end the
// block in the file, so it is not written.
function trimBreaks(content) {
  const trimmed = content.map((child, index) => {
    if (child.type !== 'text') return child;
    let text = child.text;
    if (index === 0) text = text.replace(/^\n+/, '');
    if (index === content.length - 1) text = text.replace(/\n+$/, '');
    return text === child.text ? child : { ...child, text };
  });
  return trimmed.filter(child => child.type !== 'text' || child.text);
}

export function settleStyles(node, reread, { marker = null, inCell = false, wrap = true } = {}) {
  if (node.type === 'bulletList') {
    // Indenting an item creates a list with no marker of its own; it follows the list around it.
    marker = node.attrs?.marker ?? marker;
    if (marker && !node.attrs?.marker) node = { ...node, attrs: { ...node.attrs, marker } };
  }
  if (node.type === 'tableCell' || node.type === 'tableHeader') inCell = true;
  if (node.type === 'hardBreak' && inCell && !node.attrs?.source?.startsWith('<')) return { ...node, attrs: { ...node.attrs, source: '<br>' } };
  if (node.type === 'text' && node.marks?.some(mark => mark.type === 'link' && mark.attrs?.autolink)) node = spelledLink(node);
  if (node.type === 'text' && node.marks?.some(mark => mark.attrs?.outer) && node.marks.some(mark => mark.type === 'link')) return wrap ? wrapLink(node) : joinedEmphasis(node);
  if (!node.content) return node;
  if (node.type === 'paragraph' || node.type === 'heading') node = { ...node, content: trimBreaks(node.content) };
  const content = node.content.map((child, index) => settleStyles(child, reread, { marker, inCell, wrap: child.type !== 'text' || canWrap(node.content, index) }));
  const settled = { ...node, content: content.some(child => child.type === 'text') ? settleEscapes(readableEmphasis(content, reread), reread) : content };
  return inCell && settled.type === 'paragraph' ? { ...settled, [IN_CELL]: true } : settled;
}
