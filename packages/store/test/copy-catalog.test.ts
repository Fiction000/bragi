import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BragiToolError,
  MAX_SNAPSHOT_BYTES,
  deriveCatalogId,
  deriveEntryId,
  deriveSnapshotEntryId,
  escapeJsonPointer,
  sha256Hex,
  toJsonPointer,
  validateSnapshotCatalog,
} from '../src/index.ts';

function validSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 'bragi.copy-catalog/1',
    label: 'sample-web',
    adapter: 'snapshot',
    source_language: 'ja',
    locales: ['ja', 'en'],
    base: {
      kind: 'snapshot',
      snapshot_id: 'cs_01TEST',
      repo_sha: '8d14070abcdef',
      submitted_by: 'agent-1',
      submitted_at: '2026-12-12T10:00:00Z',
    },
    groups: [{ id: 'home', label: 'ホーム', order: 0 }],
    entries: [
      {
        id: 'ce_attacker_forged_id',
        group: 'home',
        label: 'トップ見出し',
        locales: {
          ja: { unit: { value: '書くことに、静かな場所を', state: null, pointer: '' }, pointer: '' },
          en: { unit: { value: 'A quiet place to write', state: null, pointer: '' }, pointer: '' },
        },
        maxChars: { ja: 24, en: 40 },
        placeholders: [],
        sourceRef: {
          kind: 'code',
          file: 'src/pages/index.astro',
          line: 42,
          column: 10,
          end_line: 42,
          end_column: 22,
          literal_hash: sha256Hex('書くことに、静かな場所を'),
          context_before: '<h1>',
          context_after: '</h1>',
          quote: 'jsx_text',
        },
      },
    ],
    ...overrides,
  };
}

test('catalog: deriveCatalogId and deriveEntryId are deterministic and collision-free', () => {
  const catA = deriveCatalogId('sample-app', 'app/Localizable.xcstrings');
  const catB = deriveCatalogId('sample-app', 'app/Localizable.xcstrings');
  const catC = deriveCatalogId('other-app', 'app/Localizable.xcstrings');
  assert.match(catA, /^cat_[0-9a-f]{16}$/);
  assert.equal(catA, catB);
  assert.notEqual(catA, catC);

  const flatId = deriveEntryId(catA, ['hero.title']);
  const nestedId = deriveEntryId(catA, ['hero', 'title']);
  assert.match(flatId, /^ce_[0-9a-f]{24}$/);
  assert.match(nestedId, /^ce_[0-9a-f]{24}$/);
  assert.notEqual(flatId, nestedId);
});

test('catalog: RFC 6901 JSON Pointer escaping handles ~ before / and preserves dots', () => {
  assert.equal(escapeJsonPointer('a~b/c'), 'a~0b~1c');
  assert.equal(escapeJsonPointer('~1'), '~01');
  assert.equal(toJsonPointer([]), '');
  assert.equal(toJsonPointer(['strings', '%lld books']), '/strings/%lld books');
  assert.equal(toJsonPointer(['strings', 'ja.wiktionary.org']), '/strings/ja.wiktionary.org');
  assert.equal(toJsonPointer(['strings', 'Open in App/Library']), '/strings/Open in App~1Library');
  assert.equal(toJsonPointer(['strings', 'tilde~key/sub', 0]), '/strings/tilde~0key~1sub/0');
});

test('catalog: validateSnapshotCatalog accepts valid snapshot and derives server entry IDs', () => {
  const catalogId = deriveCatalogId('sample-web', 'snapshot');
  const input = validSnapshot();
  const validated = validateSnapshotCatalog(input, { catalogId });
  assert.equal(validated.schema, 'bragi.copy-catalog/1');
  assert.equal(validated.catalog_id, catalogId);
  assert.equal(validated.entries.length, 1);

  const expectedEntryId = deriveSnapshotEntryId(catalogId, {
    file: 'src/pages/index.astro',
    line: 42,
    literal_hash: sha256Hex('書くことに、静かな場所を'),
  });
  assert.equal(validated.entries[0].id, expectedEntryId);
  assert.notEqual(validated.entries[0].id, 'ce_attacker_forged_id');
});

