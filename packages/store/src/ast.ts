// A small, deterministic block parser for read_doc_ast and propose_patch. It splits the body into the blocks CommonMark
// knows (headings, paragraphs, lists, quotes, code, tables, rules, HTML) without an outside parser, and gives every block
// exact offsets from the start of the file: UTF-8 bytes and UTF-16 code units, BOM and frontmatter included.
import { createHash } from 'node:crypto';
import { isBlockProtected, type ProtectedReason } from './dialect.ts';
import { decodeStrict, hasBom, inspectEncoding, splitFrontmatterBytes } from './encoding.ts';
import type { AstNodeType, DialectProfile, Encoding } from './model.ts';
import { splitSections } from './reanchor.ts';

export type DocAstNodeType = Exclude<AstNodeType, 'frontmatter'>;
export interface AstRange { utf8_start: number; utf8_end: number; utf16_start: number; utf16_end: number; line_start: number; line_end: number }
export interface DocAstNode {
  node_id: string;
  parent_id: string | null;
  type: DocAstNodeType;
  section_id: string;
  section_sha: string;
  range: AstRange;
  /** SHA-256 of the node's raw bytes. */
  text_hash: string;
  editable: boolean;
  protected_reason?: ProtectedReason;
  /** The node's raw text, CR included. */
  text: string;
}
export interface AstSection { section_id: string; section_sha: string; heading: string; utf16_start: number; utf16_end: number }
export interface ParsedDocumentAst {
  /** The whole file decoded; a BOM stays as U+FEFF, so UTF-16 offsets index this string. */
  text: string;
  encoding: Encoding;
  frontmatter: { present: boolean; raw: string };
  body_offset: { utf8: number; utf16: number };
  sections: AstSection[];
  /** Parents before their children, in document order. */
  nodes: DocAstNode[];
}

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

interface Line { text: string; start16: number; end16: number; utf8Start: number; utf8End: number; no: number }
interface Block { type: DocAstNodeType; from: number; to: number; children?: Block[] }

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const ATX = /^ {0,3}#{1,6}(?:[ \t]+|$)/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const SETEXT = /^ {0,3}(?:=+|-+)[ \t]*$/;
const HTML_START = /^ {0,3}<(?:!--|\/?[A-Za-z][A-Za-z0-9-]*(?:[\s/>]|$))/;
const QUOTE = /^ {0,3}>/;
const LIST = /^( {0,3})(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/;
const INDENTED = /^(?: {4}|\t)/;
const TABLE_ROW = /^ {0,3}\S.*\|/;
const TABLE_RULE = /^ {0,3}(?:\|[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?|:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?)[ \t]*$/;

const blank = (line: Line | undefined) => line !== undefined && line.text.trim() === '';
const indentOf = (text: string) => /^[ \t]*/.exec(text)![0].replace(/\t/g, '    ').length;
const fenceOpens = (text: string) => {
  const m = FENCE_OPEN.exec(text);
  return m && !(m[1][0] === '`' && m[2].includes('`')) ? m[1] : null;
};
/** A line that ends a paragraph without a blank line before it. */
const interrupts = (text: string) => ATX.test(text) || fenceOpens(text) !== null || RULE.test(text) || QUOTE.test(text) || HTML_START.test(text)
  || /^ {0,3}(?:[-+*]|1[.)])[ \t]+\S/.test(text);

function parseBlocks(lines: Line[]): Block[] {
  const blocks: Block[] = [];
  let i = 0;
  const until = (from: number, keep: (line: Line) => boolean) => {
    let j = from;
    while (j + 1 < lines.length && keep(lines[j + 1])) j++;
    return j;
  };
  while (i < lines.length) {
    const text = lines[i].text;
    if (blank(lines[i])) { i++; continue; }
    let block: Block;
    const fence = fenceOpens(text);
    if (fence) {
      let j = i + 1;
      while (j < lines.length) {
        const close = FENCE_CLOSE.exec(lines[j].text);
        if (close && close[1][0] === fence[0] && close[1].length >= fence.length) break;
        j++;
      }
      block = { type: 'code', from: i, to: Math.min(j, lines.length - 1) };
    } else if (ATX.test(text)) block = { type: 'heading', from: i, to: i };
    else if (RULE.test(text)) block = { type: 'thematicBreak', from: i, to: i };
    else if (HTML_START.test(text)) {
      let to = i;
      if (/^ {0,3}<!--/.test(text)) { while (to + 1 < lines.length && !lines[to].text.includes('-->')) to++; }
      else to = until(i, line => !blank(line));
      block = { type: 'html', from: i, to };
    } else if (QUOTE.test(text)) block = { type: 'blockquote', from: i, to: until(i, line => !blank(line)) };
    else if (LIST.test(text)) block = parseList(lines, i);
    else if (INDENTED.test(text)) {
      let to = until(i, line => blank(line) || INDENTED.test(line.text));
      while (blank(lines[to])) to--;
      block = { type: 'code', from: i, to };
    } else if (TABLE_ROW.test(text) && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1].text)) {
      block = { type: 'table', from: i, to: until(i + 1, line => !blank(line) && line.text.includes('|')) };
    } else {
      let to = i;
      let type: DocAstNodeType = 'paragraph';
      while (to + 1 < lines.length && !blank(lines[to + 1])) {
        if (SETEXT.test(lines[to + 1].text)) { to++; type = 'heading'; break; }
        if (interrupts(lines[to + 1].text)) break;
        to++;
      }
      block = { type, from: i, to };
    }
    blocks.push(block);
    i = block.to + 1;
  }
  return blocks;
}

