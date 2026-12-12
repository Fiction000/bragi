import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SourceError,
  applyBytePatches,
  encodeXcodeJsonString,
  lookupCstPath,
  parseJsonCst,
  verifyUntouchedBytes,
  type BytePatch,
  type JsonCstObject,
  type SourceErrorCode,
} from '../src/index.ts';

const u8 = (s: string) => new TextEncoder().encode(s);
const str = (b: Uint8Array) => new TextDecoder().decode(b);
const isCode = (code: SourceErrorCode) => (e: unknown) => e instanceof SourceError && e.code === code;

test('json-cst: records exact UTF-8 byte offsets, line numbers, colonText, and indent', () => {
  const raw = '{\n  "jp" : "日本語",\n  "tight": "abc",\n  "nested" : {\n    "arr" : [1, true, null, "x"]\n  }\n}\n';
  const bytes = u8(raw);
  const cst = parseJsonCst(bytes);
  assert.equal(cst.kind, 'object');
  const root = cst as JsonCstObject;
  assert.equal(root.byteStart, 0);
  assert.equal(root.byteEnd, bytes.length - 1);
  assert.equal(root.line, 1);

  const jp = root.memberMap.get('jp')!;
  assert.equal(jp.line, 2);
  assert.equal(jp.indent, '  ');
  assert.equal(jp.colonText, ' : ');
  assert.equal(str(bytes.subarray(jp.keyStart, jp.keyEnd)), '"jp"');
  assert.equal(str(bytes.subarray(jp.value.byteStart, jp.value.byteEnd)), '"日本語"');
  assert.equal(jp.value.kind, 'string');
  assert.equal(jp.value.value, '日本語');

  const tight = root.memberMap.get('tight')!;
  assert.equal(tight.line, 3);
  assert.equal(tight.colonText, ': ');
  assert.equal(tight.indent, '  ');

  const elem = lookupCstPath(cst, ['nested', 'arr', 3]);
  assert.equal(elem?.kind, 'string');
  assert.equal(elem?.value, 'x');
  assert.equal(elem?.line, 5);
});

test('json-cst: rejects duplicate keys, BOM, invalid UTF-8, and trailing garbage with ENCODING_CHANGED', () => {
  assert.throws(() => parseJsonCst(u8('{"a": 1, "a": 2}')), isCode('ENCODING_CHANGED'));
  assert.throws(() => parseJsonCst(u8('{"nested": {"x": 1, "y": 2, "x": 3}}')), isCode('ENCODING_CHANGED'));
  assert.throws(() => parseJsonCst(new Uint8Array([0xef, 0xbb, 0xbf, ...u8('{}')])), isCode('ENCODING_CHANGED'));
  assert.throws(() => parseJsonCst(new Uint8Array([0x7b, 0xff, 0x7d])), isCode('ENCODING_CHANGED'));
  assert.throws(() => parseJsonCst(u8('{} trailing')), isCode('ENCODING_CHANGED'));
  assert.throws(() => parseJsonCst(u8('{"a": 1,}')) , isCode('ENCODING_CHANGED'));
  assert.throws(() => parseJsonCst(u8('{"a": "unterminated\n"}')), isCode('ENCODING_CHANGED'));
});