test('catalog: validateSnapshotCatalog accepts EN-only snapshot catalogs', () => {
  const input = validSnapshot({
    source_language: 'en',
    locales: ['en'],
    entries: [
      {
        group: 'home',
        label: 'Hero title',
        locales: {
          en: { unit: { value: 'Daily Digest', state: null, pointer: '' }, pointer: '' },
        },
        placeholders: [],
        sourceRef: {
          kind: 'code',
          file: 'public/static/paper.js',
          line: 13,
          column: 1,
          end_line: 13,
          end_column: 20,
          literal_hash: sha256Hex('Daily Digest'),
          context_before: 'title: "',
          context_after: '"',
          quote: '"',
        },
      },
    ],
  });
  const validated = validateSnapshotCatalog(input);
  assert.equal(validated.locales[0], 'en');
  assert.equal(validated.entries[0].locales.en?.unit?.value, 'Daily Digest');
});

test('catalog: validateSnapshotCatalog rejects payloads exceeding 2 MiB with TOO_LARGE', () => {
  const hugeBytes = new Uint8Array(MAX_SNAPSHOT_BYTES + 1);
  assert.throws(
    () => validateSnapshotCatalog(hugeBytes),
    (e: unknown) => e instanceof BragiToolError && e.code === 'TOO_LARGE',
  );
  assert.throws(
    () => validateSnapshotCatalog(validSnapshot(), { rawByteLength: MAX_SNAPSHOT_BYTES + 1 }),
    (e: unknown) => e instanceof BragiToolError && e.code === 'TOO_LARGE',
  );
});

test('catalog: validateSnapshotCatalog rejects unsafe sourceRef.file paths (/, .., \\, NUL, drive)', () => {
  for (const badFile of ['/etc/passwd', '../secret.ts', 'src/../secret.ts', 'src\\pages\\index.astro', 'src/index\u0000.astro', 'C:foo/bar.ts', '']) {
    const snap = validSnapshot();
    const entries = snap.entries as Array<Record<string, unknown>>;
    (entries[0].sourceRef as Record<string, unknown>).file = badFile;
    assert.throws(
      () => validateSnapshotCatalog(snap),
      (e: unknown) => e instanceof BragiToolError && e.code === 'SCHEMA_INVALID',
      `expected rejection for file=${JSON.stringify(badFile)}`,
    );
  }
});

test('catalog: validateSnapshotCatalog rejects schema violations (label, adapter, locales, maxChars, value length)', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['wrong schema', validSnapshot({ schema: 'bragi.copy-catalog/99' })],
    ['wrong adapter', validSnapshot({ adapter: 'xcstrings' })],
    ['label with slash', validSnapshot({ label: 'foo/bar' })],
    ['empty label', validSnapshot({ label: '' })],
    ['bad locale', validSnapshot({ locales: ['INVALID_LOCALE!'] })],
    ['too many locales', validSnapshot({ locales: ['ja', 'en', 'fr', 'de', 'es', 'it', 'ko', 'pt', 'nl'] })],
    ['missing primary locale in entry', (() => {
      const s = validSnapshot();
      (s.entries as Array<Record<string, unknown>>)[0].locales = { en: { unit: { value: 'only en', state: null, pointer: '' }, pointer: '' } };
      return s;
    })()],
    ['maxChars out of range', (() => {
      const s = validSnapshot();
      (s.entries as Array<Record<string, unknown>>)[0].maxChars = { ja: 0 };
      return s;
    })()],
    ['value > 4000 chars', (() => {
      const s = validSnapshot();
      ((s.entries as Array<Record<string, unknown>>)[0].locales as Record<string, { unit: { value: string } }>).ja.unit.value = 'あ'.repeat(4001);
      return s;
    })()],
    ['bad literal_hash', (() => {
      const s = validSnapshot();
      ((s.entries as Array<Record<string, unknown>>)[0].sourceRef as Record<string, unknown>).literal_hash = 'not-a-sha256';
      return s;
    })()],
  ];

  for (const [name, payload] of cases) {
    assert.throws(
      () => validateSnapshotCatalog(payload),
      (e: unknown) => e instanceof BragiToolError && e.code === 'SCHEMA_INVALID',
      `expected SCHEMA_INVALID for ${name}`,
    );
  }
});
