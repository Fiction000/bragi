import { SourceError } from '../source-adapter.ts';

const strictDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const utf8Decoder = new TextDecoder('utf-8');
const utf8Encoder = new TextEncoder();
const MAX_NESTING_DEPTH = 512;

export interface JsonCstBase {
  readonly byteStart: number;
  readonly byteEnd: number;
  readonly line: number;
}

export interface JsonCstObject extends JsonCstBase {
  readonly kind: 'object';
  readonly members: JsonCstMember[];
  readonly memberMap: ReadonlyMap<string, JsonCstMember>;
  readonly closeBraceOffset: number;
  readonly lineIndent: string;
}

export interface JsonCstMember {
  readonly key: string;
  readonly keyStart: number;
  readonly keyEnd: number;
  readonly colonText: string;
  readonly colonStart: number;
  readonly colonEnd: number;
  readonly indent: string;
  readonly line: number;
  readonly startsOwnLine: boolean;
  readonly value: JsonCstNode;
}

export interface JsonCstArray extends JsonCstBase {
  readonly kind: 'array';
  readonly elements: JsonCstNode[];
  readonly closeBracketOffset: number;
  readonly lineIndent: string;
}

export interface JsonCstString extends JsonCstBase {
  readonly kind: 'string';
  readonly value: string;
}

export interface JsonCstNumber extends JsonCstBase {
  readonly kind: 'number';
  readonly value: number;
  readonly raw: string;
}

export interface JsonCstBoolean extends JsonCstBase {
  readonly kind: 'boolean';
  readonly value: boolean;
}

export interface JsonCstNull extends JsonCstBase {
  readonly kind: 'null';
  readonly value: null;
}

export type JsonCstNode =
  | JsonCstObject
  | JsonCstArray
  | JsonCstString
  | JsonCstNumber
  | JsonCstBoolean
  | JsonCstNull;

export interface BytePatch {
  readonly start: number;
  readonly end: number;
  readonly replacement: Uint8Array;
}

const isHexDigit = (b: number): boolean =>
  (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66);

const isDigit = (b: number): boolean => b >= 0x30 && b <= 0x39;

const isJsonWs = (b: number): boolean => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;

/**
 * Zero-dependency 1-pass UTF-8 byte-positioned JSON CST parser.
 * Rejects leading BOM, invalid UTF-8, duplicate object keys, invalid syntax, and trailing bytes
 * with `SourceError('ENCODING_CHANGED', ...)`.
 */
