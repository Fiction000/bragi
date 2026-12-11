// What the index keeps of one source file: the facts a list, its counts and its search need, read once from the bytes,
// so opening a list reads no files. Pure functions of the bytes and the path.
import path from 'node:path';
import { frontmatterLines, extractExternalId } from './dialect.ts';
import { hasBom, splitFrontmatterBytes } from './encoding.ts';
import { normalizeSearchText, sha256Hex, type DialectProfile, type Encoding, type FrontmatterMeta } from './model.ts';

/** Characters of body text kept as documents.summary. */
export const SUMMARY_CHARS = 160;
/** Placeholders kept per document; a list only shows how many there are and the first few. */
export const MAX_PLACEHOLDERS = 50;

export interface IndexedFields {
  title: string;
  /** Every Markdown heading's text, one per line: the FTS headings column. */
  headings: string;
  /** The text after the frontmatter: the FTS body column. */
  body: string;
  summary: string;
  word_count: number;
  placeholders: string[];
  external_id: string | null;
  encoding: Encoding;
  frontmatter: FrontmatterMeta;
  folder: string;
  file_name: string;
  slug: string;
  search_text: string;
}

const lenient = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });

/** The same name plain.mjs slugFor() gives a file: readable ASCII from the path plus 8 hex characters of its SHA-256. */
export function slugForPath(relativePath: string): string {
  const stem = relativePath.replace(/\.md$/i, '').normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  const hash = sha256Hex(relativePath).slice(0, 8);
  return stem ? `${stem}-${hash}` : `md-${hash}`;
}

/** Line endings and trailing newlines, read without refusing invalid UTF-8: the index describes every file it lists. */
function encodingOf(bytes: Uint8Array): Encoding {
  let lf = 0, crlf = 0, cr = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0d) { if (bytes[i + 1] === 0x0a) { crlf++; i++; } else cr++; }
    else if (bytes[i] === 0x0a) lf++;
  }
  let trailing = 0;
  for (let end = bytes.length; end > 0;) {
    if (bytes[end - 1] === 0x0a) end -= end >= 2 && bytes[end - 2] === 0x0d ? 2 : 1;
    else if (bytes[end - 1] === 0x0d) end -= 1;
    else break;
    trailing++;
  }
  return { charset: 'utf-8', bom: hasBom(bytes), eol: cr > 0 || (lf > 0 && crlf > 0) ? 'mixed' : crlf > 0 ? 'crlf' : 'lf', trailingNewlines: trailing };
}