/** A list and its items. Lines indented past the marker, and lazy lines right after text, belong to the open item. */
function parseList(lines: Line[], from: number): Block {
  const base = LIST.exec(lines[from].text)![1].length;
  const isItem = (text: string) => { const m = LIST.exec(text); return m !== null && m[1].length < base + 2 && !RULE.test(text); };
  const ends = (text: string) => indentOf(text) < base + 2 && (ATX.test(text) || fenceOpens(text) !== null || RULE.test(text) || QUOTE.test(text));
  let to = from;
  for (let k = from + 1; k < lines.length; k++) {
    const line = lines[k];
    if (blank(line)) {
      let n = k + 1;
      while (blank(lines[n])) n++;
      if (n >= lines.length || !(isItem(lines[n].text) || indentOf(lines[n].text) > base)) break;
      k = n - 1;
      continue;
    }
    if (ends(line.text)) break;
    if (!isItem(line.text) && indentOf(line.text) <= base && blank(lines[k - 1])) break;
    to = k;
  }
  const children: Block[] = [];
  for (let k = from; k <= to; k++) {
    if (!isItem(lines[k].text) || (k > from && indentOf(lines[k].text) > base + 1)) continue;
    if (children.length) children[children.length - 1].to = k - 1;
    children.push({ type: 'listItem', from: k, to });
  }
  for (const child of children) while (blank(lines[child.to])) child.to--;
  return { type: 'list', from, to, children };
}

const normalized = (text: string) => text.replace(/\r\n?/g, '\n').normalize('NFC').trim();

/**
 * Parses a whole file. Offsets in every range count from the first byte of the file (a BOM is 3 bytes and 1 code unit),
 * so `bytes.subarray(utf8_start, utf8_end)` and `text.slice(utf16_start, utf16_end)` always hold the same characters.
 */
