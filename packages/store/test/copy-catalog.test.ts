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
    column: 10,
    end_line: 42,
    end_column: 22,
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
  const validated = validateSnapshotCatalog(input, { sourceKey: 'reader-web' });
  assert.equal(validated.locales[0], 'en');
  assert.equal(validated.entries[0].locales.en?.unit?.value, 'Daily Digest');
});

test('catalog: validateSnapshotCatalog rejects payloads exceeding 2 MiB with TOO_LARGE', () => {
  const hugeBytes = new Uint8Array(MAX_SNAPSHOT_BYTES + 1);
  assert.throws(
    () => validateSnapshotCatalog(hugeBytes, { sourceKey: 'sample-web' }),
    (e: unknown) => e instanceof BragiToolError && e.code === 'TOO_LARGE',
  );
  assert.throws(
    () => validateSnapshotCatalog(validSnapshot(), { sourceKey: 'sample-web', rawByteLength: MAX_SNAPSHOT_BYTES + 1 }),
    (e: unknown) => e instanceof BragiToolError && e.code === 'TOO_LARGE',
  );
});

test('catalog: validateSnapshotCatalog rejects unsafe sourceRef.file paths (/, .., \\, NUL, drive) and allows foo..bar.ts', () => {
  for (const badFile of ['/etc/passwd', '../secret.ts', 'src/../secret.ts', 'src/..', 'src/./index.ts', 'src//index.ts', 'src\\pages\\index.astro', 'src/index\u0000.astro', 'C:foo/bar.ts', '']) {
    const snap = validSnapshot();
    const entries = snap.entries as Array<Record<string, unknown>>;
    (entries[0].sourceRef as Record<string, unknown>).file = badFile;
    assert.throws(
      () => validateSnapshotCatalog(snap, { sourceKey: 'sample-web' }),
      (e: unknown) => e instanceof BragiToolError && e.code === 'SCHEMA_INVALID',
      `expected rejection for file=${JSON.stringify(badFile)}`,
    );
  }
  // Legitimate filename containing ".." inside a path segment must be accepted
  const okSnap = validSnapshot();
  ((okSnap.entries as Array<Record<string, unknown>>)[0].sourceRef as Record<string, unknown>).file = 'src/foo..bar.ts';
  const ok = validateSnapshotCatalog(okSnap, { sourceKey: 'sample-web' });
  assert.equal(ok.entries[0].sourceRef.file, 'src/foo..bar.ts');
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
      () => validateSnapshotCatalog(payload, { sourceKey: 'sample-web' }),
      (e: unknown) => e instanceof BragiToolError && e.code === 'SCHEMA_INVALID',
      `expected SCHEMA_INVALID for ${name}`,
    );
  }
});

test('catalog: regression B1 — never trusts rawObj.catalog_id and requires server catalogId or sourceKey', () => {
  const forged = validSnapshot({ catalog_id: 'cat_deadbeef01234567' });
  const validated = validateSnapshotCatalog(forged, { sourceKey: 'sample-web' });
  const expectedCatId = deriveCatalogId('sample-web', 'snapshot');
  assert.equal(validated.catalog_id, expectedCatId);
  assert.notEqual(validated.catalog_id, 'cat_deadbeef01234567');

  assert.throws(
    () => (validateSnapshotCatalog as (input: unknown, opts?: unknown) => unknown)(forged),
    (e: unknown) => e instanceof BragiToolError && e.code === 'SCHEMA_INVALID',
  );
});

