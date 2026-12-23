import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readableDiff, replaceReviewQuote } from '../src/review-diff.mjs';

const text = (segments, type) => segments.filter(segment => segment.type === type).map(segment => segment.text).join('|');

test('a touched-up sentence shows only the changed characters, struck and underlined', () => {
  const segments = readableDiff('夕方、買い物の帰りに川沿いの道へ回りました。', '夕方、買い物の帰りに川沿いを歩きました。');
  assert.equal(text(segments, 'del'), 'の道へ回り');
  assert.equal(text(segments, 'ins'), 'を歩き');
  assert.equal(segments.map(segment => segment.text).filter((_, index) => segments[index].type !== 'ins').join(''), '夕方、買い物の帰りに川沿いの道へ回りました。', 'old text = same + deleted');
  assert.equal(segments.filter(segment => segment.type !== 'del').map(segment => segment.text).join(''), '夕方、買い物の帰りに川沿いを歩きました。', 'new text = same + inserted');
});

test('a mostly rewritten sentence is shown whole instead of as interleaved fragments', () => {
  const segments = readableDiff('Second section remains untouched.', 'Second section stays as written.');
  assert.deepEqual(segments, [{ type: 'del', text: 'Second section remains untouched.' }, { type: 'ins', text: 'Second section stays as written.' }]);
});

test('no change gives one unchanged piece, and an empty side does not crash', () => {
  assert.deepEqual(readableDiff('同じ文です。', '同じ文です。'), [{ type: 'same', text: '同じ文です。' }]);
  assert.deepEqual(readableDiff('', '追加'), [{ type: 'ins', text: '追加' }]);
});

test('deleting a quote that leaves a marker-only Markdown line removes the whole line while preserving partial deletions', () => {
  for (const [source, expected] of [
    ['- Keep 1.\n- Cut.\n- Keep 2.\n', '- Keep 1.\n- Keep 2.\n'],
    ['- Cut.\n- Keep 2.\n', '- Keep 2.\n'],
    ['- Keep 1.\n- Cut.\n', '- Keep 1.\n'],
    ['- Cut.\n', ''],
    ['* Keep 1.\n* Cut.\n* Keep 2.\n', '* Keep 1.\n* Keep 2.\n'],
    ['+ Keep 1.\n+ Cut.\n+ Keep 2.\n', '+ Keep 1.\n+ Keep 2.\n'],
    ['  - Cut.\n  - Keep.\n', '  - Keep.\n'],
    ['1. Keep 1.\n2. Cut.\n3. Keep 3.\n', '1. Keep 1.\n3. Keep 3.\n'],
    ['12) Keep 1.\n13) Cut.\n', '12) Keep 1.\n'],
    ['- [ ] Keep 1.\n- [ ] Cut.\n- [x] Keep 2.\n', '- [ ] Keep 1.\n- [x] Keep 2.\n'],
    ['- [x] Cut.\n', ''],
    ['> Keep 1.\n> Cut.\n> Keep 2.\n', '> Keep 1.\n> Keep 2.\n'],
    ['Intro.\n\n> Cut.\n\nNext.\n', 'Intro.\n\nNext.\n'],
    ['>> Cut.\n\nNext.\n', 'Next.\n'],
    ['>Cut.\n', ''],
    ['> - Cut.\n> - Keep.\n', '> - Keep.\n'],
    ['- Keep. Cut.\n', '- Keep.\n'],
    ['- Cut. Keep.\n', '- Keep.\n'],
    ['> Keep. Cut.\n', '> Keep.\n'],
    ['1. Keep. Cut.\n', '1. Keep.\n'],
    ['-Cut.\n', '-\n'],
  ]) {
    const start = source.indexOf('Cut.');
    assert.notEqual(start, -1, source);
    assert.equal(replaceReviewQuote(source, start, 'Cut.'.length, ''), expected, JSON.stringify(source));
  }
});
