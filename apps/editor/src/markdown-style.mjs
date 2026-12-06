import { Extension } from '@tiptap/core';
import { Bold } from '@tiptap/extension-bold';
import { HardBreak } from '@tiptap/extension-hard-break';
import { HorizontalRule } from '@tiptap/extension-horizontal-rule';
import { Italic } from '@tiptap/extension-italic';
import { BulletList } from '@tiptap/extension-list';

// CommonMark has several spellings for the same thing. Each node and mark keeps the one its file used,
// so saving an article does not respell it. A null attribute means "written in the editor" and takes the default.

const kept = (name, data) => ({
  [name]: {
    default: null,
    parseHTML: element => element.getAttribute(data),
    renderHTML: attributes => (attributes[name] ? { [data]: attributes[name] } : {}),
  },
});

const styledList = BulletList.extend({
  addAttributes() {
    return { ...this.parent?.(), ...kept('marker', 'data-marker') };
  },
  parseMarkdown: (token, helpers) => {
    const list = BulletList.config.parseMarkdown(token, helpers);
    const marker = /^\s*([*+-])/.exec(token.items?.[0]?.raw ?? '')?.[1];
    return list.type && marker && marker !== '-' ? { ...list, attrs: { marker } } : list;
  },
});

// The list item renderer always writes "- " first; a list with another marker swaps it.
const markedBulletList = styledList.extend({
  renderMarkdown: (node, helpers) => (node.content ?? []).map((item, index) => helpers.renderChild(item, index).replace(/^-/, node.attrs?.marker || '-')).join('\n'),
});

const delimited = (Mark, token, standard, alternative) => Mark.extend({
  addAttributes() {
    return { ...this.parent?.(), ...kept('delimiter', 'data-delimiter') };
  },
  parseMarkdown: (parsed, helpers) => helpers.applyMark(Mark.name, helpers.parseInline(parsed.tokens || []), parsed.raw?.startsWith(alternative) ? { delimiter: alternative } : undefined),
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

export const styledExtensions = [markedBulletList, delimited(Bold, 'strong', '**', '__'), delimited(Italic, 'em', '*', '_'), rule, lineBreak, htmlBreak];

export const replacedStarterKit = { bulletList: false, bold: false, italic: false, horizontalRule: false, hardBreak: false };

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

// Adjusts a document just before it is written, where a spelling depends on the node's surroundings.
export function settleStyles(node, reread, { marker = null, inCell = false } = {}) {
  if (node.type === 'bulletList') {
    // Indenting an item creates a list with no marker of its own; it follows the list around it.
    marker = node.attrs?.marker ?? marker;
    if (marker && !node.attrs?.marker) node = { ...node, attrs: { ...node.attrs, marker } };
  }
  if (node.type === 'tableCell' || node.type === 'tableHeader') inCell = true;
  if (node.type === 'hardBreak' && inCell && !node.attrs?.source?.startsWith('<')) return { ...node, attrs: { ...node.attrs, source: '<br>' } };
  if (!node.content) return node;
  const content = node.content.map(child => settleStyles(child, reread, { marker, inCell }));
  return { ...node, content: content.some(child => child.type === 'text') ? readableEmphasis(content, reread) : content };
}