test('catalog: regression B2 — strictly validates and reconstructs entry.screenshot, stripping extra keys', () => {
  const validShot = validSnapshot();
  ((validShot.entries as Array<Record<string, unknown>>)[0]).screenshot = {
    shot_id: 'shot_0123456789abcdef',
    rect: { x: 0.1, y: 0.2, w: 0.5, h: 0.25, extraRectKey: 'strip' },
    captured_at: '2026-12-12T10:00:00Z',
    git_sha: '8d14070abcdef',
    extraTopKey: 'strip-me',
  };
  const ok = validateSnapshotCatalog(validShot, { sourceKey: 'sample-web' });
  assert.deepEqual(ok.entries[0].screenshot, {
    shot_id: 'shot_0123456789abcdef',
    rect: { x: 0.1, y: 0.2, w: 0.5, h: 0.25 },
    captured_at: '2026-12-12T10:00:00Z',
    git_sha: '8d14070abcdef',
  });
  assert.equal('extraTopKey' in (ok.entries[0].screenshot as unknown as Record<string, unknown>), false);
  assert.equal('extraRectKey' in (ok.entries[0].screenshot!.rect as unknown as Record<string, unknown>), false);

  const badShots: Array<[string, unknown]> = [
    ['traversal shot_id', { shot_id: '../../etc/passwd' }],
    ['NUL shot_id', { shot_id: 'shot_0123456789abcdef\0' }],
    ['non-hex shot_id', { shot_id: 'shot_nothex123456789' }],
    ['non-object screenshot', 'shot_0123456789abcdef'],
    ['rect w=0', { shot_id: 'shot_0123456789abcdef', rect: { x: 0, y: 0, w: 0, h: 0.5 } }],
    ['rect x<0', { shot_id: 'shot_0123456789abcdef', rect: { x: -0.1, y: 0, w: 0.5, h: 0.5 } }],
    ['rect NaN', { shot_id: 'shot_0123456789abcdef', rect: { x: Number.NaN, y: 0, w: 0.5, h: 0.5 } }],
    ['rect string', { shot_id: 'shot_0123456789abcdef', rect: { x: '0.1', y: 0, w: 0.5, h: 0.5 } }],
    ['rect h>1', { shot_id: 'shot_0123456789abcdef', rect: { x: 0, y: 0, w: 0.5, h: 1.1 } }],
    ['invalid git_sha', { shot_id: 'shot_0123456789abcdef', git_sha: 'not-hex/../../' }],
    ['control char captured_at', { shot_id: 'shot_0123456789abcdef', captured_at: '2026\n12' }],
  ];
  for (const [name, shot] of badShots) {
    const snap = validSnapshot();
    ((snap.entries as Array<Record<string, unknown>>)[0]).screenshot = shot;
    assert.throws(
      () => validateSnapshotCatalog(snap, { sourceKey: 'sample-web' }),
      (e: unknown) => e instanceof BragiToolError && e.code === 'SCHEMA_INVALID',
      `expected SCHEMA_INVALID for ${name}`,
    );
  }
});

test('catalog: regression B3 — differentiates same-line literals by column and rejects duplicate entry IDs', () => {
  const litHash = sha256Hex('OK');
  const makeEntry = (col: number, endCol: number) => ({
    group: 'home',
    label: `OK@${col}`,
    locales: { ja: { unit: { value: 'OK', state: null, pointer: '' }, pointer: '' } },
    placeholders: [],
    sourceRef: {
      kind: 'code',
      file: 'src/buttons.ts',
      line: 10,
      column: col,
      end_line: 10,
      end_column: endCol,
      literal_hash: litHash,
      context_before: '',
      context_after: '',
      quote: '"',
    },
  });

  // Same line, different columns -> distinct entry IDs, succeeds
  const distinct = validateSnapshotCatalog(
    validSnapshot({ entries: [makeEntry(10, 12), makeEntry(20, 22)] }),
    { sourceKey: 'sample-web' },
  );
  assert.equal(distinct.entries.length, 2);
  assert.notEqual(distinct.entries[0].id, distinct.entries[1].id);

  // Exact duplicate (same file, line, column, end_line, end_column, literal_hash) -> SCHEMA_INVALID
  assert.throws(
    () => validateSnapshotCatalog(
      validSnapshot({ entries: [makeEntry(10, 12), makeEntry(10, 12)] }),
      { sourceKey: 'sample-web' },
    ),
    (e: unknown) => e instanceof BragiToolError && e.code === 'SCHEMA_INVALID',
  );
});

test('catalog: regression I1 — ignores caller-supplied entry_hash and computes it deterministically server-side', () => {
  const forgedHash = 'f'.repeat(64);
  const snap = validSnapshot();
  ((snap.entries as Array<Record<string, unknown>>)[0]).entry_hash = forgedHash;
  const validated = validateSnapshotCatalog(snap, { sourceKey: 'sample-web' });
  assert.notEqual(validated.entries[0].entry_hash, forgedHash);
  assert.match(validated.entries[0].entry_hash, /^[0-9a-f]{64}$/);
});
