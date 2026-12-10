// Quote-led re-anchoring of a proposal on a new version of its file, and the block-level 3-way difference the
// "changed outside" screen shows. The quote decides; offsets are only computed from where the quote is found.
import { createHash } from 'node:crypto';
import { isBlockProtected } from './dialect.ts';
import { decodeStrict, hasBom, splitFrontmatterBytes } from './encoding.ts';
import type { DialectProfile } from './model.ts';

export interface Section {
  index: number;
  heading: string;
  section_id: string;
  section_sha: string;
  content: string;
  /** UTF-16 offsets into the markdown that was split. */
  start: number;
  end: number;
}

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const sectionId = (index: number, heading: string) => `s-${sha(`${index}\0${heading}`).slice(0, 16)}`;

/** Splits at headings outside code fences. The same rules and ids as reviewSections() in apps/editor/review.mjs. */
export function splitSections(markdown: string): Section[] {
  const sections: Section[] = [];
  let current: { index: number; heading: string; lines: string[]; start: number } | null = null;
  let offset = 0;
  let fence: { character: string; length: number } | null = null;
  const flush = () => {
    if (!current) return;
    const content = current.lines.join('\n').replace(/[\r\n]+$/, '');
    sections.push({ index: current.index, heading: current.heading, section_id: sectionId(current.index, current.heading), section_sha: sha(content), content, start: current.start, end: current.start + content.length });
  };
  const keep = (line: string) => {
    if (current) current.lines.push(line);
    else if (line.trim()) current = { index: 0, heading: '本文', lines: [line], start: offset };
  };
  for (const raw of markdown.split('\n')) {
    // Rules see the line without its CR; content and offsets keep it.
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      const closing = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (closing && closing[1][0] === fence.character && closing[1].length >= fence.length) fence = null;
      keep(raw);
    } else if (marker && !(marker[1][0] === '`' && marker[2].includes('`'))) {
      fence = { character: marker[1][0], length: marker[1].length };
      keep(raw);
    } else if (/^ {0,3}(#{1,6})(?:[ \t]+|$)(.*?)[ \t]*#*[ \t]*$/.test(line)) {
      flush();
      current = { index: sections.length, heading: line.trim() || '本文', lines: [raw], start: offset };
    } else keep(raw);
    offset += raw.length + 1;
  }
  flush();
  if (!sections.length) sections.push({ index: 0, heading: '本文', section_id: sectionId(0, '本文'), section_sha: sha(markdown), content: markdown, start: 0, end: markdown.length });
  return sections;
}

export type StaleReason = 'quote_missing' | 'quote_not_unique' | 'node_gone';
export type ReanchorResult =
  | { status: 'anchored'; section_id: string; utf8_start: number; utf8_end: number; utf16_start: number; utf16_end: number }
  | { status: 'stale'; reason: StaleReason };

const stale = (reason: StaleReason): ReanchorResult => ({ status: 'stale', reason });

/** Non-overlapping occurrences of `quote` in text[from, to), as review.mjs counts them. */
function occurrences(text: string, quote: string, from: number, to: number): number[] {
  const hits: number[] = [];
  for (let i = text.indexOf(quote, from); i >= 0 && i + quote.length <= to; i = text.indexOf(quote, i + quote.length)) hits.push(i);
  return hits;
}

/** The blank-line separated blocks of `text` that overlap [start, end), joined. */
function enclosingBlocks(text: string, start: number, end: number): string {
  const separator = /\n(?:[ \t]*\r?\n)+/g;
  const parts: string[] = [];
  let blockStart = 0;
  for (let m = separator.exec(text); ; m = separator.exec(text)) {
    const blockEnd = m ? m.index : text.length;
    if (blockEnd > start && blockStart < end) parts.push(text.slice(blockStart, blockEnd));
    if (!m || blockStart >= end) break;
    blockStart = m.index + m[0].length;
  }
  return parts.join('\n\n');
}

/**
 * Finds `expectedBefore` in the new bytes: exactly once in the section `sectionId` when that section still exists,
 * otherwise exactly once in the whole file. Offsets count from the start of the file, BOM included (3 bytes, 1 code unit).
 */
