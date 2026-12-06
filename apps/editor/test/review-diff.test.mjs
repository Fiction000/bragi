import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readableDiff } from '../src/review-diff.mjs';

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
