// Apple Notes HTML (what note.body() returns) to Markdown. No dependencies and no DOM: a small tolerant parser builds a
// tree, the tree is repaired the way Notes breaks it (lists outside their item), and one pass renders Markdown. The same
// input always gives the same bytes. Nothing here reads or writes files.
import { sha256Hex, type DialectProfile } from '../model.ts';

export interface AppleNoteAttachment { name: string; contentType?: string }
export interface ExtractedImage { filename: string; mimeType: string; bytes: Uint8Array; sha256: string }
export interface HtmlToMarkdownInput { name: string; htmlBody: string; attachments?: readonly AppleNoteAttachment[] }
export interface HtmlToMarkdownOptions {
  dialectProfile: DialectProfile;
  /** Folder of the extracted images, relative to the note's .md. Default `attachments`. */
  attachmentDir?: string;
}
export interface HtmlToMarkdownResult {
  /** The whole .md: frontmatter, `# name`, body and notes. Ends with one newline. */
  markdown: string;
  /** The note's name as the `title` frontmatter and the heading give it: control characters and space runs made one space. */
  title: string;
  warnings: string[];
  /** Underlines, colors, fonts and strike-throughs that Markdown cannot keep. */
  droppedFormattingCount: number;
  extractedImages: ExtractedImage[];
  /** Attachments left in Apple Notes, named in the note's last paragraph. */
  unextractedAttachments: string[];
  /** SHA-256 of the HTML as Notes gave it. */
  rawHash: string;
  /** SHA-256 of `markdown`. */
  markdownHash: string;
  /**
   * SHA-256 of the Markdown in NFC with LF line ends and no trailing spaces, rendered with the default attachment folder
   * and followed by each image's SHA-256: the same note gives the same value whatever folder its images go to.
   */
  normalizedHash: string;
}

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const CHECK_STATE_UNKNOWN = 'チェック状態は取込できませんでした';
export const ATTACHMENTS_LEFT = '以下の添付ファイルは Apple Notes に残っています:';
export const TABLE_AS_LIST = '表は Thymer で保てないため、行ごとの箇条書きに変換しました。';

// Raster formats only: an SVG or HTML "image" can run script where it is opened.
const IMAGE_TYPES: Record<string, { ext: string; magic: (b: Uint8Array) => boolean }> = {
  'image/png': { ext: 'png', magic: b => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  'image/jpeg': { ext: 'jpg', magic: b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/gif': { ext: 'gif', magic: b => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 },
  'image/webp': { ext: 'webp', magic: b => String.fromCharCode(...b.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...b.subarray(8, 12)) === 'WEBP' },
};

// ---- parsing ---------------------------------------------------------------------------------------------------------

interface El { tag: string; attrs: Record<string, string>; children: Node[] }
type Node = El | string;

const VOID = new Set(['br', 'img', 'hr', 'meta', 'link', 'input', 'col', 'wbr', 'source', 'area', 'base', 'param']);
const SKIP = new Set(['script', 'style', 'head', 'title', 'template', 'noscript', 'object', 'iframe', 'svg', 'math']);
const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ', zwj: '', zwnj: '', shy: '' };

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});?/gi, (whole, ref: string) => {
    if (ref[0] !== '#') return NAMED[ref.toLowerCase()] ?? whole;
    const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '�';
  });
}

