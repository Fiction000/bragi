import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  countCopyChars,
  countGraphemes,
  extractPlaceholders,
  validateCopyEdit,
  validateCopyValue,
  type CopyEntry,
  type CopyPlaceholder,
} from '../src/index.ts';

test('placeholders: extracts printf/Apple, %%, %#@name@, ICU, Mustache, and JS template literals', () => {
  const printf = extractPlaceholders('Page %lld of %lld: %@ (%.1f%%) %2$s %p %c');
  assert.deepEqual(
    printf.map(p => [p.token, p.position, p.type, p.syntax]),
    [
      ['%lld', 1, 'int', 'printf'],
      ['%lld', 2, 'int', 'printf'],
      ['%@', 3, 'object', 'printf'],
      ['%.1f', 4, 'float', 'printf'],
      ['%%', 0, 'percent_literal', 'printf'],
      ['%2$s', 2, 'cstring', 'printf'],
      ['%p', 5, 'pointer', 'printf'],
      ['%c', 6, 'char', 'printf'],
    ],
  );

  const sub = extractPlaceholders('Downloaded %#@count@ from %2$@');
  assert.deepEqual(
    sub.map(p => [p.token, p.type, p.syntax]),
    [
      ['%#@count@', 'name', 'printf'],
      ['%2$@', 'object', 'printf'],
    ],
  );

  const icu = extractPlaceholders('{count, plural, one {# book} other {# books}} by {author}');
  assert.deepEqual(
    icu.map(p => [p.token, p.syntax]),
    [
      ['{count, plural, one {# book} other {# books}}', 'icu'],
      ['{author}', 'icu'],
    ],
  );

  const mustache = extractPlaceholders('Hello {{ user.name }} and {{org}}');
  assert.deepEqual(
    mustache.map(p => [p.token, p.syntax]),
    [
      ['{{ user.name }}', 'mustache'],
      ['{{org}}', 'mustache'],
    ],
  );

  const tpl = extractPlaceholders('Press ${key} to open ${target}');
  assert.deepEqual(
    tpl.map(p => [p.token, p.syntax]),
    [
      ['${key}', 'template_literal'],
      ['${target}', 'template_literal'],
    ],
  );
});

test('placeholders: normalizes non-positional <-> positional and allows reordering', () => {
  const r1 = validateCopyValue({ baseline: '%@ ・ %@', value: '%1$@ ・ %2$@', locale: 'ja' });
  assert.equal(r1.ok, true);
  assert.equal(r1.blocking.length, 0);

  const r2 = validateCopyValue({ baseline: 'Page %lld of %lld', value: '%2$lldページ中 %1$lldページ', locale: 'ja' });
  assert.equal(r2.ok, true);
  assert.equal(r2.blocking.length, 0);

  const r3 = validateCopyValue({ baseline: 'Progress %.1f%%', value: '%.1f%% 完了', locale: 'ja' });
  assert.equal(r3.ok, true);
});

test('placeholders: blocking 7 codes — PH_MISSING, PH_EXTRA, PH_TYPE, PH_MIXED, ICU_UNBALANCED, EMPTY_VALUE, READONLY', () => {
  // 1. PH_MISSING
  const missing = validateCopyValue({ baseline: '%lld books · %@', value: '%1$lld冊', locale: 'ja' });
  assert.equal(missing.ok, false);
  assert.ok(missing.blocking.some(d => d.code === 'PH_MISSING'));

  // 2. PH_EXTRA
  const extra = validateCopyValue({ baseline: '%@', value: '%1$@ (%2$@)', locale: 'ja' });
  assert.equal(extra.ok, false);
  assert.ok(extra.blocking.some(d => d.code === 'PH_EXTRA'));

  // 3. PH_TYPE
  const typeMismatch = validateCopyValue({ baseline: '%lld items', value: '%@ items', locale: 'en' });
  assert.equal(typeMismatch.ok, false);
  assert.ok(typeMismatch.blocking.some(d => d.code === 'PH_TYPE'));

  // 4. PH_MIXED
  const mixed = validateCopyValue({ baseline: '%@ and %@', value: '%@ と %1$@', locale: 'ja' });
  assert.equal(mixed.ok, false);
  assert.ok(mixed.blocking.some(d => d.code === 'PH_MIXED'));

  // 5. ICU_UNBALANCED
  const unbalanced = validateCopyValue({ baseline: 'Hello {name}', value: 'こんにちは {name', locale: 'ja' });
  assert.equal(unbalanced.ok, false);
  assert.ok(unbalanced.blocking.some(d => d.code === 'ICU_UNBALANCED'));

  const extraClose = validateCopyValue({ baseline: 'Hello {name}', value: 'こんにちは {name}}', locale: 'ja' });
  assert.equal(extraClose.ok, false);
  assert.ok(extraClose.blocking.some(d => d.code === 'ICU_UNBALANCED'));

  // 6. EMPTY_VALUE
  const empty = validateCopyValue({ baseline: 'Save', value: '', locale: 'ja' });
  assert.equal(empty.ok, false);
  assert.ok(empty.blocking.some(d => d.code === 'EMPTY_VALUE'));

  // 7. READONLY
  const readonly = validateCopyValue({ baseline: 'v1.0', value: 'v2.0', locale: 'ja', readonly: true });
  assert.equal(readonly.ok, false);
  assert.ok(readonly.blocking.some(d => d.code === 'READONLY'));
});

