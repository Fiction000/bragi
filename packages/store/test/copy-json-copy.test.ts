import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  SourceError,
  parseJsonCopy,
  planJsonCopyEdits,
  sha256Hex,
  type JsonFileMeta,
} from '../src/index.ts';

const readFixture = (name: string) => new Uint8Array(readFileSync(path.resolve(import.meta.dirname, 'fixtures/copy', name)));
const str = (b: Uint8Array) => new TextDecoder().decode(b);

test('json-copy: nested object with literal dot keys, arrays, and non-string metadata round-trips losslessly', () => {
  const bytes = readFixture('sample-nested.json');
  const opts = { sourceId: 'sample-web', file: 'i18n/ja.json', label: 'サンプルWeb' };
  const catalog = parseJsonCopy(bytes, opts);

  assert.equal(catalog.adapter, 'json');
  const meta = catalog.file_meta as JsonFileMeta;
  assert.equal(meta.shape, 'nested');
  assert.equal(meta.indent, '  ');
  assert.equal(meta.eol, 'lf');
  assert.equal(meta.trailing_newline, true);

  // Zero edits -> sha256 identical
  const zero = planJsonCopyEdits(bytes, [], opts);
  assert.equal(zero.after_hash, sha256Hex(bytes));
  assert.deepEqual(zero.bytes, bytes);

  // Literal dot key is preserved as a single segment ['links', 'docs.example.org']
  const dotEntry = catalog.entries.find(e => e.sourceRef.kind === 'json' && e.sourceRef.path[1] === 'docs.example.org')!;
  assert.ok(dotEntry);
  assert.equal(dotEntry.sourceRef.kind, 'json');
  assert.equal(dotEntry.sourceRef.pointer, '/links/docs.example.org');

  // Array element inside nested object uses numeric path segment
  const tip0 = catalog.entries.find(e => e.sourceRef.kind === 'json' && e.sourceRef.path[0] === 'tips' && e.sourceRef.path[1] === 0)!;
  assert.ok(tip0);
  assert.equal(tip0.placeholders.length, 1);
  assert.equal(tip0.placeholders[0].syntax, 'template_literal');

  const plan = planJsonCopyEdits(bytes, [
    { entry_id: dotEntry.id, locale: 'ja', before: dotEntry.locales.ja!.unit!.value, after: '公式ガイド (docs.example.org/v2)' },
    { entry_id: tip0.id, locale: 'ja', before: tip0.locales.ja!.unit!.value, after: 'キー ${key} ですぐ検索' },
  ], opts);
  assert.equal(plan.untouched_ranges_verified, true);
  const parsed = JSON.parse(str(plan.bytes));
  assert.equal(parsed.version, 2);
  assert.equal(parsed.enabled, true);
  assert.equal(parsed.deprecated, null);
  assert.equal(parsed.links['docs.example.org'], '公式ガイド (docs.example.org/v2)');
  assert.equal(parsed.tips[0], 'キー ${key} ですぐ検索');
  assert.equal(parsed.tips[1], '変更は自動保存されます');
  assert.ok(!str(plan.bytes).includes('\\/'));
});

test('json-copy: flat dot keys preserve 4-space indent, no trailing newline, and do not collide with nested paths', () => {
  const bytes = readFixture('sample-flat-dots.json');
  const opts = { sourceId: 'sample-flat', file: 'i18n/flat.json', label: 'フラット辞書' };
  const catalog = parseJsonCopy(bytes, opts);

  const meta = catalog.file_meta as JsonFileMeta;
  assert.equal(meta.shape, 'flat');
  assert.equal(meta.indent, '    ');
  assert.equal(meta.eol, 'lf');
  assert.equal(meta.trailing_newline, false);

  const heroTitle = catalog.entries.find(e => e.label === 'hero.title')!;
  assert.equal(heroTitle.sourceRef.kind, 'json');
  if (heroTitle.sourceRef.kind === 'json') {
    assert.deepEqual(heroTitle.sourceRef.path, ['hero.title']);
  }

  const navTop = catalog.entries.find(e => e.label === 'nav.home/top')!;
  assert.equal(navTop.sourceRef.kind, 'json');
  assert.equal(navTop.sourceRef.pointer, '/nav.home~1top');

  const plan = planJsonCopyEdits(bytes, [
    { entry_id: heroTitle.id, locale: 'ja', before: 'フラット辞書のタイトル', after: '新しいタイトル/見出し' },
  ], opts);
  const afterText = str(plan.bytes);
  assert.equal(afterText.endsWith('\n'), false, 'must keep trailing_newline=false');
  assert.ok(afterText.includes('    "hero.title": "新しいタイトル/見出し",'));
  assert.ok(afterText.includes('    "hero.subtitle": "キーにドットを含みます",'));
});