const TOKEN = /<!--[\s\S]*?(?:-->|$)|<![^>]*>?|<\?[^>]*>?|<\/([a-zA-Z][a-zA-Z0-9-]*)[^>]*>?|<([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*\/?>|[^<]+|</g;
const ATTR = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

function parseHtml(html: string): El {
  const root: El = { tag: '#root', attrs: {}, children: [] };
  const stack: El[] = [root];
  let skipping: string | null = null;
  for (const m of html.matchAll(TOKEN)) {
    const [whole, closeTag, openTag, rawAttrs] = m;
    if (skipping) {
      if (closeTag?.toLowerCase() === skipping) skipping = null;
      continue;
    }
    const top = stack[stack.length - 1];
    if (openTag) {
      const tag = openTag.toLowerCase();
      if (SKIP.has(tag)) { if (!whole.endsWith('/>')) skipping = tag; continue; }
      const attrs: Record<string, string> = {};
      for (const a of (rawAttrs ?? '').matchAll(ATTR)) attrs[a[1].toLowerCase()] = decodeEntities(a[2] ?? a[3] ?? a[4] ?? '');
      // A new item closes the open one, as a browser does.
      if (tag === 'li' && top.tag === 'li') stack.pop();
      const el: El = { tag, attrs, children: [] };
      stack[stack.length - 1].children.push(el);
      // `<b/>` and the like close themselves; left open they would swallow the rest of the note.
      if (!VOID.has(tag) && !whole.endsWith('/>')) stack.push(el);
    } else if (closeTag) {
      const tag = closeTag.toLowerCase();
      const at = stack.map(e => e.tag).lastIndexOf(tag);
      if (at > 0) stack.length = at;
    } else if (!whole.startsWith('<!') && !whole.startsWith('<?') || whole === '<') {
      top.children.push(decodeEntities(whole));
    }
  }
  return root;
}

const isEl = (n: Node): n is El => typeof n !== 'string';
// Not a type guard: El is also what a false result leaves, which a guard would narrow to never.
const isList = (n: Node): boolean => isEl(n) && (n.tag === 'ul' || n.tag === 'ol');

/** Notes sometimes puts a nested list beside its item instead of inside it: move each such list into the item before it. */
function normalizeLists(el: El): void {
  if (el.tag === 'ul' || el.tag === 'ol') {
    const fixed: Node[] = [];
    for (const child of el.children) {
      const prev = [...fixed].reverse().find(isEl);
      if (isList(child) && prev?.tag === 'li') prev.children.push(child);
      else if (isList(child)) fixed.push({ tag: 'li', attrs: {}, children: [child] });
      else if (typeof child === 'string' && child.trim() === '') continue;
      else fixed.push(child);
    }
    el.children = fixed;
  }
  for (const child of el.children) if (isEl(child)) normalizeLists(child);
}

// ---- rendering -------------------------------------------------------------------------------------------------------

// Markers for image links: replaced by the folder at the end, so the hash can be taken with a fixed one.
const IMG_OPEN = '', IMG_CLOSE = '';
const ZERO_WIDTH = /[\u200b-\u200d\ufeff]/g;
const cleanText = (s: string) => s.replace(/ /g, ' ').replace(ZERO_WIDTH, '');

interface Ctx {
  profile: DialectProfile;
  bold: boolean;
  italic: boolean;
  checklist: boolean;
  state: {
    warnings: Set<string>;
    dropped: number;
    images: ExtractedImage[];
    left: string[];
    unknownChecks: number;
  };
}

const hasClass = (el: El, re: RegExp) => (el.attrs.class ?? '').split(/\s+/).some(c => re.test(c));
const STYLED = /(?:color|font|background|text-decoration)\s*:/i;

/** Characters that would make emphasis, code, raw HTML or a link (brackets) anywhere in text. */
function escapeText(text: string): string {
  return text.replace(/[\\*_`<[\]]/g, c => `\\${c}`);
}
function escapeLineStarts(block: string): string {
  return block.split('\n').map(line => line.replace(/^(\s*)(#{1,6}(?=\s|$)|>|[-+](?=\s)|\d{1,9}(?=[.)]\s)|={3,}\s*$|-{3,}\s*$)/, '$1\\$2')).join('\n');
}

function wrap(inner: string, marker: string): string {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner)!;
  return m[2] ? `${m[1]}${marker}${m[2]}${marker}${m[3]}` : inner;
}

function extractImage(src: string, alt: string, ctx: Ctx): string {
  const m = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)(?:;[^,;]*)*?(;base64)?,([\s\S]*)$/i.exec(src.trim());
  const label = cleanText(alt).trim() || 'image';
  const type = m?.[1].toLowerCase().replace('image/jpg', 'image/jpeg');
  const kind = type ? IMAGE_TYPES[type] : undefined;
  if (!m || !type) { ctx.state.left.push(label); return ''; }
  if (!kind || !m[2]) {
    ctx.state.warnings.add(`${type} は取り込まない形式のため、本文に入れませんでした`);
    ctx.state.left.push(`${label} (${type})`);
    return '';
  }
  const data = m[3].replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data) || data.length % 4 === 1 || Math.floor(data.length * 3 / 4) > MAX_IMAGE_BYTES + 3) {
    ctx.state.warnings.add('取り込めない画像がありました（壊れているか 10 MiB を超えています）');
    ctx.state.left.push(label);
    return '';
  }
  const bytes = new Uint8Array(Buffer.from(data, 'base64'));
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES || !kind.magic(bytes)) {
    ctx.state.warnings.add('取り込めない画像がありました（壊れているか 10 MiB を超えています）');
    ctx.state.left.push(label);
    return '';
  }
  const n = ctx.state.images.length + 1;
  const filename = `img-${String(n).padStart(2, '0')}.${kind.ext}`;
  ctx.state.images.push({ filename, mimeType: type, bytes, sha256: sha256Hex(bytes) });
  return `![](${IMG_OPEN}${filename}${IMG_CLOSE})`;
}

/** Inline content as one string; block elements inside it are joined by line breaks. */
function inline(nodes: Node[], ctx: Ctx): string {
  let out = '';
  for (const node of nodes) {
    if (typeof node === 'string') { out += escapeText(cleanText(node).replace(/[ \t\r\n\f]+/g, ' ')); continue; }
    const { tag } = node;
    if (tag === 'br') { out += '\n'; continue; }
    if (tag === 'img') { out += extractImage(node.attrs.src ?? '', node.attrs.alt ?? '', ctx); continue; }
    if (tag === 'input') continue;
    if (isList(node) || tag === 'table') { out += `\n${blocks([node], ctx).join('\n')}\n`; continue; }
    if (tag === 'b' || tag === 'strong') { out += ctx.bold ? inline(node.children, ctx) : wrap(inline(node.children, { ...ctx, bold: true }), '**'); continue; }
    if (tag === 'i' || tag === 'em') { out += ctx.italic ? inline(node.children, ctx) : wrap(inline(node.children, { ...ctx, italic: true }), '*'); continue; }
    if (tag === 'tt' || tag === 'code') {
      const text = textOf(node);
      out += text.includes('`') ? escapeText(text) : text ? `\`${text}\`` : '';
      continue;
    }
    if (tag === 'a') {
      const text = inline(node.children, ctx), href = (node.attrs.href ?? '').trim();
      out += /^(?:https?:|mailto:)[^\s()<>]*$/i.test(href) && text.trim() ? `[${text}](${href})` : text;
      continue;
    }
    if (tag === 'u' || tag === 's' || tag === 'strike' || tag === 'del' || tag === 'font' || (tag === 'span' && STYLED.test(node.attrs.style ?? ''))) ctx.state.dropped++;
    const inner = inline(node.children, ctx);
    out += BLOCK.has(tag) ? `\n${inner}\n` : inner;
  }
  return out;
}

const textOf = (node: Node): string => typeof node === 'string' ? cleanText(node).replace(/\s+/g, ' ') : node.tag === 'br' ? ' ' : node.children.map(textOf).join('');
const preTextOf = (node: Node): string => typeof node === 'string' ? cleanText(node).replace(/\r\n?/g, '\n') : node.tag === 'br' ? '\n' : node.children.map(preTextOf).join('');

const BLOCK = new Set(['div', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'table', 'tr', 'td', 'th', 'thead', 'tbody', 'tfoot', 'pre', 'blockquote', 'hr', 'body', 'html', 'section', 'article']);

/** A paragraph's lines: trimmed, runs of empty lines (consecutive <br>) are a paragraph break. */
function paragraphs(text: string): string[] {
  const out: string[] = [];
  let current: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '') { if (current.length) out.push(current.join('\n')); current = []; continue; }
    current.push(line);
  }
  if (current.length) out.push(current.join('\n'));
  return out.map(escapeLineStarts);
}