test('placeholders: plural omission exception downgrades missing int in zero/one/two to PH_PLURAL_OMITTED, blocks other', () => {
  // zero / one / two omitting int -> warning PH_PLURAL_OMITTED, NOT blocking
  for (const cat of ['zero', 'one', 'two'] as const) {
    const res = validateCopyValue({
      baseline: '%lld books',
      value: '一冊の本',
      locale: 'ja',
      pluralCategory: cat,
    });
    assert.equal(res.ok, true, `expected ok=true for pluralCategory=${cat}`);
    assert.equal(res.blocking.length, 0);
    assert.ok(res.warnings.some(w => w.code === 'PH_PLURAL_OMITTED'));
  }

  // plural 'one' omitting int but keeping object %2$@ -> ok with PH_PLURAL_OMITTED
  const keepObj = validateCopyValue({
    baseline: '%lld books · %@',
    value: '1冊・%2$@',
    locale: 'ja',
    pluralCategory: 'one',
  });
  assert.equal(keepObj.ok, true);
  assert.ok(keepObj.warnings.some(w => w.code === 'PH_PLURAL_OMITTED'));

  // plural 'one' omitting object %2$@ -> STILL blocking PH_MISSING
  const missObj = validateCopyValue({
    baseline: '%lld books · %@',
    value: '%1$lld冊',
    locale: 'ja',
    pluralCategory: 'one',
  });
  assert.equal(missObj.ok, false);
  assert.ok(missObj.blocking.some(d => d.code === 'PH_MISSING'));

  // plural 'other' omitting int -> STILL blocking PH_MISSING
  const missOther = validateCopyValue({
    baseline: '%lld books',
    value: 'たくさんの本',
    locale: 'ja',
    pluralCategory: 'other',
  });
  assert.equal(missOther.ok, false);
  assert.ok(missOther.blocking.some(d => d.code === 'PH_MISSING'));
});

