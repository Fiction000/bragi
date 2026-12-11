import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setLang } from '../src/i18n.ts';
import { EMPTY_QUERY, MAX_ROWS, folderCounts, folderLabel, isNarrowed, matches, relativeTime, sortDrafts, statusCounts, statusOf, windowOf } from '../src/drafts-view.ts';

const d = (slug, title, over = {}) => ({ slug, title, stage: 'writing', ...over });
const titles = list => list.map(x => x.title);

test('newest first by default, with drafts that have no time last and ties broken by title', () => {
  const list = [d('a', '102A Gateway', { updatedAt: '2026-10-01T00:00:00Z' }), d('b', 'Zebra', { updatedAt: '2026-12-07T02:40:00Z' }), d('c', 'Alpha'), d('e', 'Beta', { updatedAt: '2026-10-01T00:00:00Z' })];
  assert.deepEqual(titles(sortDrafts(list, 'updated')), ['Zebra', '102A Gateway', 'Beta', 'Alpha']);
  assert.deepEqual(titles(sortDrafts(list, 'name')), ['102A Gateway', 'Alpha', 'Beta', 'Zebra']);
});

test('search folds width and case and needs every word somewhere in title, folder or slug', () => {
  const x = d('ci-faster-1234', '「How I made our CI 20x faster」', { folder: 'Agent/Notes' });
  const q = text => ({ ...EMPTY_QUERY, text });
  assert.ok(matches(x, q('ｃｉ faster')));
  assert.ok(matches(x, q('notes ci')));
  assert.ok(matches(x, q('1234')));
  assert.ok(!matches(x, q('ci blog')));
  assert.ok(!isNarrowed(q('  ')));
});

test('folder and state filters, and statuses that only speak when they say something', () => {
  const a = d('a', 'A', { folder: 'Blog', edited: true }), b = d('b', 'B', { folder: '' }), c = d('c', 'C', { folder: 'Blog', stage: 'finished' });
  assert.deepEqual([a, b, c].map(statusOf), ['writing', 'writing', 'finished']);
  assert.deepEqual(titles([a, b, c].filter(x => matches(x, { ...EMPTY_QUERY, folder: 'Blog' }))), ['A', 'C']);
  assert.deepEqual(titles([a, b, c].filter(x => matches(x, { ...EMPTY_QUERY, folder: '' }))), ['B']);
  assert.deepEqual(titles([a, b, c].filter(x => matches(x, { ...EMPTY_QUERY, status: 'writing' }))), ['A', 'B']);
  // One count behind the head, the pills and the headings: it follows search and folder, never the pill itself.
  assert.deepEqual(statusCounts([a, b, c], EMPTY_QUERY), { writing: 2, finished: 1 });
  assert.deepEqual(statusCounts([a, b, c], { ...EMPTY_QUERY, folder: 'Blog', status: 'finished' }), { writing: 1, finished: 1 });
  assert.deepEqual(folderCounts([a, b, c, d('p', 'P')]), [{ folder: '', n: 1 }, { folder: 'Blog', n: 2 }]);
});

test('folder labels never show a raw path, and relative times read naturally in both languages', () => {
  setLang('ja');
  assert.equal(folderLabel('Agent/Notes'), 'Agent / Notes');
  assert.equal(folderLabel(''), '直下');
  const now = new Date(2026, 11, 7, 11, 48);
  const ago = ms => new Date(now.getTime() - ms).toISOString();
  assert.equal(relativeTime(ago(20_000), now), 'たった今');
  assert.equal(relativeTime(ago(12 * 60_000), now), '12 分前');
  assert.equal(relativeTime(ago(3 * 3_600_000), now), '3 時間前');
  assert.equal(relativeTime(new Date(2026, 11, 6, 23, 0).toISOString(), now), '昨日');
  assert.equal(relativeTime(new Date(2026, 11, 5, 9, 0).toISOString(), now), '12月5日');
  assert.equal(relativeTime(new Date(2025, 9, 3).toISOString(), now), '2025年10月');
  assert.equal(relativeTime(undefined, now), '');
  setLang('en');
  assert.equal(relativeTime(ago(20_000), now), 'just now');
  assert.equal(relativeTime(ago(12 * 60_000), now), '12 min ago');
  assert.equal(relativeTime(ago(3_600_000), now), '1 hour ago');
  assert.equal(relativeTime(new Date(2026, 11, 6, 23, 0).toISOString(), now), 'yesterday');
  assert.equal(relativeTime(new Date(2026, 11, 5).toISOString(), now), 'Dec 5');
  assert.equal(relativeTime(new Date(2025, 9, 3).toISOString(), now), 'Oct 2025');
  setLang('ja');
});