const unquote = (s: string) => s.trim().replace(/^(["'])(.*)\1$/, '$2');

/** Top-level `key: scalar` pairs of the frontmatter, for display. Lists and nested values are left out. */
function frontmatterOf(bytes: Uint8Array): FrontmatterMeta {
  const split = splitFrontmatterBytes(bytes);
  const lines = frontmatterLines(bytes);
  // No prototype: keys such as constructor or __proto__ are ordinary keys here.
  const values: Record<string, unknown> = Object.create(null);
  for (const line of lines ?? []) {
    const m = /^([A-Za-z0-9_][A-Za-z0-9_-]*)[ \t]*:[ \t]*(.*?)\r?$/.exec(line);
    if (m && m[2] !== '' && !Object.hasOwn(values, m[1])) values[m[1]] = unquote(m[2]);
  }
  const title = Object.hasOwn(values, 'title') && typeof values.title === 'string' && values.title.trim() ? values.title.replace(/\s+/g, ' ').trim() : null;
  return {
    present: split.frontmatter !== null, byteStart: 0, byteEnd: split.end, status: 'ok', protectedKeys: [], title, values,
    revision: sha256Hex(split.frontmatter ?? new Uint8Array()).slice(0, 16),
  };
}

const HEADING = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t#]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** Headings outside fenced code, and prose lines with Markdown marks taken off, in order. */
function scan(body: string): { headings: string[]; prose: string[]; h1: string | null } {
  const headings: string[] = [];
  const prose: string[] = [];
  let h1: string | null = null;
  // The open fence: a closing fence uses the same character and is at least as long (CommonMark).
  let fence: string | null = null;
  for (const line of body.split(/\r\n|\r|\n/)) {
    const f = FENCE.exec(line);
    if (f) {
      if (fence === null) { fence = f[1]; continue; }
      if (f[1][0] === fence[0] && f[1].length >= fence.length && line.slice(line.indexOf(f[1]) + f[1].length).trim() === '') { fence = null; continue; }
    }
    if (fence !== null) continue;
    const h = HEADING.exec(line);
    if (h) {
      const text = h[2].trim();
      if (text) headings.push(text);
      if (text && h1 === null && h[1] === '#') h1 = text;
      continue;
    }
    const text = line
      .replace(/^ {0,3}(?:>[ \t]?)+/, '')
      .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/, '')
      .replace(/!?\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/g, (_, target: string, label?: string) => label ?? target)
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[*_~`]+/g, '')
      .trim();
    if (text && !/^(?:-{3,}|\*{3,}|_{3,}|\|?[ \t:|-]+\|?)$/.test(text)) prose.push(text);
  }
  return { headings, prose, h1 };
}

const isCjk = (c: number) => (c >= 0x3040 && c <= 0x30ff) || (c >= 0x3400 && c <= 0x4dbf) || (c >= 0x4e00 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff)
  || (c >= 0x31f0 && c <= 0x31ff) || (c >= 0xff66 && c <= 0xff9f) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0x1100 && c <= 0x11ff) || (c >= 0x3130 && c <= 0x318f)
  || (c >= 0x20000 && c <= 0x3ffff);
const LETTER = /[\p{L}\p{N}]/u;
const isWordChar = (c: number, ch: string) => (c < 0x80 ? (c >= 0x30 && c <= 0x39) || ((c | 0x20) >= 0x61 && (c | 0x20) <= 0x7a) : LETTER.test(ch));

/** Han, kana and Hangul characters count one each; other runs of letters and digits count as one word. */
export function countWords(text: string): number {
  let n = 0;
  let inWord = false;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (isCjk(c)) { n++; inWord = false; }
    else if (isWordChar(c, ch)) { if (!inWord) n++; inWord = true; }
    else inWord = false;
  }
  return n;
}

/** 〔…〕 placeholders left in the text, each once, in order. */
export function findPlaceholderMarks(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/〔[^〔〕\n]{1,200}〕/g)) { out.add(m[0]); if (out.size >= MAX_PLACEHOLDERS) break; }
  return [...out];
}

/** Every list and search field of one file. Never throws on content: a file that is not valid UTF-8 is read with U+FFFD. */
export function extractIndexedFields(bytes: Uint8Array, relativePath: string, profile: DialectProfile, known?: Encoding): IndexedFields {
  const rel = relativePath.normalize('NFC');
  const frontmatter = frontmatterOf(bytes);
  // byteEnd is past the BOM and the frontmatter (just past the BOM when there is no frontmatter).
  const body = lenient.decode(bytes.subarray(frontmatter.byteEnd));
  const { headings, prose, h1 } = scan(body);
  const file_name = path.posix.basename(rel);
  // The editor's rule (plain.mjs titleFor): the front matter title, else the first level-1 heading, else the file name.
  const title = frontmatter.title ?? h1 ?? file_name.replace(/\.mdx?$/i, '');
  const folder = path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel);
  const slug = slugForPath(rel);
  const flat = prose.join(' ').replace(/\s+/g, ' ');
  return {
    title, headings: headings.join('\n'), body, summary: [...flat].slice(0, SUMMARY_CHARS).join(''), word_count: countWords(`${headings.join(' ')} ${flat}`),
    placeholders: findPlaceholderMarks(body), external_id: extractExternalId(bytes, profile), encoding: known ?? encodingOf(bytes), frontmatter, folder, file_name, slug,
    search_text: normalizeSearchText(`${title} ${folder} ${slug}`),
  };
}