test('placeholders: soft warning 6 codes — MAX_CHARS, STALE_ENTRY, UNTRANSLATED, NEWLINE_COUNT, EDGE_SPACE, PH_PLURAL_OMITTED', () => {
  // 1. MAX_CHARS
  const maxChars = validateCopyValue({ baseline: 'Theme', value: 'とても長いテーマの名前', locale: 'ja', maxChars: 6 });
  assert.equal(maxChars.ok, true);
  assert.ok(maxChars.warnings.some(w => w.code === 'MAX_CHARS'));

  // 2. STALE_ENTRY
  const stale = validateCopyValue({ baseline: 'Old', value: '古い文言', locale: 'ja', extractionState: 'stale' });
  assert.equal(stale.ok, true);
  assert.ok(stale.warnings.some(w => w.code === 'STALE_ENTRY'));

  // 3. UNTRANSLATED (via otherLocales)
  const untranslated = validateCopyValue({
    baseline: 'Save',
    value: '保存',
    locale: 'ja',
    otherLocales: { en: { missing: true, pointer: '/strings/Save/localizations/en' } },
  });
  assert.equal(untranslated.ok, true);
  assert.ok(untranslated.warnings.some(w => w.code === 'UNTRANSLATED'));

  const needsReview = validateCopyValue({
    baseline: 'Save',
    value: '保存',
    locale: 'ja',
    otherLocales: { en: { unit: { value: 'Save', state: 'needs_review', pointer: '' }, pointer: '' } },
  });
  assert.equal(needsReview.ok, true);
  assert.ok(needsReview.warnings.some(w => w.code === 'UNTRANSLATED'));

  // 4. NEWLINE_COUNT
  const newline = validateCopyValue({ baseline: 'Line 1\nLine 2', value: '1行だけ', locale: 'ja' });
  assert.equal(newline.ok, true);
  assert.ok(newline.warnings.some(w => w.code === 'NEWLINE_COUNT'));

  // 5. EDGE_SPACE
  const edgeSpace = validateCopyValue({ baseline: 'Save', value: '保存 ', locale: 'ja' });
  assert.equal(edgeSpace.ok, true);
  assert.ok(edgeSpace.warnings.some(w => w.code === 'EDGE_SPACE'));

  // 6. PH_PLURAL_OMITTED already tested above; also verify validateCopyEdit helper on CopyEntry
  const entry: CopyEntry = {
    id: 'ce_000000000000000000000001',
    group: 'ungrouped',
    label: 'Save',
    locales: {
      ja: { unit: { value: '保存', state: 'translated', pointer: '' }, pointer: '' },
      en: { unit: { value: 'Save', state: 'new', pointer: '' }, pointer: '' },
    },
    maxChars: { ja: 4 },
    placeholders: [],
    sourceRef: { kind: 'xcstrings', file: 'Localizable.xcstrings', key: 'Save', path: ['strings', 'Save'], pointer: '/strings/Save', line: 1 },
    meta: {
      extractionState: 'stale',
      has_substitutions: false,
      has_device_variations: false,
      unknown_keys: [],
      source_language_missing: false,
      style: { colon: ' : ', indent_unit: 2, entry_indent: 4 },
    },
    entry_hash: '0'.repeat(64),
  };
  const editCheck = validateCopyEdit(entry, { locale: 'ja', value: '今すぐ保存する ', sourceLanguage: 'en' });
  assert.equal(editCheck.ok, true);
  const codes = new Set(editCheck.warnings.map(w => w.code));
  assert.ok(codes.has('MAX_CHARS'));
  assert.ok(codes.has('STALE_ENTRY'));
  assert.ok(codes.has('UNTRANSLATED'));
  assert.ok(codes.has('EDGE_SPACE'));
});

test('count: Intl.Segmenter grapheme counting and placeholder sample substitution', () => {
  // Grapheme clusters (emoji ZWJ, flag, combining dakuten) count as 1 each
  assert.equal(countGraphemes('👨‍👩‍👧‍👦', 'ja'), 1);
  assert.equal(countGraphemes('🇯🇵', 'ja'), 1);
  assert.equal(countGraphemes('か\u3099', 'ja'), 1);
  assert.equal(countGraphemes('日本語abc', 'ja'), 6);

  // Default sample lengths: int=3, float=4, object=6, cstring=6, %%=1
  assert.equal(countCopyChars('合計 %lld冊', 'ja').count, 3 + 3 + 1); // '合計 '(3) + int(3) + '冊'(1) = 7
  assert.equal(countCopyChars('%.1f%%', 'ja').count, 4 + 1);           // float(4) + %%(1) = 5
  assert.equal(countCopyChars('著者: %@', 'ja').count, 4 + 6);        // '著者: '(4) + object(6) = 10
  assert.equal(countCopyChars('%s!', 'en').count, 6 + 1);             // cstring(6) + '!'(1) = 7

  // Explicit sample overrides default length (and matches %1$@ <-> %@ by position+type)
  const samples: CopyPlaceholder[] = [
    { token: '%lld', position: 1, type: 'int', syntax: 'printf', sample: '12' },
    { token: '%@', position: 2, type: 'object', syntax: 'printf', sample: '52 KB' },
  ];
  // '%1$lld冊・%2$@' -> '12'(2) + '冊・'(2) + '52 KB'(5) = 9
  const withSample = countCopyChars('%1$lld冊・%2$@', 'ja', samples);
  assert.equal(withSample.count, 9);
  assert.equal(withSample.placeholderCount, 2);

  // %%@ is percent_literal + literal '@', NOT %@
  const pctAt = extractPlaceholders('100%%@');
  assert.deepEqual(pctAt.map(p => [p.token, p.type]), [['%%', 'percent_literal']]);
  assert.equal(countCopyChars('100%%@', 'en').count, 3 + 1 + 1);
});

