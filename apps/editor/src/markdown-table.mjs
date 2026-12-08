import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

// Recognizes short single-line numeric/unit cells (durations, currency, dates, counts, and ASCII units)
// so only those cells stay unbroken while prose descriptions and URLs wrap naturally.
// CJK unit code points are escaped to keep source files free of raw Japanese outside locales/.
const NUM_PREFIX = '(?:[+\\-\\u00b1~\\u301c<>\\u2264\\u2265\\u7d04\\u00a5$\\u20ac\\u00a3]\\s*)?';
const NUM_BODY = '\\d+(?:[.,:/\\-\\u2013\\u2014\\u301c~]\\d+)*';
const CJK_SINGLE_UNIT = '[\\u5186\\u79d2\\u5206\\u6642\\u65e5\\u6708\\u5e74\\u4ef6\\u672c\\u500b\\u540d\\u56de\\u793e\\u500d\\u70b9\\u884c\\u5b57\\u5c64]';
const CJK_MULTI_UNIT = '\\u6642\\u9593|\\u9031\\u9593|\\u304b\\u6708|\\u30f6\\u6708|\\u30ab\\u6708|\\u4e07\\u5186|\\u5104\\u5186|\\u5343\\u5186|\\u30df\\u30ea\\u79d2|\\u30bb\\u30f3\\u30c1|\\u30ad\\u30ed';
const UNIT_CORE = `(?:[%\\u2103\\u00b0]|${CJK_MULTI_UNIT}|${CJK_SINGLE_UNIT}|[a-zA-Z\\u00b5\\u03bc]{1,5})`;
const UNIT = `${UNIT_CORE}(?:/(?:[a-zA-Z]{1,4}|[\\u5186\\u79d2\\u5206\\u6642\\u65e5\\u6708\\u5e74\\u4ef6\\u672c\\u500b\\u56de]))?`;
const NUM_WITH_UNIT = `${NUM_PREFIX}${NUM_BODY}\\s*${UNIT}`;
const NUM_ONLY = `${NUM_PREFIX}${NUM_BODY}`;
const NUMERIC_UNIT_CELL = new RegExp(`^(?:(?:${NUM_WITH_UNIT}\\s*){1,4}|${NUM_ONLY}(?:\\s+${NUM_ONLY}){0,3})$`, 'u');

export function isNumericUnitCell(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 32 || /[\r\n]/.test(trimmed)) return false;
  if (/:\/\/|@/.test(trimmed)) return false;
  return NUMERIC_UNIT_CELL.test(trimmed);
}

const numericCellKey = new PluginKey('bragiNumericTableCells');

function cellHasHardBreak(cell) {
  let found = false;
  cell.descendants(node => {
    if (node.type.name === 'hardBreak') { found = true; return false; }
    return !found;
  });
  return found;
}

function buildNumericCellDecorations(doc) {
  const decorations = [];
  doc.descendants((node, pos) => {
    const name = node.type.name;
    if (name === 'table' || name === 'tableRow') return true;
    if (name === 'tableCell' || name === 'tableHeader') {
      if (!cellHasHardBreak(node) && isNumericUnitCell(node.textContent)) {
        decorations.push(Decoration.node(pos, pos + node.nodeSize, { 'data-numeric-cell': 'true' }));
      }
      return false;
    }
    return false;
  });
  return decorations.length ? DecorationSet.create(doc, decorations) : DecorationSet.empty;
}

const numericCellPlugin = () => new Plugin({
  key: numericCellKey,
  state: {
    init: (_, state) => buildNumericCellDecorations(state.doc),
    apply: (tr, prev, _, nextState) => (tr.docChanged ? buildNumericCellDecorations(nextState.doc) : prev),
  },
  props: {
    decorations(state) {
      return numericCellKey.getState(state) ?? DecorationSet.empty;
    },
  },
});

// GFM tables, written back the way the file laid them out: outer pipes and cell padding live on the row and
// cell they belong to, each column's delimiter on its header cell, and the delimiter line's own pipes on the table.

// Splits a table line at its unescaped pipes.
function splitLine(line) {
  const parts = [''];
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\' && i + 1 < line.length) parts[parts.length - 1] += line[i] + line[++i];
    else if (line[i] === '|') parts.push('');
    else parts[parts.length - 1] += line[i];
  }
  const open = parts.length > 1 && !parts[0].trim() ? `${parts.shift()}|` : '';
  const close = parts.length > 1 && !parts.at(-1).trim() ? `|${parts.pop()}` : '';
  return { open, close, cells: parts };
}

// [before, after] around a cell's text, or [whole] for an empty cell.
const paddingOf = cell => (cell.trim() ? [/^\s*/.exec(cell)[0], /\s*$/.exec(cell)[0]] : [cell]);

function padded(text, padding) {
  if (!text) return padding ? padding.join('') : '  ';
  const [before, after] = padding?.length === 2 ? padding : [' ', ' '];
  return `${before}${text}${after}`;
}

const alignOf = cell => (/^\s*:-+:\s*$/.test(cell) ? 'center' : /^\s*-+:\s*$/.test(cell) ? 'right' : /^\s*:-+\s*$/.test(cell) ? 'left' : null);
const DASHES = { center: ':---:', right: '---:', left: ':---' };

// A column keeps its delimiter while its alignment is the one written there, so adding or removing a column leaves
// the other columns' delimiters as they were. It has outer pipes wherever the header row has them: a single column
// under a header with pipes would otherwise read as a heading.
function delimiterLine(stored, columns, header) {
  const own = stored ? splitLine(stored) : header;
  const open = own.open || header.open, close = own.close || header.close;
  return `${open}${columns.map(({ align, written }) => (written != null && alignOf(written) === align ? written : ` ${DASHES[align] ?? '---'} `)).join('|')}${close}`;
}