export function parseDocumentAst(bytes: Uint8Array, dialectProfile: DialectProfile): ParsedDocumentAst {
  const encoding = inspectEncoding(bytes);
  const text = decodeStrict(bytes);
  const split = splitFrontmatterBytes(bytes);
  const frontRaw = split.frontmatter ? decodeStrict(split.frontmatter) : '';
  const bodyUtf16 = (hasBom(bytes) ? 1 : 0) + frontRaw.length;
  const body = text.slice(bodyUtf16);

  const lines: Line[] = [];
  let no = (text.slice(0, bodyUtf16).match(/\n/g) ?? []).length + 1;
  for (let rel = 0, utf8 = split.end; rel <= body.length;) {
    const nl = body.indexOf('\n', rel);
    const raw = body.slice(rel, nl < 0 ? body.length : nl);
    const content = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const utf8Start = utf8;
    lines.push({ text: content, start16: bodyUtf16 + rel, end16: bodyUtf16 + rel + content.length, utf8Start, utf8End: utf8Start + Buffer.byteLength(content, 'utf8'), no });
    if (nl < 0) break;
    utf8 += Buffer.byteLength(raw, 'utf8') + 1;
    rel = nl + 1;
    no++;
  }

  const sections: AstSection[] = splitSections(body).map(s => ({ section_id: s.section_id, section_sha: s.section_sha, heading: s.heading, utf16_start: bodyUtf16 + s.start, utf16_end: bodyUtf16 + s.end }));
  const sectionAt = (at: number) => sections.reduce((found, s) => (s.utf16_start <= at ? s : found), sections[0]);
  const ordinals = new Map<string, number>();
  const nodes: DocAstNode[] = [];

  const emit = (block: Block, parent: DocAstNode | null) => {
    const first = lines[block.from], last = lines[block.to];
    const range: AstRange = { utf8_start: first.utf8Start, utf8_end: last.utf8End, utf16_start: first.start16, utf16_end: last.end16, line_start: first.no, line_end: last.no };
    const nodeText = text.slice(range.utf16_start, range.utf16_end);
    const section = sectionAt(range.utf16_start);
    const own = isBlockProtected(nodeText, dialectProfile);
    const reason = own ?? parent?.protected_reason;
    const type: DocAstNodeType = own && block.type !== 'html' && block.type !== 'listItem' ? 'protected' : block.type;
    const key = `${section.section_id}\0${type}`;
    const ord = ordinals.get(key) ?? 0;
    ordinals.set(key, ord + 1);
    const node: DocAstNode = {
      node_id: `n_${sha(`${section.section_id}\0${type}\0${ord}\0${normalized(nodeText)}`).slice(0, 16)}`,
      parent_id: parent?.node_id ?? null,
      type,
      section_id: section.section_id,
      section_sha: section.section_sha,
      range,
      text_hash: sha(bytes.subarray(range.utf8_start, range.utf8_end)),
      editable: !reason,
      ...(reason ? { protected_reason: reason } : {}),
      text: nodeText,
    };
    nodes.push(node);
    for (const child of block.children ?? []) emit(child, node);
  };
  for (const block of parseBlocks(lines)) emit(block, null);

  return {
    text,
    encoding,
    frontmatter: { present: split.frontmatter !== null, raw: frontRaw },
    body_offset: { utf8: split.end, utf16: bodyUtf16 },
    sections,
    nodes,
  };
}

/** The UTF-8 byte offset of a UTF-16 offset into `text`. */
export const utf8OffsetOf = (text: string, utf16: number): number => Buffer.byteLength(text.slice(0, utf16), 'utf8');

const MARKUP: Array<[string, RegExp]> = [
  ['heading', /(?:^|\n)[ \t]{0,3}#{1,6}(?:[ \t]|$)/gm],
  ['image', /!\[[^\]\n]*\]/g],
  ['link', /\[[^\]\n]*\]\([^)\n]*\)/g],
  ['code fence', /(?:^|\n)[ \t]{0,3}(?:`{3,}|~{3,})/g],
  ['emphasis', /\*\*|__/g],
];

/**
 * The kind of markup `replacement` adds that `expectedBefore` did not have (a heading, link, image, code fence or strong
 * emphasis), or null. A text patch may reword prose; it may not turn prose into structure.
 */
export function containsForbiddenMarkupChange(expectedBefore: string, replacement: string): string | null {
  for (const [kind, pattern] of MARKUP) {
    if ((replacement.match(pattern) ?? []).length > (expectedBefore.match(pattern) ?? []).length) return kind;
  }
  return null;
}