export function parseJsonCst(bytes: Uint8Array): JsonCstNode {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    throw new SourceError('ENCODING_CHANGED', 'Leading UTF-8 BOM is not allowed in structured copy JSON');
  }
  try {
    strictDecoder.decode(bytes);
  } catch {
    throw new SourceError('ENCODING_CHANGED', 'File is not valid UTF-8');
  }

  let pos = 0;
  let line = 1;
  let lineStart = 0;
  const len = bytes.length;

  const fail = (message: string): never => {
    throw new SourceError('ENCODING_CHANGED', `${message} at line ${line} (byte ${pos})`, { line, byte: pos });
  };

  const skipWs = (): void => {
    while (pos < len) {
      const b = bytes[pos];
      if (b === 0x0a) {
        pos++;
        line++;
        lineStart = pos;
      } else if (b === 0x20 || b === 0x09 || b === 0x0d) {
        pos++;
      } else {
        break;
      }
    }
  };

  const currentLineIndent = (): string => {
    let i = lineStart;
    while (i < len && (bytes[i] === 0x20 || bytes[i] === 0x09)) i++;
    return utf8Decoder.decode(bytes.subarray(lineStart, i));
  };

  const isOnlyIndentBefore = (offset: number): boolean => {
    for (let i = lineStart; i < offset; i++) {
      if (bytes[i] !== 0x20 && bytes[i] !== 0x09) return false;
    }
    return true;
  };

  const parseString = (): JsonCstString => {
    const start = pos;
    const startLine = line;
    if (bytes[pos] !== 0x22) fail('Expected string');
    pos++;
    while (pos < len) {
      const b = bytes[pos];
      if (b === 0x22) {
        pos++;
        const raw = utf8Decoder.decode(bytes.subarray(start, pos));
        let value: string;
        try {
          value = JSON.parse(raw) as string;
        } catch {
          fail('Invalid JSON string literal');
          throw new Error('unreachable');
        }
        return { kind: 'string', byteStart: start, byteEnd: pos, line: startLine, value };
      }
      if (b < 0x20) {
        fail('Unescaped control character in JSON string');
      }
      if (b === 0x5c) {
        pos++;
        if (pos >= len) fail('Unterminated escape sequence in JSON string');
        const esc = bytes[pos];
        if (
          esc === 0x22 || esc === 0x5c || esc === 0x2f ||
          esc === 0x62 || esc === 0x66 || esc === 0x6e || esc === 0x72 || esc === 0x74
        ) {
          pos++;
        } else if (esc === 0x75) {
          pos++;
          if (pos + 4 > len || !isHexDigit(bytes[pos]) || !isHexDigit(bytes[pos + 1]) || !isHexDigit(bytes[pos + 2]) || !isHexDigit(bytes[pos + 3])) {
            fail('Invalid \\uXXXX escape in JSON string');
          }
          pos += 4;
        } else {
          fail('Invalid escape character in JSON string');
        }
      } else {
        pos++;
      }
    }
    fail('Unterminated JSON string');
    throw new Error('unreachable');
  };

  const parseNumber = (): JsonCstNumber => {
    const start = pos;
    const startLine = line;
    if (bytes[pos] === 0x2d) pos++;
    if (pos >= len) fail('Invalid JSON number');
    if (bytes[pos] === 0x30) {
      pos++;
    } else if (bytes[pos] >= 0x31 && bytes[pos] <= 0x39) {
      pos++;
      while (pos < len && isDigit(bytes[pos])) pos++;
    } else {
      fail('Invalid JSON number');
    }
    if (pos < len && bytes[pos] === 0x2e) {
      pos++;
      if (pos >= len || !isDigit(bytes[pos])) fail('Invalid fraction in JSON number');
      while (pos < len && isDigit(bytes[pos])) pos++;
    }
    if (pos < len && (bytes[pos] === 0x65 || bytes[pos] === 0x45)) {
      pos++;
      if (pos < len && (bytes[pos] === 0x2b || bytes[pos] === 0x2d)) pos++;
      if (pos >= len || !isDigit(bytes[pos])) fail('Invalid exponent in JSON number');
      while (pos < len && isDigit(bytes[pos])) pos++;
    }
    const raw = utf8Decoder.decode(bytes.subarray(start, pos));
    return { kind: 'number', byteStart: start, byteEnd: pos, line: startLine, value: Number(raw), raw };
  };

  const expectLiteral = (lit: string): void => {
    for (let i = 0; i < lit.length; i++) {
      if (pos + i >= len || bytes[pos + i] !== lit.charCodeAt(i)) {
        fail(`Unexpected token (expected ${lit})`);
      }
    }
    pos += lit.length;
  };

  const parseValue = (depth: number): JsonCstNode => {
    if (depth > MAX_NESTING_DEPTH) fail('JSON nesting depth limit exceeded');
    skipWs();
    if (pos >= len) fail('Unexpected end of JSON input');
    const b = bytes[pos];
    if (b === 0x7b) return parseObject(depth + 1);
    if (b === 0x5b) return parseArray(depth + 1);
    if (b === 0x22) return parseString();
    if (b === 0x74) {
      const start = pos;
      const startLine = line;
      expectLiteral('true');
      return { kind: 'boolean', byteStart: start, byteEnd: pos, line: startLine, value: true };
    }
    if (b === 0x66) {
      const start = pos;
      const startLine = line;
      expectLiteral('false');
      return { kind: 'boolean', byteStart: start, byteEnd: pos, line: startLine, value: false };
    }
    if (b === 0x6e) {
      const start = pos;
      const startLine = line;
      expectLiteral('null');
      return { kind: 'null', byteStart: start, byteEnd: pos, line: startLine, value: null };
    }
    if (b === 0x2d || isDigit(b)) return parseNumber();
    fail(`Unexpected byte 0x${b.toString(16)}`);
    throw new Error('unreachable');
  };

  const parseObject = (depth: number): JsonCstObject => {
    const start = pos;
    const startLine = line;
    const lineIndent = currentLineIndent();
    pos++; // '{'
    skipWs();
    const members: JsonCstMember[] = [];
    const memberMap = new Map<string, JsonCstMember>();
    if (pos < len && bytes[pos] === 0x7d) {
      const closeBraceOffset = pos;
      pos++;
      return { kind: 'object', byteStart: start, byteEnd: pos, line: startLine, members, memberMap, closeBraceOffset, lineIndent };
    }
    while (true) {
      skipWs();
      if (pos >= len || bytes[pos] !== 0x22) fail('Expected object property key string');
      const memberIndent = currentLineIndent();
      const startsOwnLine = isOnlyIndentBefore(pos);
      const keyNode = parseString();
      if (memberMap.has(keyNode.value)) {
        throw new SourceError('ENCODING_CHANGED', `Duplicate JSON key "${keyNode.value}" at line ${keyNode.line}`, {
          key: keyNode.value,
          line: keyNode.line,
        });
      }
      const colonStart = pos;
      skipWs();
      if (pos >= len || bytes[pos] !== 0x3a) fail('Expected ":" after object key');
      pos++; // ':'
      skipWs();
      const colonEnd = pos;
      const colonText = utf8Decoder.decode(bytes.subarray(colonStart, colonEnd));
      const value = parseValue(depth);
      const member: JsonCstMember = {
        key: keyNode.value,
        keyStart: keyNode.byteStart,
        keyEnd: keyNode.byteEnd,
        colonText,
        colonStart,
        colonEnd,
        indent: memberIndent,
        line: keyNode.line,
        startsOwnLine,
        value,
      };
      members.push(member);
      memberMap.set(member.key, member);
      skipWs();
      if (pos >= len) fail('Unterminated JSON object');
      if (bytes[pos] === 0x2c) {
        pos++;
        continue;
      }
      if (bytes[pos] === 0x7d) {
        const closeBraceOffset = pos;
        pos++;
        return { kind: 'object', byteStart: start, byteEnd: pos, line: startLine, members, memberMap, closeBraceOffset, lineIndent };
      }
      fail('Expected "," or "}" in JSON object');
    }
  };

  const parseArray = (depth: number): JsonCstArray => {
    const start = pos;
    const startLine = line;
    const lineIndent = currentLineIndent();
    pos++; // '['
    skipWs();
    const elements: JsonCstNode[] = [];
    if (pos < len && bytes[pos] === 0x5d) {
      const closeBracketOffset = pos;
      pos++;
      return { kind: 'array', byteStart: start, byteEnd: pos, line: startLine, elements, closeBracketOffset, lineIndent };
    }
    while (true) {
      elements.push(parseValue(depth));
      skipWs();
      if (pos >= len) fail('Unterminated JSON array');
      if (bytes[pos] === 0x2c) {
        pos++;
        continue;
      }
      if (bytes[pos] === 0x5d) {
        const closeBracketOffset = pos;
        pos++;
        return { kind: 'array', byteStart: start, byteEnd: pos, line: startLine, elements, closeBracketOffset, lineIndent };
      }
      fail('Expected "," or "]" in JSON array');
    }
  };

  const root = parseValue(0);
  skipWs();
  if (pos < len) {
    // Any non-whitespace byte after the root value is trailing garbage.
    if (!isJsonWs(bytes[pos])) {
      fail('Trailing content after JSON root value');
    }
  }
  return root;
}

