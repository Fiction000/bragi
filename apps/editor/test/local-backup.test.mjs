// The unsaved copy the editor keeps in this browser is filed under the place its article belongs to. Two places can hold an
// article at the same path (the same address), so without the place a copy made in one would open in the other.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backupKey, fileUnplacedBackups, takeBackup } from '../src/local-backup.mjs';

function memory(entries = {}) {
  const map = new Map(Object.entries(entries));
  return {
    get length() { return map.size; },
    key: i => [...map.keys()][i] ?? null,
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: k => { map.delete(k); },
    dump: () => Object.fromEntries(map),
  };
}

test('the same article address in two places gets two copies', () => {
  const s = memory();
  s.setItem(backupKey('placeA', 'run1', 'v1'), 'A text');
  assert.equal(takeBackup(s, 'placeB', 'run1', 'v1'), null, 'a copy made in A never opens in B');
  assert.equal(takeBackup(s, 'placeA', 'run1', 'v1'), 'A text');
});

test('a copy kept before copies were filed by place opens where it was made, once, and then lives under that place', () => {
  const s = memory({ 'wle:run1:v1': 'old text', 'wle:run1:v1:conflict-5': 'kept aside', 'bragi.theme': 'dark' });
  assert.equal(takeBackup(s, 'placeA', 'run1', 'v1'), 'old text');
  assert.deepEqual(s.dump(), { 'wle@placeA:run1:v1': 'old text', 'wle:run1:v1:conflict-5': 'kept aside', 'bragi.theme': 'dark' });
});

test('leaving a place files every copy not yet filed under it, so none of them can open in the next place', () => {
  const s = memory({ 'wle:run1:v1': 'old text', 'wle:run2:v9:conflict-5': 'kept aside', 'wle@placeA:run3:v1': 'filed', 'wle@placeZ:run1:v1': 'other', 'bragi.lang': 'en' });
  fileUnplacedBackups(s, 'placeA');
  assert.deepEqual(s.dump(), { 'wle@placeA:run1:v1': 'old text', 'wle@placeA:run2:v9:conflict-5': 'kept aside', 'wle@placeA:run3:v1': 'filed', 'wle@placeZ:run1:v1': 'other', 'bragi.lang': 'en' });
  assert.equal(takeBackup(s, 'placeB', 'run1', 'v1'), null);
  assert.equal(takeBackup(s, 'placeA', 'run1', 'v1'), 'old text');
});

test('a copy is never moved over one already filed under the place', () => {
  const s = memory({ 'wle:run1:v1': 'older', 'wle@placeA:run1:v1': 'newer' });
  fileUnplacedBackups(s, 'placeA');
  assert.equal(s.getItem('wle@placeA:run1:v1'), 'newer');
  assert.equal(s.getItem('wle:run1:v1'), null);
});

test('an editor opened with no place (a server started with --run) keeps the old address', () => {
  assert.equal(backupKey('', 'run1', 'v1'), 'wle:run1:v1');
});