export function reanchorProposal({ bytes, expectedBefore, sectionId: wanted, dialectProfile }: { bytes: Uint8Array; expectedBefore: string; sectionId?: string; dialectProfile: DialectProfile }): ReanchorResult {
  if (expectedBefore === '') return stale('quote_missing');
  const decoded = decodeStrict(bytes);
  const bomChars = hasBom(bytes) ? 1 : 0;
  const { frontmatter } = splitFrontmatterBytes(bytes);
  const bodyStart = bomChars + (frontmatter ? decodeStrict(frontmatter).length : 0);
  const body = decoded.slice(bodyStart);
  const sections = splitSections(body);
  const target = wanted ? sections.find(s => s.section_id === wanted) : undefined;
  const hits = target ? occurrences(decoded, expectedBefore, bodyStart + target.start, bodyStart + target.end) : occurrences(decoded, expectedBefore, bomChars, decoded.length);
  if (hits.length === 0) return stale('quote_missing');
  if (hits.length > 1) return stale('quote_not_unique');
  const utf16_start = hits[0];
  const utf16_end = utf16_start + expectedBefore.length;
  if (utf16_start < bodyStart) return stale('node_gone');
  if (isBlockProtected(enclosingBlocks(body, utf16_start - bodyStart, utf16_end - bodyStart), dialectProfile)) return stale('node_gone');

  const utf8_start = Buffer.byteLength(decoded.slice(0, utf16_start), 'utf8');
  const utf8_end = utf8_start + Buffer.byteLength(expectedBefore, 'utf8');
  if (decoded.slice(utf16_start, utf16_end) !== expectedBefore || Buffer.from(bytes.subarray(utf8_start, utf8_end)).toString('utf8') !== expectedBefore) {
    throw new Error('reanchorProposal: offsets do not select the quote');
  }
  const at = utf16_start - bodyStart;
  const section = sections.find(s => s.start <= at && at < s.end) ?? target ?? sections[0];
  return { status: 'anchored', section_id: section.section_id, utf8_start, utf8_end, utf16_start, utf16_end };
}

export type ThreeWayStatus = 'unchanged' | 'external_only' | 'author_only' | 'conflict';
export interface ThreeWayBlock { status: ThreeWayStatus; base: string; external: string; author: string }

const blocksOf = (text: string) => text.replace(/\r\n?/g, '\n').split(/\n{2,}/).map(b => b.trim()).filter(Boolean);

/** For each block of `a`, the index of the block of `b` it is paired with by the longest common subsequence, or -1. */
function lcsMatch(a: string[], b: string[]): number[] {
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const match = new Array<number>(a.length).fill(-1);
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (a[i] === b[j]) { match[i++] = j++; }
    else if (lcs[i + 1][j] >= lcs[i][j + 1]) i++;
    else j++;
  }
  return match;
}

function classify(base: string[], ext: string[], mine: string[]): ThreeWayBlock {
  const chunk = { base: base.join('\n\n'), external: ext.join('\n\n'), author: mine.join('\n\n') };
  const status: ThreeWayStatus = chunk.external === chunk.author ? 'unchanged' : chunk.external === chunk.base ? 'author_only'
    : chunk.author === chunk.base ? 'external_only' : 'conflict';
  return { status, ...chunk };
}

/**
 * Block-level diff3 of the common ancestor, the version changed outside and the author's version. `unchanged` means both
 * sides hold the same text (including the same change made on both sides); `conflict` means they changed it differently.
 */
export function threeWayBlockDiff({ baseText, externalText, authorText }: { baseText: string; externalText: string; authorText: string }): { blocks: ThreeWayBlock[]; hasConflicts: boolean } {
  const base = blocksOf(baseText), ext = blocksOf(externalText), mine = blocksOf(authorText);
  const toExt = lcsMatch(base, ext), toMine = lcsMatch(base, mine);
  const blocks: ThreeWayBlock[] = [];
  let i = 0, j = 0, k = 0;
  for (let p = 0; p <= base.length; p++) {
    const anchor = p === base.length || (toExt[p] >= j && toMine[p] >= k);
    if (!anchor) continue;
    const je = p === base.length ? ext.length : toExt[p];
    const ke = p === base.length ? mine.length : toMine[p];
    // Where all three have the same number of blocks, the blocks are paired one to one (edits in place); otherwise the
    // whole stretch is one chunk.
    const n = p - i;
    const groups = n > 1 && je - j === n && ke - k === n ? Array.from({ length: n }, (_, x) => [i + x, i + x + 1, j + x, j + x + 1, k + x, k + x + 1])
      : p > i || je > j || ke > k ? [[i, p, j, je, k, ke]] : [];
    for (const [b0, b1, e0, e1, m0, m1] of groups) blocks.push(classify(base.slice(b0, b1), ext.slice(e0, e1), mine.slice(m0, m1)));
    if (p < base.length) blocks.push({ status: 'unchanged', base: base[p], external: ext[je], author: mine[ke] });
    i = p + 1; j = je + 1; k = ke + 1;
  }
  return { blocks, hasConflicts: blocks.some(b => b.status === 'conflict') };
}
