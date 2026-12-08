import test from 'node:test';
import assert from 'node:assert/strict';
import { isNumericUnitCell } from '../src/markdown-table.mjs';

test('recognizes numeric and quantity+unit cells across Japanese and ASCII formats', () => {
  const numeric = [
    '0:42',
    '18 分',
    '3 時間 10 分',
    '3時間10分',
    '12 時間 30 分',
    '1,200 円',
    '120円',
    '42%',
    '99.9%',
    '¥1,200',
    '$49.99',
    '-3.5 kg',
    '100 ms',
    '2026-12-08',
    '12 月 4 日',
    '約 3 時間 10 分',
    '10〜20 分',
    '1,200 円/月',
    '100 km/h',
  ];
  for (const sample of numeric) {
    assert.equal(isNumericUnitCell(sample), true, `expected "${sample}" to be numeric/unit`);
  }
});

test('rejects Japanese prose, URLs, identifiers, and multi-line text so they wrap normally', () => {
  const nonNumeric = [
    '',
    '   ',
    '山手線',
    '車両基地まで',
    '終電の時刻は始発から順に積み上げて決めるのではなく保守の作業時間を確保してから決まります。',
    '3 時間 10 分ほどかかる保守作業の内容です。',
    'https://example.com/articles/2026/12/very-long-slug-for-schedule-design',
    'http://127.0.0.1:47811/api/drafts',
    'issue-12345-very-long-identifier',
    'e2de56c7f9550ad14ea7b4a2be8299a7ed3bd190',
    '第 1 章の導入',
    '2026 年の計画',
    '3 時間\n10 分',
  ];
  for (const sample of nonNumeric) {
    assert.equal(isNumericUnitCell(sample), false, `expected "${sample}" to stay wrappable`);
  }
});