test('json-cst: applyBytePatches applies in descending order and rejects overlaps with DIALECT_VIOLATION', () => {
  const before = u8('{"a" : "short", "b" : "second"}');
  const cst = parseJsonCst(before) as JsonCstObject;
  const aVal = cst.memberMap.get('a')!.value;
  const bVal = cst.memberMap.get('b')!.value;
  // Intentionally pass patches in ASCENDING order with length-changing replacement on the first patch:
  // descending application must keep both offsets valid.
  const patches: BytePatch[] = [
    { start: aVal.byteStart, end: aVal.byteEnd, replacement: u8('"much longer replacement 日本語"') },
    { start: bVal.byteStart, end: bVal.byteEnd, replacement: u8('"2"') },
  ];
  const after = applyBytePatches(before, patches);
  assert.equal(str(after), '{"a" : "much longer replacement 日本語", "b" : "2"}');
  verifyUntouchedBytes(before, after, patches);

  // Overlapping ranges must throw DIALECT_VIOLATION
  assert.throws(
    () => applyBytePatches(before, [
      { start: 5, end: 12, replacement: u8('x') },
      { start: 10, end: 15, replacement: u8('y') },
    ]),
    isCode('DIALECT_VIOLATION'),
  );
  // Two insertions at the exact same offset must throw DIALECT_VIOLATION
  assert.throws(
    () => applyBytePatches(before, [
      { start: 5, end: 5, replacement: u8('x') },
      { start: 5, end: 5, replacement: u8('y') },
    ]),
    isCode('DIALECT_VIOLATION'),
  );
});

test('json-cst: verifyUntouchedBytes catches 1-byte mutation outside patch ranges even when JSON is semantically equal', () => {
  const before = u8('{"a" : "old", "b" : "keep"}');
  const cst = parseJsonCst(before) as JsonCstObject;
  const aVal = cst.memberMap.get('a')!.value;
  const patches: BytePatch[] = [{ start: aVal.byteStart, end: aVal.byteEnd, replacement: u8('"new"') }];
  const validAfter = applyBytePatches(before, patches);
  verifyUntouchedBytes(before, validAfter, patches);

  // Flip '"b" : ' to '"b":  ' (same byte length, same JSON.parse result, 2 bytes shifted outside patch!)
  const tampered = u8('{"a" : "new", "b":  "keep"}');
  assert.deepEqual(JSON.parse(str(tampered)), JSON.parse(str(validAfter)));
  assert.throws(() => verifyUntouchedBytes(before, tampered, patches), isCode('DIALECT_VIOLATION'));
});

test('json-cst: encodeXcodeJsonString keeps / and raw UTF-8, escapes quotes, backslashes, and control chars', () => {
  assert.equal(encodeXcodeJsonString('Open in App/Library'), '"Open in App/Library"');
  assert.equal(encodeXcodeJsonString('日本語 😀 / テスト'), '"日本語 😀 / テスト"');
  assert.equal(encodeXcodeJsonString('quote " and \\ slash /'), '"quote \\" and \\\\ slash /"');
  assert.equal(encodeXcodeJsonString('line1\nline2\t\r\b\f\u0000\u001f'), '"line1\\nline2\\t\\r\\b\\f\\u0000\\u001f"');
  assert.equal(JSON.parse(encodeXcodeJsonString('a/b "c" \\d\n日本語😀')), 'a/b "c" \\d\n日本語😀');
  // Lone surrogates are escaped so output remains valid UTF-8 JSON
  assert.equal(encodeXcodeJsonString('\ud800'), '"\\ud800"');
});

test('json-cst: catches unicode-escaped duplicate keys and invalid JSON numbers', () => {
  assert.throws(() => parseJsonCst(u8('{"a": 1, "\\u0061": 2}')), isCode('ENCODING_CHANGED'));
  assert.throws(() => parseJsonCst(u8('{"n": 01}')), isCode('ENCODING_CHANGED'));
  assert.throws(() => parseJsonCst(u8('{"n": .5}')), isCode('ENCODING_CHANGED'));
  assert.throws(() => parseJsonCst(u8('{"n": +1}')), isCode('ENCODING_CHANGED'));
  assert.throws(() => parseJsonCst(u8('{"n": 1.}')), isCode('ENCODING_CHANGED'));
  const ok = parseJsonCst(u8('{"n": -0, "f": 3.14e-2, "e": 1E+5, "s": "\\uD83D\\uDE00"}')) as JsonCstObject;
  assert.equal(ok.memberMap.get('f')?.value.kind, 'number');
  assert.equal((ok.memberMap.get('s')?.value as { value: string }).value, '😀');
});
