import test from 'node:test';
import assert from 'node:assert/strict';
import { findPlaceholders } from '../src/placeholders.mjs';

test('finds 【…】 slots and 〔…〕 notes that still need writing, in order of kind', () => {
  assert.deepEqual(findPlaceholders('冒頭【ここに体験談】と【要確認：数字】。'), ['【ここに体験談】', '【要確認：数字】']);
  assert.deepEqual(findPlaceholders('〔要確認：出典〕と〔補足〕'), ['〔要確認：出典〕']);
});

test('ignores one-character brackets, line-spanning brackets and plain text', () => {
  assert.deepEqual(findPlaceholders('【注】は飾り。【\n改行】も違う。ふつうの文。'), []);
  assert.deepEqual(findPlaceholders(''), []);
});