export function lookupCstPath(root: JsonCstNode, path: readonly (string | number)[]): JsonCstNode | undefined {
  let current: JsonCstNode | undefined = root;
  for (const seg of path) {
    if (!current) return undefined;
    if (typeof seg === 'string') {
      if (current.kind !== 'object') return undefined;
      current = current.memberMap.get(seg)?.value;
    } else {
      if (current.kind !== 'array') return undefined;
      current = current.elements[seg];
    }
  }
  return current;
}

function validatePatches(bytesLength: number, patches: readonly BytePatch[]): BytePatch[] {
  for (const p of patches) {
    if (!Number.isInteger(p.start) || !Number.isInteger(p.end) || p.start < 0 || p.end < p.start || p.end > bytesLength) {
      throw new SourceError('DIALECT_VIOLATION', `Patch range [${p.start}, ${p.end}) is out of bounds (length ${bytesLength})`);
    }
  }
  const sortedAsc = [...patches].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < sortedAsc.length; i++) {
    const prev = sortedAsc[i - 1];
    const curr = sortedAsc[i];
    if (prev.end > curr.start || (prev.start === curr.start && prev.end === curr.end)) {
      throw new SourceError(
        'DIALECT_VIOLATION',
        `Overlapping byte patches: [${prev.start}, ${prev.end}) and [${curr.start}, ${curr.end})`,
      );
    }
  }
  return sortedAsc;
}

