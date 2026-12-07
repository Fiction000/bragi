import test from 'node:test';
import assert from 'node:assert/strict';
import { suggestionKey } from '../src/suggestions.mjs';
import { canMutateAt } from '../src/mutation-guard.mjs';

function editorWith(isEditable, suggestions = []) {
  return { isEditable, state: { doc: { content: { size: 20 } }, [suggestionKey.key]: { items: suggestions } } };
}

const pending = { id: 'one', from: 5, to: 15, status: 'pending' };

test('editor changes are allowed away from a pending suggestion and blocked across it', () => {
  const editor = editorWith(true, [pending]);
  assert.equal(canMutateAt(editor, 1, 5), true);
  assert.equal(canMutateAt(editor, 5, 15), false);
  assert.equal(canMutateAt(editor, 8, 8), false);
  assert.equal(canMutateAt(editor, 15, 15), true);
});

test('editor changes are blocked when the editor is not editable', () => {
  assert.equal(canMutateAt(editorWith(false), 1, 2), false);
});

test('only pending suggestions guard the target range', () => {
  assert.equal(canMutateAt(editorWith(true, [{ ...pending, status: 'invalid' }]), 5, 15), true);
});

test('an opened proposal is ordinary text: formatting and edits inside it are allowed', () => {
  const editor = editorWith(true, [{ ...pending, status: 'adopted', current: 'edited words', touched: true }]);
  assert.equal(canMutateAt(editor, 5, 15), true);
  assert.equal(canMutateAt(editor, 8, 8), true);
});
