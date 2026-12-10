import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SourceError, decodeUtf8, encodeUtf8, inspectEncoding, splitFrontmatterBytes, verifyEncodingPreserved, type SourceErrorCode } from '../src/index.ts';

const isCode = (code: SourceErrorCode) => (e: unknown) => e instanceof SourceError && e.code === code;
const u8 = (s: string) => new TextEncoder().encode(s);
const BOM = [0xef, 0xbb, 0xbf];
const withBom = (s: string) => new Uint8Array([...BOM, ...u8(s)]);

test('encoding: BOM, line endings and trailing newlines are reported', () => {
  assert.deepEqual(inspectEncoding(u8('a\nb\n')), { charset: 'utf-8', bom: false, eol: 'lf', trailingNewlines: 1 });
  assert.deepEqual(inspectEncoding(withBom('a\r\nb\r\n\r\n\r\n')), { charset: 'utf-8', bom: true, eol: 'crlf', trailingNewlines: 3 });
  assert.equal(inspectEncoding(u8('a\r\nb\nc')).eol, 'mixed');
  assert.equal(inspectEncoding(u8('a\rb')).eol, 'mixed');
  assert.deepEqual(inspectEncoding(u8('一行だけ')), { charset: 'utf-8', bom: false, eol: 'lf', trailingNewlines: 0 });
  assert.equal(inspectEncoding(u8('')).trailingNewlines, 0);
  assert.equal(inspectEncoding(u8('a\n\n\n')).trailingNewlines, 3);
});

test('encoding: invalid UTF-8 is a dialect violation', () => {
  for (const bad of [[0xff], [0xe3, 0x81], [0xc0, 0xaf], [0x61, 0xed, 0xa0, 0x80]]) {
    assert.throws(() => inspectEncoding(new Uint8Array(bad)), isCode('DIALECT_VIOLATION'), JSON.stringify(bad));
    assert.throws(() => decodeUtf8(new Uint8Array(bad)), isCode('DIALECT_VIOLATION'));
  }
});

test('encoding: decode and encode round-trip the BOM', () => {
  const bytes = withBom('本文 😀\r\n');
  const { text, bom } = decodeUtf8(bytes);
  assert.equal(bom, true);
  assert.equal(text, '本文 😀\r\n');
  assert.deepEqual(encodeUtf8(text, bom), bytes);
  assert.deepEqual(encodeUtf8('x', false), u8('x'));
});

test('encoding: frontmatter is found right after a BOM, with byte offsets', () => {
  const body = '# 見出し\n';
  const front = '---\r\ntitle: "原稿"\r\n---\r\n';
  const bytes = withBom(front + body);
  const split = splitFrontmatterBytes(bytes);
  assert.equal(split.bomLength, 3);
  assert.equal(split.start, 3);
  assert.equal(split.end, 3 + u8(front).length);
  assert.deepEqual(split.frontmatter, u8(front));
  assert.deepEqual(split.body, u8(body));
  const none = splitFrontmatterBytes(withBom('本文\n---\n'));
  assert.equal(none.frontmatter, null);
  assert.equal(none.end, 3);
  assert.deepEqual(none.body, u8('本文\n---\n'));
  assert.equal(splitFrontmatterBytes(u8('---\nunclosed: 1\n')).frontmatter, null);
  assert.equal(splitFrontmatterBytes(u8('---\na: 1\n---')).end, u8('---\na: 1\n---').length);
});

test('encoding: a changed BOM or line ending is refused, mixed is left alone', () => {
  const lf = inspectEncoding(u8('a\nb\n'));
  const crlf = inspectEncoding(u8('a\r\nb\r\n'));
  const bom = inspectEncoding(withBom('a\n'));
  verifyEncodingPreserved(lf, u8('a\nc\nd\n'));
  verifyEncodingPreserved(crlf, u8('a\r\nc\r\n'));
  verifyEncodingPreserved(crlf, u8('no newline at all'));
  verifyEncodingPreserved(bom, withBom('b\n'));
  verifyEncodingPreserved(inspectEncoding(u8('a\r\nb\n')), u8('x\ny\r\nz\r'));
  assert.throws(() => verifyEncodingPreserved(bom, u8('a\n')), isCode('ENCODING_CHANGED'));
  assert.throws(() => verifyEncodingPreserved(lf, withBom('a\n')), isCode('ENCODING_CHANGED'));
  assert.throws(() => verifyEncodingPreserved(lf, u8('a\r\nb\n')), isCode('ENCODING_CHANGED'));
  assert.throws(() => verifyEncodingPreserved(crlf, u8('a\r\nb\n')), isCode('ENCODING_CHANGED'));
  assert.throws(() => verifyEncodingPreserved(crlf, u8('a\nb\n')), isCode('ENCODING_CHANGED'));
  assert.throws(() => verifyEncodingPreserved(lf, new Uint8Array([0xff])), isCode('DIALECT_VIOLATION'));
});