/**
 * Applies byte patches in descending order of start offset so earlier offsets stay valid.
 * Rejects out-of-bounds or overlapping ranges with `SourceError('DIALECT_VIOLATION', ...)`.
 */
export function applyBytePatches(bytes: Uint8Array, patches: readonly BytePatch[]): Uint8Array {
  if (patches.length === 0) return new Uint8Array(bytes);
  validatePatches(bytes.length, patches);
  const ordered = [...patches].sort((a, b) => b.start - a.start || b.end - a.end);
  let out = new Uint8Array(bytes);
  for (const p of ordered) {
    const next = new Uint8Array(out.length - (p.end - p.start) + p.replacement.length);
    next.set(out.subarray(0, p.start), 0);
    next.set(p.replacement, p.start);
    next.set(out.subarray(p.end), p.start + p.replacement.length);
    out = next;
  }
  return out;
}

/**
 * Verifies that every single byte outside the patch ranges in `before` is byte-identical in `after`
 * (shifted by the cumulative length delta of prior patches).
 */
export function verifyUntouchedBytes(before: Uint8Array, after: Uint8Array, patches: readonly BytePatch[]): void {
  const sortedAsc = validatePatches(before.length, patches);
  let prevEnd = 0;
  let delta = 0;

  const checkRange = (segStart: number, segEnd: number): void => {
    const afterStart = segStart + delta;
    const segLen = segEnd - segStart;
    if (afterStart < 0 || afterStart + segLen > after.length) {
      throw new SourceError('DIALECT_VIOLATION', `Untouched range [${segStart}, ${segEnd}) shifted out of bounds`);
    }
    for (let i = 0; i < segLen; i++) {
      if (before[segStart + i] !== after[afterStart + i]) {
        throw new SourceError(
          'DIALECT_VIOLATION',
          `Untouched byte changed at original offset ${segStart + i} (0x${before[segStart + i].toString(16)} -> 0x${after[afterStart + i].toString(16)})`,
        );
      }
    }
  };

  for (const p of sortedAsc) {
    checkRange(prevEnd, p.start);
    delta += p.replacement.length - (p.end - p.start);
    prevEnd = p.end;
  }
  checkRange(prevEnd, before.length);
  if (before.length + delta !== after.length) {
    throw new SourceError(
      'DIALECT_VIOLATION',
      `Output byte length mismatch: expected ${before.length + delta}, got ${after.length}`,
    );
  }
}

/**
 * Encodes a string as an Xcode-compatible JSON string literal:
 * escapes only `"`, `\`, control characters (`\b`, `\f`, `\n`, `\r`, `\t`, `\u00XX`), and lone surrogates.
 * Preserves `/` unescaped and preserves valid non-ASCII characters as raw UTF-8.
 */
export function encodeXcodeJsonString(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x22) {
      out += '\\"';
    } else if (code === 0x5c) {
      out += '\\\\';
    } else if (code === 0x08) {
      out += '\\b';
    } else if (code === 0x0c) {
      out += '\\f';
    } else if (code === 0x0a) {
      out += '\\n';
    } else if (code === 0x0d) {
      out += '\\r';
    } else if (code === 0x09) {
      out += '\\t';
    } else if (code < 0x20) {
      out += `\\u${code.toString(16).padStart(4, '0')}`;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i] + value[i + 1];
        i++;
      } else {
        out += `\\u${code.toString(16).padStart(4, '0')}`;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += `\\u${code.toString(16).padStart(4, '0')}`;
    } else {
      out += value[i];
    }
  }
  out += '"';
  return out;
}

export function utf8BytesOf(text: string): Uint8Array {
  return utf8Encoder.encode(text);
}