test('json-copy: array of objects preserves CRLF line endings and numeric path segments', () => {
  const bytes = readFixture('sample-array.json');
  const opts = { sourceId: 'sample-arr', file: 'site/data/intents.json', label: '配列データ' };
  const catalog = parseJsonCopy(bytes, opts);

  const meta = catalog.file_meta as JsonFileMeta;
  assert.equal(meta.shape, 'array_of_objects');
  assert.equal(meta.eol, 'crlf');
  assert.equal(meta.trailing_newline, true);

  const desc0 = catalog.entries.find(e => e.sourceRef.kind === 'json' && e.sourceRef.path[0] === 0 && e.sourceRef.path[1] === 'desc')!;
  assert.ok(desc0);
  const plan = planJsonCopyEdits(bytes, [
    { entry_id: desc0.id, locale: 'ja', before: desc0.locales.ja!.unit!.value, after: 'メモを素早く整理/分類する' },
  ], opts);

  const afterText = str(plan.bytes);
  assert.ok(afterText.includes('\r\n'));
  // Every newline in the file must still be CRLF (zero bare LF)
  assert.equal(afterText.replace(/\r\n/g, '').includes('\n'), false);
  assert.equal(afterText.endsWith('\r\n'), true);
  assert.equal(JSON.parse(afterText)[0].desc, 'メモを素早く整理/分類する');
  assert.equal(JSON.parse(afterText)[0].priority, 1);
  assert.equal(JSON.parse(afterText)[1].title, '記事を公開する');

  // CAS mismatch throws STALE_BASE_HASH
  assert.throws(
    () => planJsonCopyEdits(bytes, [{ entry_id: desc0.id, locale: 'ja', before: 'wrong', after: 'x' }], opts),
    (e: unknown) => e instanceof SourceError && e.code === 'STALE_BASE_HASH',
  );
});

test('json-copy: flat "hero.title" and nested hero.title coexist in the same file without collision', () => {
  const raw = new TextEncoder().encode('{\n  "hero.title": "フラット",\n  "hero": {\n    "title": "ネスト"\n  }\n}\n');
  const opts = { sourceId: 'both', file: 'both.json', label: 'Both' };
  const catalog = parseJsonCopy(raw, opts);
  assert.equal(catalog.entries.length, 2);
  const [flat, nested] = catalog.entries;
  assert.notEqual(flat.id, nested.id);
  assert.equal(flat.sourceRef.kind, 'json');
  assert.equal(nested.sourceRef.kind, 'json');
  assert.equal(flat.sourceRef.pointer, '/hero.title');
  assert.equal(nested.sourceRef.pointer, '/hero/title');

  const plan = planJsonCopyEdits(raw, [
    { entry_id: nested.id, locale: 'ja', before: 'ネスト', after: 'ネスト更新' },
  ], opts);
  const parsed = JSON.parse(str(plan.bytes));
  assert.equal(parsed['hero.title'], 'フラット');
  assert.equal(parsed.hero.title, 'ネスト更新');
});

test('json-copy: regression I2 — rejects forbidden prototype locale names', () => {
  const raw = new TextEncoder().encode('{\n  "title": "Hello"\n}\n');
  for (const badLocale of ['__proto__', 'constructor', 'prototype']) {
    assert.throws(
      () => parseJsonCopy(raw, { sourceId: 'p', file: 'p.json', label: 'P', locale: badLocale }),
      (e: unknown) => e instanceof SourceError && e.code === 'DIALECT_VIOLATION',
    );
  }
});
