import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setLang } from '../src/i18n.ts';
import { EMPTY_QUERY, matches } from '../src/drafts-view.ts';
import {
  groupDraftsByCategory,
  normalizeDraftCategory,
  readStoredListOrder,
  resolveListOrder,
  writeStoredListOrder,
} from '../src/draft-sections.ts';

function withLang(lang, fn) {
  setLang(lang);
  try { return fn(); } finally { setLang('ja'); }
}

const draft = (slug, title, over = {}) => ({
  slug,
  title,
  stage: 'awaiting-confirm',
  medium: null,
  ...over,
});

test('normalizeDraftCategory merges Zenn spelling variants and parenthetical annotations', () => {
  withLang('ja', () => {
    const expected = { key: 'zenn', label: 'Zenn' };
    for (const raw of ['Zenn', 'zenn', 'ZENN', 'Zenn (技術記事・未公開下書き用)', 'Zenn（下書き）', '  Ｚｅｎｎ (tech)  ']) {
      assert.deepEqual(normalizeDraftCategory(raw), expected, raw);
    }
  });
});

test('normalizeDraftCategory merges X / SNS (X) / X記事 variants into one X bucket', () => {
  withLang('ja', () => {
    const expected = { key: 'x', label: 'X' };
    for (const raw of [
      'SNS (X @example_author)',
      'SNS（X @example_author）',
      'SNS (X)',
      'X記事 (@example_author)',
      'X記事',
      'x記事（下書き）',
      'X (@example_author)',
      'X',
      'X article',
      'Twitter (@example_author)',
    ]) {
      assert.deepEqual(normalizeDraftCategory(raw), expected, raw);
    }
    // Non-X SNS stays separate from X
    assert.equal(normalizeDraftCategory('SNS (Instagram @example_author)').key, 'custom:sns');
    assert.equal(normalizeDraftCategory('SNS (Instagram @example_author)').label, 'SNS');
  });
});

test('normalizeDraftCategory merges note / ノート and known localized mediums in ja and en', () => {
  withLang('ja', () => {
    assert.deepEqual(normalizeDraftCategory('note'), { key: 'medium:note', label: 'ノート' });
    assert.deepEqual(normalizeDraftCategory('Note'), { key: 'medium:note', label: 'ノート' });
    assert.deepEqual(normalizeDraftCategory('ノート'), { key: 'medium:note', label: 'ノート' });
    assert.deepEqual(normalizeDraftCategory('ノート（下書き）'), { key: 'medium:note', label: 'ノート' });
    assert.deepEqual(normalizeDraftCategory('解説記事（合成データ）'), { key: 'medium:explainer', label: '解説記事' });
    assert.deepEqual(normalizeDraftCategory('docs'), { key: 'medium:doc', label: 'ドキュメント' });
    assert.deepEqual(normalizeDraftCategory('ドキュメント'), { key: 'medium:doc', label: 'ドキュメント' });
  });
  withLang('en', () => {
    assert.deepEqual(normalizeDraftCategory('ノート'), { key: 'medium:note', label: 'Note' });
    assert.deepEqual(normalizeDraftCategory('note'), { key: 'medium:note', label: 'Note' });
    assert.deepEqual(normalizeDraftCategory('エッセイ'), { key: 'medium:essay', label: 'Essay' });
  });
});

test('normalizeDraftCategory canonicalizes domain sites and custom projects and falls back unknowns to その他 / Other', () => {
  withLang('ja', () => {
    assert.deepEqual(normalizeDraftCategory('garden.example'), { key: 'site:garden.example', label: 'garden.example' });
    assert.deepEqual(normalizeDraftCategory('GARDEN.EXAMPLE (ブログ)'), { key: 'site:garden.example', label: 'garden.example' });
    assert.deepEqual(normalizeDraftCategory('Booklog'), { key: 'custom:booklog', label: 'Booklog' });
    assert.deepEqual(normalizeDraftCategory('booklog (iOS)'), { key: 'custom:booklog', label: 'booklog' });
    assert.deepEqual(normalizeDraftCategory('Field Notes'), { key: 'custom:field notes', label: 'Field Notes' });
    assert.deepEqual(normalizeDraftCategory('field  notes (tips)'), { key: 'custom:field notes', label: 'field notes' });
    assert.deepEqual(normalizeDraftCategory('文芸ノート'), { key: 'custom:文芸ノート', label: '文芸ノート' });
    assert.deepEqual(normalizeDraftCategory('文芸ノート（解説）'), { key: 'custom:文芸ノート', label: '文芸ノート' });

    const otherJa = { key: '__other__', label: 'その他' };
    for (const raw of [null, undefined, '', '   ', '()', '（未分類）', '-', '—', 'その他', 'other', 'Other']) {
      assert.deepEqual(normalizeDraftCategory(raw), otherJa, String(raw));
    }
  });
  withLang('en', () => {
    assert.deepEqual(normalizeDraftCategory(null), { key: '__other__', label: 'Other' });
    assert.deepEqual(normalizeDraftCategory(''), { key: '__other__', label: 'Other' });
  });
});