/** One list (and the lists inside it) as lines with two spaces per level. */
function listLines(list: El, ctx: Ctx, depth: number): string[] {
  const ordered = list.tag === 'ol';
  const checklist = ctx.checklist || hasClass(list, /checklist/i);
  const lines: string[] = [];
  let n = 0;
  for (const item of list.children) {
    if (!isEl(item) || item.tag !== 'li') {
      const text = typeof item === 'string' ? item.trim() : textOf(item).trim();
      if (text) lines.push(`${'  '.repeat(depth)}- ${escapeText(text)}`);
      continue;
    }
    n++;
    const nested = item.children.filter((c): c is El => isList(c));
    const own = item.children.filter(c => !isList(c));
    const text = paragraphs(inline(own, { ...ctx, checklist: false })).join(' ').replace(/\n/g, ' ');
    let marker = ordered ? `${n}.` : '-';
    let suffix = '';
    if (checklist || checkState(item) !== null) {
      const state = checkState(item);
      if (state === null) { ctx.state.unknownChecks++; suffix = `（${CHECK_STATE_UNKNOWN}）`; }
      marker = `- [${state ? 'x' : ' '}]`;
    }
    lines.push(`${'  '.repeat(depth)}${marker} ${text}${suffix}`.trimEnd());
    for (const sub of nested) lines.push(...listLines(sub, { ...ctx, checklist: false }, depth + 1));
  }
  return lines;
}

