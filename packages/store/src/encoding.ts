// Byte-level facts about a source file that a write must keep: valid UTF-8, the BOM and the line endings.
import type { Encoding } from './model.ts';
import { SourceError } from './source-adapter.ts';

const BOM = [0xef, 0xbb, 0xbf] as const;
const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export const hasBom = (bytes: Uint8Array): boolean => bytes.length >= 3 && bytes[0] === BOM[0] && bytes[1] === BOM[1] && bytes[2] === BOM[2];

/** The whole file as a string, the BOM kept as U+FEFF. Invalid UTF-8 is a DIALECT_VIOLATION (only UTF-8 is writable). */
export function decodeStrict(bytes: Uint8Array): string {
  try { return strict.decode(bytes); }
  catch { throw new SourceError('DIALECT_VIOLATION', 'The file is not valid UTF-8'); }
}

interface EolCounts { lf: number; crlf: number; cr: number }

function countEols(bytes: Uint8Array): EolCounts {
  const counts = { lf: 0, crlf: 0, cr: 0 };
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0d) {
      if (bytes[i + 1] === 0x0a) { counts.crlf++; i++; } else counts.cr++;
    } else if (bytes[i] === 0x0a) counts.lf++;
  }
  return counts;
}

const eolOf = ({ lf, crlf, cr }: EolCounts): Encoding['eol'] => (cr > 0 || (lf > 0 && crlf > 0) ? 'mixed' : crlf > 0 ? 'crlf' : 'lf');

function trailingNewlines(bytes: Uint8Array): number {
  let n = 0;
  let end = bytes.length;
  while (end > 0) {
    if (bytes[end - 1] === 0x0a) end -= end >= 2 && bytes[end - 2] === 0x0d ? 2 : 1;
    else if (bytes[end - 1] === 0x0d) end -= 1;
    else break;
    n++;
  }
  return n;
}

/** UTF-8 check, BOM, line endings (`lf` when there are none) and the number of newlines at the end (CRLF counts once). */
export function inspectEncoding(bytes: Uint8Array): Encoding {
  decodeStrict(bytes);
  return { charset: 'utf-8', bom: hasBom(bytes), eol: eolOf(countEols(bytes)), trailingNewlines: trailingNewlines(bytes) };
}

/** The text without the BOM, and whether there was one. */
export function decodeUtf8(bytes: Uint8Array): { text: string; bom: boolean } {
  const bom = hasBom(bytes);
  return { text: decodeStrict(bom ? bytes.subarray(3) : bytes), bom };
}

export function encodeUtf8(text: string, bom: boolean): Uint8Array {
  const body = new TextEncoder().encode(text);
  if (!bom) return body;
  const out = new Uint8Array(body.length + 3);
  out.set(BOM);
  out.set(body, 3);
  return out;
}

export interface FrontmatterBytes {
  bomLength: 0 | 3;
  /** Absolute byte offset where the frontmatter starts (just past the BOM). */
  start: number;
  /** Absolute byte offset just past the closing `---` line; equals `start` when there is no frontmatter. */
  end: number;
  /** The block from the opening `---` through the closing line's newline, or null. */
  frontmatter: Uint8Array | null;
  body: Uint8Array;
}

const isDashes = (bytes: Uint8Array, from: number, to: number) => {
  let end = to;
  while (end > from && (bytes[end - 1] === 0x20 || bytes[end - 1] === 0x09 || bytes[end - 1] === 0x0d)) end--;
  return end - from === 3 && bytes[from] === 0x2d && bytes[from + 1] === 0x2d && bytes[from + 2] === 0x2d;
};

/** Finds a leading `---` YAML block right after the BOM (a BOM never hides the frontmatter), with exact byte offsets. */
export function splitFrontmatterBytes(bytes: Uint8Array): FrontmatterBytes {
  const bomLength = hasBom(bytes) ? 3 : 0;
  const none: FrontmatterBytes = { bomLength, start: bomLength, end: bomLength, frontmatter: null, body: bytes.subarray(bomLength) };
  let lineEnd = bytes.indexOf(0x0a, bomLength);
  if (lineEnd < 0 || !isDashes(bytes, bomLength, lineEnd)) return none;
  for (let from = lineEnd + 1; from <= bytes.length; from = lineEnd + 1) {
    lineEnd = bytes.indexOf(0x0a, from);
    const to = lineEnd < 0 ? bytes.length : lineEnd;
    if (isDashes(bytes, from, to)) {
      const end = lineEnd < 0 ? bytes.length : lineEnd + 1;
      return { bomLength, start: bomLength, end, frontmatter: bytes.subarray(bomLength, end), body: bytes.subarray(end) };
    }
    if (lineEnd < 0) break;
  }
  return none;
}

/** Refuses a candidate whose BOM differs or whose line endings are of another kind than the original's (unless it was mixed). */
export function verifyEncodingPreserved(expected: Encoding, candidateBytes: Uint8Array): void {
  decodeStrict(candidateBytes);
  if (hasBom(candidateBytes) !== expected.bom) {
    throw new SourceError('ENCODING_CHANGED', expected.bom ? 'The BOM was removed' : 'A BOM was added', { expected_bom: expected.bom });
  }
  if (expected.eol === 'mixed') return;
  const { lf, crlf, cr } = countEols(candidateBytes);
  const foreign = cr + (expected.eol === 'lf' ? crlf : lf);
  if (foreign > 0) throw new SourceError('ENCODING_CHANGED', `Line endings changed from ${expected.eol}`, { expected_eol: expected.eol });
}