test('groupDraftsByCategory sorts sections by newest item descending, merges case variants, and keeps items newest first', () => {
  withLang('ja', () => {
    const items = [
      draft('zenn-old', 'Zenn 古い記事', { medium: 'Zenn', updatedAt: '2026-12-01T00:00:00Z' }),
      draft('zenn-new', 'Zenn 新しい記事', { medium: 'Zenn (技術記事・未公開下書き用)', updatedAt: '2026-12-10T09:00:00Z' }),
      draft('x-post', 'X ポスト', { medium: 'SNS (X @example_author)', updatedAt: '2026-12-12T10:00:00Z' }),
      draft('x-article', 'X 長文記事', { medium: 'X記事 (@example_author)', updatedAt: '2026-12-11T10:00:00Z' }),
      draft('site-1', 'garden.example 記事', { medium: 'garden.example', updatedAt: '2026-12-09T00:00:00Z' }),
      draft('app-lower', 'アプリ下書き 1', { medium: 'field  notes (tips)', updatedAt: '2026-12-08T12:00:00Z' }),
      draft('app-cased', 'アプリ下書き 2', { medium: 'Field Notes', updatedAt: '2026-12-08T00:00:00Z' }),
      draft('misc-no-time', '未分類メモ', { medium: null }),
    ];

    const groups = groupDraftsByCategory(items);
    assert.deepEqual(
      groups.map(g => ({ key: g.key, label: g.label, slugs: g.items.map(d => d.slug) })),
      [
        { key: 'x', label: 'X', slugs: ['x-post', 'x-article'] },
        { key: 'zenn', label: 'Zenn', slugs: ['zenn-new', 'zenn-old'] },
        { key: 'site:garden.example', label: 'garden.example', slugs: ['site-1'] },
        { key: 'custom:field notes', label: 'Field Notes', slugs: ['app-lower', 'app-cased'] },
        { key: '__other__', label: 'その他', slugs: ['misc-no-time'] },
      ],
    );
  });
});

test('groupDraftsByCategory places その他 after named sections on timestamp ties', () => {
  withLang('ja', () => {
    const ts = '2026-12-10T00:00:00Z';
    const items = [
      draft('a', '未分類', { medium: null, updatedAt: ts }),
      draft('b', 'Zenn記事', { medium: 'Zenn', updatedAt: ts }),
      draft('c', 'サイト記事', { medium: 'garden.example', updatedAt: ts }),
    ];
    const groups = groupDraftsByCategory(items);
    assert.deepEqual(groups.map(g => g.key), ['site:garden.example', 'zenn', '__other__']);
  });
});

test('search filter integrates with grouping: empty sections vanish, counts reflect matches, and medium labels match', () => {
  withLang('ja', () => {
    const items = [
      draft('s1', 'ビルド高速化の記録', { medium: 'Zenn (技術記事・未公開下書き用)', updatedAt: '2026-12-12T00:00:00Z' }),
      draft('s2', '書評メモ', { medium: '文芸ノート', updatedAt: '2026-12-11T00:00:00Z' }),
      draft('s3', '読書メモ', { medium: 'note', updatedAt: '2026-12-10T00:00:00Z' }),
    ];

    const zennOnly = groupDraftsByCategory(items.filter(d => matches(d, { ...EMPTY_QUERY, text: 'zenn' })));
    assert.equal(zennOnly.length, 1);
    assert.equal(zennOnly[0].label, 'Zenn');
    assert.equal(zennOnly[0].items.length, 1);
    assert.equal(zennOnly[0].items[0].slug, 's1');

    const noteOnly = groupDraftsByCategory(items.filter(d => matches(d, { ...EMPTY_QUERY, text: 'ノート' })));
    assert.equal(noteOnly.length, 2);
    assert.deepEqual(noteOnly.map(g => g.label), ['文芸ノート', 'ノート']);

    const none = groupDraftsByCategory(items.filter(d => matches(d, { ...EMPTY_QUERY, text: '一致しない検索語' })));
    assert.deepEqual(none, []);
  });
});

test('list order storage helpers handle valid values, unknown values, SSR/null, and storage exceptions safely', () => {
  const mem = new Map();
  const fakeStorage = {
    getItem: k => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, v); },
  };
  assert.equal(readStoredListOrder(fakeStorage), null);
  assert.equal(resolveListOrder(null, false), 'category');
  assert.equal(resolveListOrder(null, true), 'updated');

  writeStoredListOrder(fakeStorage, 'name');
  assert.equal(readStoredListOrder(fakeStorage), 'name');
  assert.equal(resolveListOrder('name', false), 'name');
  assert.equal(resolveListOrder('name', true), 'name');

  writeStoredListOrder(fakeStorage, 'category');
  assert.equal(readStoredListOrder(fakeStorage), 'category');
  assert.equal(resolveListOrder('category', false), 'category');
  assert.equal(resolveListOrder('category', true), 'updated');

  mem.set('bragi.drafts.sort', 'invalid-value');
  assert.equal(readStoredListOrder(fakeStorage), null);

  assert.equal(readStoredListOrder(null), null);
  assert.equal(readStoredListOrder(undefined), null);
  assert.doesNotThrow(() => writeStoredListOrder(null, 'updated'));

  const throwingStorage = {
    getItem() { throw new Error('SecurityError'); },
    setItem() { throw new Error('QuotaExceededError'); },
  };
  assert.equal(readStoredListOrder(throwingStorage), null);
  assert.doesNotThrow(() => writeStoredListOrder(throwingStorage, 'category'));
});