/** true / false when the item says whether it is done, null when it does not. */
function checkState(li: El): boolean | null {
  const a = li.attrs;
  if ('checked' in a || a['aria-checked'] === 'true' || a['data-checked'] === 'true' || hasClass(li, /^(?:checked|done|completed)$/i)) return true;
  if (a['aria-checked'] === 'false' || a['data-checked'] === 'false' || hasClass(li, /^(?:unchecked|todo)$/i)) return false;
  const box = li.children.find((c): c is El => isEl(c) && c.tag === 'input' && (c.attrs.type ?? '').toLowerCase() === 'checkbox');
  return box ? 'checked' in box.attrs : null;
}

function rowsOf(table: El): string[][] {
  const rows: string[][] = [];
  const visit = (el: El) => {
    for (const c of el.children) {
      if (!isEl(c)) continue;
      if (c.tag === 'tr') rows.push(c.children.filter((d): d is El => isEl(d) && (d.tag === 'td' || d.tag === 'th')).map(d => textOf(d).trim()));
      else if (c.tag !== 'table') visit(c);
    }
  };
  visit(table);
  return rows.filter(r => r.length > 0);
}

function tableBlock(table: El, ctx: Ctx): string[] {
  const rows = rowsOf(table);
  if (rows.length === 0) return [];
  if (ctx.profile === 'thymer') {
    // Thymer cannot keep a pipe table: each row is an item, its cells are sub-items labelled by the first row.
    ctx.state.warnings.add(TABLE_AS_LIST);
    const cell = (s: string) => escapeText(s.replace(/\|/g, '｜'));
    const [head, ...body] = rows;
    const lines = body.length === 0
      ? head.map(c => `- ${cell(c)}`)
      : body.flatMap(row => [`- ${cell(row[0] ?? '')}`.trimEnd(), ...row.slice(1).map((c, i) => `  - ${head[i + 1] ? `${cell(head[i + 1])}: ` : ''}${cell(c)}`.trimEnd())]);
    return [escapeLineStarts(`（${TABLE_AS_LIST}）`), lines.join('\n')];
  }
  const width = Math.max(...rows.map(r => r.length));
  const cell = (s: string) => escapeText(s).replace(/\|/g, '\\|');
  const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => cell(r[i] ?? '')).join(' | ')} |`;
  return [[line(rows[0]), `|${' --- |'.repeat(width)}`, ...rows.slice(1).map(line)].join('\n')];
}

/** Block content as Markdown blocks, to be joined by blank lines. */
function blocks(nodes: Node[], ctx: Ctx): string[] {
  const out: string[] = [];
  let pending: Node[] = [];
  const flush = () => { if (pending.length) out.push(...paragraphs(inline(pending, ctx))); pending = []; };
  for (const node of nodes) {
    if (!isEl(node) || !BLOCK.has(node.tag) || node.tag === 'td' || node.tag === 'th' || node.tag === 'tr' || node.tag === 'li') { pending.push(node); continue; }
    flush();
    const { tag } = node;
    if (/^h[1-6]$/.test(tag)) {
      const text = paragraphs(inline(node.children, ctx)).join(' ').replace(/\n/g, ' ');
      if (text) out.push(`${'#'.repeat(Number(tag[1]))} ${text}`);
    } else if (isList(node)) out.push(listLines(node as El, ctx, 0).join('\n'));
    else if (tag === 'table') out.push(...tableBlock(node, ctx));
    else if (tag === 'hr') out.push('---');
    else if (tag === 'pre') {
      const text = node.children.map(preTextOf).join('').replace(/^\n|\n$/g, '');
      const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(f => f[0].length + 1)));
      if (text) out.push(`${fence}\n${text}\n${fence}`);
    } else if (tag === 'blockquote') {
      const inner = blocks(node.children, ctx);
      if (inner.length) out.push(inner.join('\n\n').split('\n').map(l => (l ? `> ${l}` : '>')).join('\n'));
    } else {
      if (tag === 'div' && STYLED.test(node.attrs.style ?? '')) ctx.state.dropped++;
      out.push(...blocks(node.children, ctx));
    }
  }
  flush();
  return out;
}

// ---- the document ----------------------------------------------------------------------------------------------------

/** The text a reader sees in a block, for comparing a first line with the note's name. */
const plainOf = (block: string) => block.replace(/^#{1,6}\s+/, '').replace(/\*\*|\\(?=[\\*_`<#>+\-=.)])/g, '').trim();