test('placeholders: validates %% counts, named placeholders, and ICU escaped braces / contractions', () => {
  // %% count mismatch
  assert.equal(validateCopyValue({ baseline: '100%%', value: '100%', locale: 'ja' }).blocking[0]?.code, 'PH_MISSING');
  assert.equal(validateCopyValue({ baseline: '100%%', value: '100%%%%', locale: 'ja' }).blocking[0]?.code, 'PH_EXTRA');

  // Named placeholder mismatch (ICU, Mustache, template literal)
  assert.equal(validateCopyValue({ baseline: 'Hello {name}', value: 'こんにちは', locale: 'ja' }).blocking[0]?.code, 'PH_MISSING');
  assert.equal(validateCopyValue({ baseline: 'Hello {{name}}', value: 'こんにちは {{other}}', locale: 'ja' }).ok, false);
  assert.equal(validateCopyValue({ baseline: 'Press ${key}', value: '押す', locale: 'ja' }).blocking[0]?.code, 'PH_MISSING');

  // ICU escaped literal braces and English contractions are balanced
  assert.equal(validateCopyValue({ baseline: "Don't delete {name}", value: "Don't remove {name}", locale: 'en' }).ok, true);
  assert.equal(validateCopyValue({ baseline: "'{'literal'}' {name}", value: "'{'文字'}' {name}", locale: 'ja' }).ok, true);
});

test('placeholders: regression B4 — does not falsely block already-unbalanced non-ICU baselines with ICU_UNBALANCED', () => {
  // Baseline itself has unbalanced brace (code snippet / emoticon): saving unchanged or translated must NOT be blocked
  const snippet = validateCopyValue({ baseline: 'if (x) {', value: 'if (x) {', locale: 'en' });
  assert.equal(snippet.ok, true);
  assert.equal(snippet.blocking.some(d => d.code === 'ICU_UNBALANCED'), false);

  const emoticon = validateCopyValue({ baseline: 'Done :}', value: '完了 :}', locale: 'ja' });
  assert.equal(emoticon.ok, true);
  assert.equal(emoticon.blocking.some(d => d.code === 'ICU_UNBALANCED'), false);

  // Balanced baseline turned unbalanced MUST still block
  const broken = validateCopyValue({ baseline: 'Plain text', value: 'テキスト {', locale: 'ja' });
  assert.equal(broken.ok, false);
  assert.ok(broken.blocking.some(d => d.code === 'ICU_UNBALANCED'));
});

test('placeholders: regression B5 — validateCopyEdit uses explicit sourceLanguage and rejects omitted sourceLanguage for xcstrings', () => {
  const jaSourceEntry: CopyEntry = {
    id: 'ce_000000000000000000000002',
    group: 'ungrouped',
    label: 'items_count',
    locales: {
      ja: { unit: { value: '%lld件のアイテム', state: 'translated', pointer: '' }, pointer: '' },
      en: { unit: { value: 'Items', state: 'new', pointer: '' }, pointer: '' },
    },
    placeholders: [{ token: '%lld', position: 1, type: 'int', syntax: 'printf' }],
    sourceRef: { kind: 'xcstrings', file: 'Localizable.xcstrings', key: 'items_count', path: ['strings', 'items_count'], pointer: '/strings/items_count', line: 1 },
    meta: {
      has_substitutions: false,
      has_device_variations: false,
      unknown_keys: [],
      source_language_missing: false,
      style: { colon: ' : ', indent_unit: 2, entry_indent: 4 },
    },
    entry_hash: '0'.repeat(64),
  };

  // With sourceLanguage: 'ja', editing en without %lld MUST block with PH_MISSING
  const checked = validateCopyEdit(jaSourceEntry, { locale: 'en', value: 'All items', sourceLanguage: 'ja' });
  assert.equal(checked.ok, false);
  assert.ok(checked.blocking.some(d => d.code === 'PH_MISSING'));

  // Omitting sourceLanguage on xcstrings entry must throw (no silent fallback to 'en')
  assert.throws(
    () => (validateCopyEdit as (e: CopyEntry, ed: unknown) => unknown)(jaSourceEntry, { locale: 'en', value: 'All items' }),
  );
});
