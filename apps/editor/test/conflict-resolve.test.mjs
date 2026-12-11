import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeDraft, resolveConflictBody } from '../src/conflict-resolve.mjs';

const HASH = 'a'.repeat(64);
const conflict = { conflicted: true, externalDeleted: false, currentHash: HASH, originHash: 'b'.repeat(64), revision: 'r1' };

test('resolveConflictBody always names the outside version the writer saw', () => {
  assert.deepEqual(resolveConflictBody(conflict, 'keep_author', 'r1'), { resolution: 'keep_author', baseRevision: 'r1', expectedExternalHash: HASH });
  assert.deepEqual(resolveConflictBody(conflict, 'adopt_external', 'r1'), { resolution: 'adopt_external', baseRevision: 'r1', expectedExternalHash: HASH });
  assert.deepEqual(resolveConflictBody(conflict, 'manual', 'r2', '# Merged\n'), { resolution: 'manual', baseRevision: 'r2', expectedExternalHash: HASH, mergedMarkdown: '# Merged\n' });
  assert.equal(resolveConflictBody({ ...conflict, externalDeleted: true, currentHash: null }, 'keep_author', 'r1'), null, 'a deleted file has no version to name');
  assert.equal(resolveConflictBody(null, 'keep_author', 'r1'), null);
});

test('mergeDraft keeps each side\'s change and both sides of a real conflict', () => {
  const blocks = [
    { status: 'unchanged', base: '# Title', external: '# Title', author: '# Title' },
    { status: 'external_only', base: 'Old intro.', external: 'Outside intro.', author: 'Old intro.' },
    { status: 'author_only', base: 'Old middle.', external: 'Old middle.', author: 'My middle.' },
    { status: 'conflict', base: 'Old end.', external: 'Outside end.', author: 'My end.' },
  ];
  assert.equal(mergeDraft(blocks), '# Title\n\nOutside intro.\n\nMy middle.\n\nMy end.\n\nOutside end.\n');
  assert.equal(mergeDraft([]), '');
  assert.equal(mergeDraft([{ status: 'conflict', base: 'x', external: '', author: 'Mine.' }]), 'Mine.\n', 'a side that removed the block adds nothing');
});