const layoutAttribute = { default: null, rendered: false };

// A row with no pipes is only read as a row while its text cannot start a block of its own (a heading, a quote, a
// list, a fence, HTML), so text like that gets its pipes back.
const LAZY_ROW = /^(?![-+*>#=_`~<|:]|\d{1,9}[.)])\S/u;

const StyledTable = Table.extend({
  addAttributes() {
    return { ...this.parent?.(), delimiter: layoutAttribute };
  },
  addProseMirrorPlugins() {
    const plugins = this.parent?.() ?? [];
    return plugins.some(plugin => plugin.spec?.key === numericCellKey)
      ? plugins
      : [...plugins, numericCellPlugin()];
  },
  // The wrapper scrolls a wide table inside the column and carries the changed-block mark.
  renderHTML({ HTMLAttributes }) {
    const { 'data-changed': changed, ...attributes } = HTMLAttributes;
    return ['div', { class: 'tableWrapper', ...(changed ? { 'data-changed': changed } : {}) }, ['table', attributes, ['tbody', 0]]];
  },
  parseMarkdown: (token, helpers) => {
    const table = Table.config.parseMarkdown(token, helpers);
    const [header, delimiter, ...body] = token.raw.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n');
    const lines = [header, ...body];
    const written = splitLine(delimiter).cells;
    return {
      ...table,
      attrs: { delimiter },
      content: table.content.map((row, r) => {
        if (lines[r] === undefined) return row;
        const { open, close, cells } = splitLine(lines[r]);
        // Cells past the header's columns have nowhere to live, and a short row has fewer than the header: both are kept.
        // A body line with no pipe at all is still a row (GFM reads it into the first cell); it keeps having none.
        const columns = row.content.length;
        const lazy = r > 0 && cells.length === 1 && !open && !close;
        const layout = { ...(lazy ? { lazy: true } : { edges: [open, close] }), ...(cells.length > columns ? { overflow: cells.slice(columns) } : {}), ...(cells.length < columns ? { cells: cells.length } : {}) };
        return { ...row, attrs: layout, content: row.content.map((cell, c) => (cells[c] === undefined ? cell : { ...cell, attrs: { ...cell.attrs, padding: paddingOf(cells[c]), ...(r === 0 ? { delimiter: written[c] ?? null } : {}) } })) };
      }),
    };
  },
  renderMarkdown: (node, helpers) => {
    const rows = node.content ?? [];
    if (!rows.length) return '';
    let edges = rows.find(row => row.attrs?.edges)?.attrs.edges ?? ['|', '|'];
    const lines = rows.map((row, rowIndex) => {
      edges = row.attrs?.edges ?? edges;
      const cells = (row.content ?? []).flatMap(cell => {
        const text = (cell.content ?? []).map(block => (block.content?.length ? helpers.renderChildren(block.content) : '')).join('<br>').trim().replace(/\r?\n/g, '<br>').replace(/\\.|\|/g, match => (match === '|' ? '\\|' : match));
        // GFM has no merged cells: a span pasted from a web page keeps its text and leaves blanks beside it.
        return [padded(text, cell.attrs?.padding), ...Array((cell.attrs?.colspan ?? 1) - 1).fill('  ')];
      });
      // A short row ends where it did, unless the cells it left out have been filled in. A header row needs them all.
      const short = row.attrs?.cells;
      if (short != null && rowIndex) while (cells.length > short && !cells.at(-1).trim()) cells.pop();
      if (row.attrs?.overflow) cells.push(...row.attrs.overflow);
      // The header row always has pipes, also when a row written without them takes its place.
      if (rowIndex && row.attrs?.lazy && cells.length === 1 && LAZY_ROW.test(cells[0])) return { cells, open: '', close: '' };
      // Without outer pipes a line of one cell, or an empty edge cell, would stop being a table row.
      const bare = cells.length < 2 || !cells[0].trim() || !cells.at(-1).trim();
      return { cells, open: edges[0] || (bare ? '|' : ''), close: edges[1] || (bare ? '|' : '') };
    });
    const columns = (rows[0].content ?? []).flatMap(cell => [{ align: cell.attrs?.align ?? null, written: cell.attrs?.delimiter }, ...Array((cell.attrs?.colspan ?? 1) - 1).fill({ align: null })]);
    const [header, ...body] = lines.map(line => `${line.open}${line.cells.join('|')}${line.close}`);
    return [header, delimiterLine(node.attrs?.delimiter, columns, lines[0]), ...body].join('\n');
  },
});

const Row = TableRow.extend({
  addAttributes() {
    return { ...this.parent?.(), edges: layoutAttribute, overflow: layoutAttribute, cells: layoutAttribute, lazy: layoutAttribute };
  },
});

// A GFM cell is one line of text, so the schema holds one paragraph; lists or headings cannot get in and be lost.
const cell = Base => Base.extend({
  content: 'paragraph',
  addAttributes() {
    return { ...this.parent?.(), padding: layoutAttribute, delimiter: layoutAttribute };
  },
});

// Enter breaks the line inside a cell, since the cell cannot hold a second paragraph.
const Cell = cell(TableCell).extend({
  addKeyboardShortcuts() {
    return { Enter: () => (this.editor.isActive('tableCell') || this.editor.isActive('tableHeader') ? this.editor.commands.setHardBreak() : false) };
  },
});

// No node view: renderHTML above draws the table, so attribute changes reach the DOM.
export const tableExtensions = [StyledTable.extend({ addNodeView: () => null }), Row, cell(TableHeader), Cell];