test('a filter holds only while its control is on screen and its folder still exists', async () => {
  const { effectiveQuery } = await import('../src/drafts-view.ts');
  const folders = [{ folder: 'Blog', n: 3 }, { folder: 'Notes', n: 2 }];
  const q = { ...EMPTY_QUERY, text: 'x', folder: 'Gone', status: 'writing' };
  assert.deepEqual(effectiveQuery(q, { toolbar: true, folders, pills: true }), { ...q, folder: null });
  assert.equal(effectiveQuery({ ...q, folder: 'Blog' }, { toolbar: true, folders, pills: true }).folder, 'Blog');
  assert.equal(effectiveQuery({ ...q, folder: 'Blog' }, { toolbar: true, folders: [folders[0]], pills: true }).folder, null, 'one folder left: the select is gone');
  assert.equal(effectiveQuery(q, { toolbar: true, folders, pills: false }).status, 'all');
  assert.deepEqual(effectiveQuery({ ...q, sort: 'name' }, { toolbar: false, folders, pills: true }), EMPTY_QUERY);
});

// Typing in the search or flipping the sort runs over every row; the per-row text and the language's collator are made once.
test('a keystroke does not fold every row again, and sorting makes one collator per language', () => {
  const list = Array.from({ length: 2000 }, (_, i) => d(`s${i}`, `ＡＢＣ 記事 ${i}`, { folder: i % 2 ? 'Notes' : '', updatedAt: new Date(1_700_000_000_000 + i * 1000).toISOString() }));
  const q = { ...EMPTY_QUERY, text: 'abc 記事' };
  assert.equal(list.filter(x => matches(x, q)).length, 2000, 'NFKC and case still fold');
  const normalize = String.prototype.normalize;
  let folds = 0;
  String.prototype.normalize = function (...args) { folds++; return normalize.apply(this, args); };
  try {
    for (const text of ['a', 'ab', 'abc', 'abc 記']) list.filter(x => matches(x, { ...q, text }));
  } finally { String.prototype.normalize = normalize; }
  assert.ok(folds < 100, `${folds} folds for four keystrokes over 2000 rows`);

  const Collator = Intl.Collator;
  let made = 0;
  Intl.Collator = function (...args) { made++; return new Collator(...args); };
  try {
    setLang('ja');
    for (let i = 0; i < 5; i++) { sortDrafts(list, 'name'); sortDrafts(list, 'updated'); folderCounts(list); }
    setLang('en');
    const en = sortDrafts([d('b', 'b'), d('a', 'B'), d('c', 'a')], 'name');
    assert.deepEqual(titles(en), ['a', 'B', 'b']);
  } finally { Intl.Collator = Collator; setLang('ja'); }
  assert.ok(made <= 2, `${made} collators for one language and then another`);
});

test('a long list draws only the rows that meet the screen band, never more than 30, with the rest as space of their height', () => {
  const rows = n => Array.from({ length: n }, () => 50);
  // 10,000 rows of 50px, the band 1,000..1,900: rows 20..37, spacers for the 20 above and the 9,962 below.
  assert.deepEqual(windowOf(rows(10_000), 1000, 1900), { start: 20, end: 38, top: 1000, bottom: 9_962 * 50 });
  // Rows of 5px cannot fill the page with more than 30 rows: the cap holds whatever the band.
  const tiny = windowOf(Array.from({ length: 500 }, () => 5), 0, 900);
  assert.equal(tiny.end - tiny.start, MAX_ROWS);
  assert.equal(tiny.top + (tiny.end - tiny.start) * 5 + tiny.bottom, 2500, 'heights add up to the whole list');
  // Rows not yet seen count as the average of those that were.
  assert.deepEqual(windowOf([100, null, null, null], 150, 250), { start: 1, end: 3, top: 100, bottom: 100 });
  // A band past the end (the list scrolled out above) draws nothing and keeps the whole height above.
  assert.deepEqual(windowOf(rows(10), 900, 1000), { start: 10, end: 10, top: 500, bottom: 0 });
});