/** NFC, LF, no spaces at line ends: what normalizedHash is taken over. */
export const normalizeMarkdown = (text: string): string => text.normalize('NFC').replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '');

const yamlString = (s: string) => JSON.stringify(s);

export function htmlToMarkdown(input: HtmlToMarkdownInput, options: HtmlToMarkdownOptions): HtmlToMarkdownResult {
  const name = cleanText(input.name).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim() || 'Untitled';
  const tree = parseHtml(input.htmlBody);
  normalizeLists(tree);
  const ctx: Ctx = {
    profile: options.dialectProfile, bold: false, italic: false, checklist: false,
    state: { warnings: new Set(), dropped: 0, images: [], left: [], unknownChecks: 0 },
  };
  const body = blocks(tree.children, ctx).map(b => b.split('\n').map(l => l.trimEnd()).join('\n')).filter(b => b.trim() !== '');
  if (body.length && plainOf(body[0].split('\n')[0]) === name) {
    const rest = body[0].split('\n').slice(1).join('\n').trim();
    if (rest) body[0] = rest; else body.shift();
  }
  if (ctx.state.unknownChecks) ctx.state.warnings.add(`${ctx.state.unknownChecks} 件の項目は${CHECK_STATE_UNKNOWN}`);

  // Attachments Notes lists that no extracted image accounts for, in the order Notes gives them.
  let images = ctx.state.images.length;
  const left = [...ctx.state.left];
  for (const a of input.attachments ?? []) {
    const label = cleanText(a.name).replace(/[\u0000-\u001f\u007f]/g, ' ').trim() || 'attachment';
    if (/^image\/(?:png|jpe?g|gif|webp)$/i.test(a.contentType ?? '') && images > 0) { images--; continue; }
    left.push(label);
  }
  if (left.length) {
    body.push([ATTACHMENTS_LEFT, ...left.map(l => `- ${escapeText(l)}`)].join('\n'));
    ctx.state.warnings.add(`${left.length} 件の添付ファイルは Apple Notes に残っています`);
  }

  const render = (dir: string) => {
    // Collapse excess blank lines outside fenced code blocks while keeping vertical whitespace inside <pre> verbatim.
    const normalizedBody = body.map(b => (/^`{3,}\n/.test(b) ? b : b.replace(/\n{3,}/g, '\n\n')));
    const text = [`---\ntitle: ${yamlString(name)}\n---`, `# ${escapeText(name)}`, ...normalizedBody].join('\n\n')
      .replace(new RegExp(`${IMG_OPEN}([^${IMG_CLOSE}]*)${IMG_CLOSE}`, 'g'), (_, file: string) => `${dir}/${file}`);
    return `${text.trimEnd()}\n`;
  };
  const dir = (options.attachmentDir ?? 'attachments').replace(/\/+$/, '');
  const markdown = render(dir);
  const canonical = normalizeMarkdown(render('attachments')) + ctx.state.images.map(i => `\n${i.sha256}`).join('');
  return {
    markdown,
    title: name,
    warnings: [...ctx.state.warnings],
    droppedFormattingCount: ctx.state.dropped,
    extractedImages: ctx.state.images,
    unextractedAttachments: left,
    rawHash: sha256Hex(input.htmlBody),
    markdownHash: sha256Hex(markdown),
    normalizedHash: sha256Hex(canonical),
  };
}
