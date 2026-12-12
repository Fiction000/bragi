import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  deleteCopyChange,
  extractShotRect,
  saveCopyChange,
} from '../src/copy-client.ts';

function sampleEntry(extra = {}) {
  return {
    id: 'entry_1',
    group: 'settings',
    label: 'Theme',
    locales: { ja: { unit: { value: 'テーマ', state: 'translated', pointer: '' }, pointer: '' } },
    placeholders: [],
    sourceRef: { kind: 'xcstrings', file: 'Localizable.xcstrings', key: 'Theme', path: [], pointer: '', line: 1 },
    entry_hash: 'hash_1',
    ...extra,
  };
}

test('extractShotRect returns only the requested shotId from a shot-keyed map and never steals another shot', () => {
  const entry = sampleEntry();
  const metaRow = {
    catalog_id: 'cat_1',
    entry_id: 'entry_1',
    group_id: 'settings',
    max_chars_json: null,
    shot_id: 'shot_b',
    shot_rect_json: JSON.stringify({
      shot_a: { rect: [0.1, 0.2, 0.3, 0.05] },
    }),
    note: null,
    updated_at: '2026-12-12T00:00:00Z',
  };

  assert.deepEqual(extractShotRect(entry, metaRow, 'shot_a'), { x: 0.1, y: 0.2, w: 0.3, h: 0.05 });
  assert.equal(extractShotRect(entry, metaRow, 'shot_b'), null);
  assert.equal(extractShotRect(entry, metaRow, null), null);
  assert.equal(extractShotRect(entry, metaRow, 'toString'), null);
});

test('extractShotRect supports direct rect JSON and matching entry.screenshot fallback', () => {
  const entryWithShot = sampleEntry({
    screenshot: { shot_id: 'shot_a', rect: [0.2, 0.3, 0.4, 0.1] },
  });
  const directMeta = {
    catalog_id: 'cat_1',
    entry_id: 'entry_1',
    group_id: 'settings',
    max_chars_json: null,
    shot_id: 'shot_a',
    shot_rect_json: JSON.stringify([0.05, 0.15, 0.25, 0.08]),
    note: null,
    updated_at: '2026-12-12T00:00:00Z',
  };

  assert.deepEqual(extractShotRect(entryWithShot, directMeta, 'shot_a'), { x: 0.05, y: 0.15, w: 0.25, h: 0.08 });
  assert.deepEqual(extractShotRect(entryWithShot, null, 'shot_a'), { x: 0.2, y: 0.3, w: 0.4, h: 0.1 });
  assert.equal(extractShotRect(entryWithShot, null, 'shot_b'), null);
});

test('saveCopyChange and deleteCopyChange forward optional keepalive and signal options', async () => {
  const calls = [];
  const origFetch = globalThis.fetch;
  const acSave = new AbortController();
  const acDelete = new AbortController();
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response('{}', { status: 200 });
  };
  try {
    await saveCopyChange(
      'cat/1',
      { entry_id: 'e1', locale: 'ja', form: 'plural:other', before: 'old', after: 'new', base_entry_hash: 'h1' },
      { keepalive: true, signal: acSave.signal },
    );
    await deleteCopyChange('cat/1', 'e/1', 'ja', 'plural:other', { keepalive: true, signal: acDelete.signal });
    await saveCopyChange(
      'cat/1',
      { entry_id: 'e1', locale: 'ja', before: 'old', after: 'new', base_entry_hash: 'h1' },
    );
  } finally {
    globalThis.fetch = origFetch;
  }

  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, '/api/copy/catalogs/cat%2F1/changes');
  assert.equal(calls[0].init.method, 'PUT');
  assert.equal(calls[0].init.keepalive, true);
  assert.equal(calls[0].init.signal, acSave.signal);
  assert.equal(calls[1].url, '/api/copy/catalogs/cat%2F1/changes/e%2F1?locale=ja&form=plural%3Aother');
  assert.equal(calls[1].init.method, 'DELETE');
  assert.equal(calls[1].init.keepalive, true);
  assert.equal(calls[1].init.signal, acDelete.signal);
  assert.equal(calls[2].init.keepalive, undefined);
  assert.equal(calls[2].init.signal, undefined);
});
