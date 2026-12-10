import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SourceError, assertInsideScope, assertNoSymlinkSegments, checkRelativePath, pathKeyFor, type SourceErrorCode } from '../src/index.ts';
import { tmpdir } from './helpers.ts';

const isCode = (code: SourceErrorCode) => (e: unknown) => e instanceof SourceError && e.code === code;

test('path-safety: checkRelativePath refuses every unsafe spelling', () => {
  const bad = ['', '/etc/passwd', '/', 'C:\\Windows\\x.md', 'c:/x.md', 'C:x.md', '\\\\server\\share\\x.md', '\\x.md', '..', '../x.md', 'a/../../x.md',
    'a/..', '.', './a.md', 'a/./b.md', 'a\0b.md', '.obsidian/app.json', 'notes/.git/config', '.bragi', 'a/.hidden.md', 'a//b.md', 'a/', 'a\\..\\..\\x.md'];
  for (const p of bad) assert.throws(() => checkRelativePath(p), isCode('PATH_TRAVERSAL'), JSON.stringify(p));
  for (const p of [null, undefined, 3, {}]) assert.throws(() => checkRelativePath(p as never), isCode('PATH_TRAVERSAL'));
});

test('path-safety: checkRelativePath returns NFC, POSIX-separated paths for safe input', () => {
  assert.equal(checkRelativePath('notes/原稿.md'), 'notes/原稿.md');
  assert.equal(checkRelativePath('notes/ガイド.md'.normalize('NFD')), 'notes/ガイド.md');
  assert.equal(checkRelativePath('notes\\sub\\a.md'), 'notes/sub/a.md');
  assert.equal(checkRelativePath('a..b/c.d.md'), 'a..b/c.d.md');
});

async function linkOrSkip(t: TestContext, target: string, at: string, type: 'dir' | 'file') {
  try { await symlink(target, at, type === 'dir' ? 'junction' : 'file'); return true; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'EPERM') { t.skip('symlinks need privileges on this machine'); return false; } throw e; }
}

async function workspace() {
  const base = await tmpdir();
  const root = path.join(base, 'root');
  const outside = path.join(base, 'outside');
  await mkdir(path.join(root, 'notes', 'sub'), { recursive: true });
  await mkdir(outside);
  await writeFile(path.join(root, 'notes', 'a.md'), 'a');
  await writeFile(path.join(outside, 'secret.md'), 'secret');
  return { root, outside };
}

test('path-safety: plain files and not-yet-existing paths inside the root pass and resolve under it', async () => {
  const { root } = await workspace();
  assert.equal(await assertNoSymlinkSegments(root, 'notes/a.md'), path.join(root, 'notes', 'a.md'));
  assert.equal(await assertNoSymlinkSegments(root, 'notes/sub/new/deeper.md'), path.join(root, 'notes', 'sub', 'new', 'deeper.md'));
  assert.equal(await assertNoSymlinkSegments(root, 'notes\\a.md'), path.join(root, 'notes', 'a.md'));
});

test('path-safety: a symlinked folder in the middle is refused, even below it where nothing exists yet', async (t) => {
  const { root, outside } = await workspace();
  if (!(await linkOrSkip(t, outside, path.join(root, 'notes', 'linked'), 'dir'))) return;
  for (const p of ['notes/linked/secret.md', 'notes/linked/missing/x.md', 'notes/linked']) {
    await assert.rejects(assertNoSymlinkSegments(root, p), isCode('SYMLINK_FORBIDDEN'), p);
  }
});

test('path-safety: a symlinked file at the end is refused, dangling or not', async (t) => {
  const { root, outside } = await workspace();
  if (!(await linkOrSkip(t, path.join(outside, 'secret.md'), path.join(root, 'notes', 'link.md'), 'file'))) return;
  await assert.rejects(assertNoSymlinkSegments(root, 'notes/link.md'), isCode('SYMLINK_FORBIDDEN'));
  if (!(await linkOrSkip(t, path.join(root, 'nowhere.md'), path.join(root, 'notes', 'dangling.md'), 'file'))) return;
  await assert.rejects(assertNoSymlinkSegments(root, 'notes/dangling.md'), isCode('SYMLINK_FORBIDDEN'));
});

test('path-safety: traversal out of the root is refused before the disk is consulted', async () => {
  const { root } = await workspace();
  for (const p of ['../outside/secret.md', 'notes/../../outside/secret.md', path.join(root, 'notes', 'a.md')]) {
    await assert.rejects(assertNoSymlinkSegments(root, p), isCode('PATH_TRAVERSAL'), p);
  }
});

test('path-safety: assertInsideScope keeps paths within the configured folders', () => {
  assertInsideScope('anything/at/all.md', null);
  assertInsideScope('anything.md', undefined);
  assertInsideScope('x/y.md', ['']);
  assertInsideScope('notes/a.md', ['notes']);
  assertInsideScope('notes/sub/a.md', ['other', 'notes']);
  assertInsideScope('ガイド/a.md'.normalize('NFD'), ['ガイド']);
  for (const [p, folders] of [['notesX/a.md', ['notes']], ['other/a.md', ['notes']], ['a.md', ['notes']], ['notes', ['notes']], ['notes/a.md', []]] as const) {
    assert.throws(() => assertInsideScope(p, folders), isCode('OUTSIDE_SCOPE'), `${p} in ${JSON.stringify(folders)}`);
  }
  assert.throws(() => assertInsideScope('../notes/a.md', ['notes']), isCode('PATH_TRAVERSAL'));
});

test('path-safety: assertInsideScope ignores trailing separators on folders and can compare without case', () => {
  assertInsideScope('notes/a.md', ['notes/']);
  assertInsideScope('notes/sub/a.md', ['notes\\sub\\']);
  assertInsideScope('Notes/a.md', ['notes'], { caseInsensitive: true });
  assert.throws(() => assertInsideScope('Notes/a.md', ['notes']), isCode('OUTSIDE_SCOPE'));
  assert.throws(() => assertInsideScope('notesX/a.md', ['notes/']), isCode('OUTSIDE_SCOPE'));
});

test('path-safety: a folder entry that is only a separator does not open the whole source', () => {
  for (const folders of [['/'], ['\\'], ['//']]) assert.throws(() => assertInsideScope('a.md', folders), isCode('OUTSIDE_SCOPE'), JSON.stringify(folders));
});

test('path-safety: caseInsensitive scope matching folds paths exactly as pathKeyFor does', () => {
  for (const [rel, folder] of [['ÅNGSTRÖM/a.md', 'ångström'], ['GUIDE/İ.md', 'guide'], ['ガイド/A.md'.normalize('NFD'), 'ガイド'], ['ǄEMAL/x.md', 'ǆemal']]) {
    assertInsideScope(rel, [folder], { caseInsensitive: true });
    assert.ok(pathKeyFor(rel).startsWith(`${pathKeyFor(folder)}/`), `${rel} vs ${folder}`);
  }
});
