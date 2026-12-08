import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isImeComposing } from '../src/ime.mjs';

test('isImeComposing detects composition on both native and React keyboard events', () => {
  assert.equal(isImeComposing({ isComposing: true, keyCode: 13 }), true);
  assert.equal(isImeComposing({ isComposing: false, keyCode: 229 }), true);
  assert.equal(isImeComposing({ keyCode: 13, nativeEvent: { isComposing: true, keyCode: 13 } }), true);
  assert.equal(isImeComposing({ keyCode: 229, nativeEvent: { isComposing: false, keyCode: 13 } }), true);
  assert.equal(isImeComposing({ keyCode: 13, nativeEvent: { isComposing: false, keyCode: 229 } }), true);
});

test('isImeComposing returns false for normal non-composing keys and empty inputs', () => {
  assert.equal(isImeComposing({ isComposing: false, keyCode: 13 }), false);
  assert.equal(isImeComposing({ keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } }), false);
  assert.equal(isImeComposing({}), false);
  assert.equal(isImeComposing(null), false);
  assert.equal(isImeComposing(undefined), false);
});
