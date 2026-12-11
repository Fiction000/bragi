// The range of articles: which .md files of a folder the list shows. No scope at all keeps the old behaviour (every .md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { listScoped, obsidianFolders, folderTree, suggestedFolders, checkScope, MAX_FILES, TREE_CAP } from '../scope.mjs';
import * as scopeMod from '../scope.mjs';
import { listMarkdown, syncWorkspace, slugFor } from '../plain.mjs';
import { createEditorServer } from '../server.mjs';
import { makeVault, VAULT_FILES } from './fixtures/vault.mjs';

async function tmpdir() { return realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-scope-'))); }
const put = async (root, files) => { for (const [name, text] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, name)), { recursive: true }); await writeFile(path.join(root, name), text); } };

test('a scope lists the .md files directly inside each chosen folder and nothing else', async () => {
  const tmp = await tmpdir(), root = path.join(tmp, 'vault');
  try {
    await makeVault(root);
    const { files, limits } = await listScoped(root, { kind: 'obsidian', folders: ['Drafts', 'Notes/Books'] });
    assert.deepEqual(files, ['Drafts/時刻表を読む楽しみ.md', 'Drafts/終電の設計.md', 'Notes/Books/読書メモA.md', 'Notes/Books/読書メモB.md', 'Notes/Books/読書メモC.md']);
    assert.deepEqual(limits, { files: false, deeper: false });
    assert.deepEqual((await listScoped(root, { kind: 'folder', folders: [''] })).files, ['受信箱.md'], '"" is the folder itself, without its subfolders');
    assert.deepEqual((await listScoped(root, { kind: 'folder', folders: ['Notes'] })).files, [], 'a folder holding only a subfolder lists nothing itself');
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('a scope never reads dot files, dot folders, or a folder that is a link out of the folder', async () => {
  const tmp = await tmpdir(), root = path.join(tmp, 'vault');
  try {
    await makeVault(root);
    await put(root, { 'Drafts/.下書き.md': 'x', '.hidden/h.md': 'x' });
    await put(tmp, { 'outside/x.md': 'secret' });
    let linked = true;
    try { await symlink(path.join(tmp, 'outside'), path.join(root, 'linked')); } catch { linked = false; }
    assert.deepEqual((await listScoped(root, { kind: 'folder', folders: ['Drafts', '.hidden', '../outside', 'Notes/../Drafts'] })).files, ['Drafts/時刻表を読む楽しみ.md', 'Drafts/終電の設計.md']);
    if (linked) assert.deepEqual((await listScoped(root, { kind: 'folder', folders: ['linked'] })).files, []);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('without a scope every .md is listed, as before', async () => {
  const tmp = await tmpdir(), root = path.join(tmp, 'vault');
  try {
    await makeVault(root);
    const all = await listMarkdown(root);
    assert.equal(all.length, 13);
    assert.deepEqual((await listScoped(root, null)).files, all);
    assert.deepEqual((await listScoped(root, undefined)).files, all);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('a front matter condition keeps only the files that carry it (a scalar, a quoted scalar, or a list item)', async () => {
  const tmp = await tmpdir();
  try {
    await put(tmp, {
      'a.md': '---\nstatus: draft\n---\n# a\n',
      'b.md': '---\nstatus: published\n---\n# b\n',
      'c.md': '---\r\nstatus: "draft"\r\n---\r\n# c\r\n',
      'd.md': '---\ntags: [memo, draft]\n---\n# d\n',
      'e.md': '---\ntags:\n  - draft\n  - memo\n---\n# e\n',
      'f.md': '# f\n\nstatus: draft\n',
      'g.md': '---\nstatus: draftish\n---\n# g\n',
    });
    const only = fm => listScoped(tmp, { kind: 'folder', folders: [''], frontmatter: fm }).then(r => r.files);
    assert.deepEqual(await only({ key: 'status', value: 'draft' }), ['a.md', 'c.md']);
    assert.deepEqual(await only({ key: 'tags', value: 'draft' }), ['d.md', 'e.md']);
    assert.deepEqual(await only({ key: 'status', value: 'nope' }), []);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('Obsidian\'s template and daily-note folders are named by its own settings files', async () => {
  const tmp = await tmpdir(), root = path.join(tmp, 'vault');
  try {
    await makeVault(root);
    assert.deepEqual(await obsidianFolders(root), { template: 'Templates', daily: 'Daily' });
    const tree = await folderTree(root);
    assert.deepEqual(tree.folders.map(f => [f.path, f.count, f.tag ?? null]), [['', 1, null], ['Daily', 5, 'daily'], ['Drafts', 2, null], ['Notes', 0, null], ['Notes/Books', 3, null], ['Templates', 2, 'template']]);
    assert.equal(tree.total, 13);
    const suggested = suggestedFolders('obsidian', tree);
    assert.deepEqual(suggested, ['Drafts', 'Notes/Books'], 'the vault top, the daily notes and the templates start unchecked');
    assert.equal((await listScoped(root, { kind: 'obsidian', folders: suggested })).files.length, 5);
    const plain = await makeVault(path.join(tmp, 'plain'), { obsidian: false });
    assert.deepEqual(await obsidianFolders(plain), { template: null, daily: null });
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('suggested folders per kind: a plain folder takes everything, a repository starts on its biggest folder', async () => {
  const tmp = await tmpdir();
  try {
    await put(tmp, { 'content/posts/a.md': 'a', 'content/posts/b.md': 'b', 'content/posts/c.md': 'c', 'content/pages/p.md': 'p', 'README.md': 'r' });
    const tree = await folderTree(tmp);
    assert.deepEqual(suggestedFolders('folder', tree), ['', 'content/pages', 'content/posts']);
    assert.deepEqual(suggestedFolders('github', tree), ['content/posts']);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('hitting the file limit or the depth limit is reported, not silent; the default limit no longer cuts at 500', async () => {
  const tmp = await tmpdir();
  try {
    assert.equal(MAX_FILES, 100_000);
    const CAP = 500;
    const many = {};
    for (let i = 0; i < CAP + 20; i++) many[`posts/n${String(i).padStart(4, '0')}.md`] = 'x';
    await put(tmp, many);
    const scoped = await listScoped(tmp, { kind: 'folder', folders: ['posts'] }, { maxFiles: CAP });
    assert.equal(scoped.files.length, CAP);
    assert.equal(scoped.limits.files, true);
    const legacy = await listScoped(tmp, null, { maxFiles: CAP });
    assert.equal(legacy.files.length, CAP);
    assert.equal(legacy.limits.files, true);
    assert.equal((await listScoped(tmp, null)).limits.files, false);
    assert.equal((await listMarkdown(tmp)).length, CAP + 20, 'listMarkdown answers with the array alone, uncut');

    const deep = await tmpdir();
    await put(deep, { 'a.md': 'x', 'l1/l2/b.md': 'x', 'l1/l2/l3/hidden.md': 'x', 'l1/l2/assets/pics/none.txt': 'x' });
    const found = await listScoped(deep, null);
    assert.deepEqual(found.files, ['a.md', 'l1/l2/b.md']);
    assert.equal(found.limits.deeper, true);
    const calm = await tmpdir();
    await put(calm, { 'a.md': 'x', 'l1/l2/b.md': 'x', 'l1/l2/assets/pics/none.txt': 'x' });
    assert.equal((await listScoped(calm, null)).limits.deeper, false, 'a deeper folder without any .md is no loss');
    await rm(deep, { recursive: true, force: true }); await rm(calm, { recursive: true, force: true });
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('checkScope accepts a clean scope and refuses every way out of the folder', async () => {
  const tmp = await tmpdir(), root = path.join(tmp, 'vault');
  try {
    await makeVault(root, { files: { ...VAULT_FILES, 'Drafts/改札の前.md': '---\nstatus: draft\n---\n# 改札の前\n' } });
    await mkdir(path.join(tmp, 'outside'));
    await writeFile(path.join(tmp, 'outside', 'x.md'), 'secret');
    let linked = true;
    try { await symlink(path.join(tmp, 'outside'), path.join(root, 'linked')); } catch { linked = false; }
    assert.deepEqual(await checkScope(root, { kind: 'obsidian', folders: ['Drafts', 'Drafts', 'Notes/Books'], frontmatter: { key: 'status', value: 'draft' } }), { kind: 'obsidian', folders: ['Drafts', 'Notes/Books'], frontmatter: { key: 'status', value: 'draft' } });
    assert.deepEqual(await checkScope(root, { kind: 'folder', folders: [''], frontmatter: { key: '', value: '' } }), { kind: 'folder', folders: [''] }, 'an empty condition is dropped');
    const refuse = (raw, code) => assert.rejects(checkScope(root, raw), e => e.code === code, JSON.stringify(raw));
    await refuse({ kind: 'obsidian', folders: ['../outside'] }, 'scopeFolder');
    await refuse({ kind: 'obsidian', folders: ['/etc'] }, 'scopeFolder');
    await refuse({ kind: 'obsidian', folders: ['Drafts/../../outside'] }, 'scopeFolder');
    await refuse({ kind: 'obsidian', folders: ['.obsidian'] }, 'scopeFolder');
    await refuse({ kind: 'obsidian', folders: ['Notes/.hidden'] }, 'scopeFolder');
    await refuse({ kind: 'obsidian', folders: ['Nope'] }, 'scopeFolder');
    await refuse({ kind: 'obsidian', folders: ['a\0b'] }, 'scopeFolder');
    if (linked) await refuse({ kind: 'obsidian', folders: ['linked'] }, 'scopeFolder');
    await refuse({ kind: 'nonsense', folders: [''] }, 'scope');
    await refuse({ kind: 'folder', folders: 'Drafts' }, 'scope');
    await refuse({ kind: 'folder', folders: [''], frontmatter: { key: 'bad key', value: 'x' } }, 'scope');
    await refuse({ kind: 'github', folders: ['Drafts', 'Notes/Books'] }, 'scope');
    await refuse({ kind: 'folder', folders: [] }, 'emptyScope');
    await refuse({ kind: 'folder', folders: ['Templates'], frontmatter: { key: 'status', value: 'nothing-has-this' } }, 'emptyScope');
    await refuse(null, 'scope');
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('a range may name more folders than the file limit (one folder per article), up to the size the folder tree reads', async () => {
  const tmp = await tmpdir();
  try {
    const folders = [], files = {};
    const CAP = 500;
    for (let i = 0; i < CAP + 1; i++) { folders.push(`post-${i}`); files[`post-${i}/index.md`] = `# n${i}\n`; }
    await put(tmp, files);
    const checked = await checkScope(tmp, { kind: 'folder', folders });
    assert.equal(checked.folders.length, CAP + 1);
    assert.equal((await listScoped(tmp, checked, { maxFiles: CAP })).files.length, CAP, 'the list is still cut at the file limit');
    // The check on the count comes before any folder is read, so the over-limit case needs no folders on disk.
    await assert.rejects(checkScope(tmp, { kind: 'folder', folders: Array.from({ length: TREE_CAP + 1 }, (_, i) => `f${i}`) }), e => e.code === 'scope');
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('syncing with a scope snapshots only the files in it; syncing without one still snapshots all', async () => {
  const tmp = await tmpdir(), root = path.join(tmp, 'vault');
  try {
    await makeVault(root);
    const scope = { kind: 'obsidian', folders: ['Drafts', 'Notes/Books'] };
    const listed = await syncWorkspace(root, scope);
    assert.equal(listed.files.length, 5);
    const runs = (await readdir(path.join(root, '.bragi', 'runs'))).sort();
    assert.deepEqual(runs, listed.files.map(slugFor).sort(), 'nothing outside the scope was copied');
    assert.equal(await readFile(path.join(root, '.bragi', 'runs', slugFor('Drafts/終電の設計.md'), 'v1', 'source.md'), 'utf8'), '# 終電の設計\n\n本文です。\n');
    const wide = await tmpdir();
    await makeVault(wide);
    await syncWorkspace(wide);
    assert.equal((await readdir(path.join(wide, '.bragi', 'runs'))).length, 13);
    await rm(wide, { recursive: true, force: true });
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

async function serve(root, extra = {}) {
  const server = await createEditorServer({ draftsRoot: path.join(root, '.bragi', 'runs'), ledgerDir: path.join(root, '.bragi', 'ledger'), plainRoot: root, port: 0, github: null, taskNotesDir: null, distill: null, ...extra });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { server, origin, get: async url => (await fetch(origin + url)).json(), close: () => new Promise(resolve => server.close(resolve)) };
}

test('the list shows only the scope, hides runs left from an earlier scope, and says what it holds', async () => {
  const tmp = await tmpdir(), root = path.join(tmp, 'vault');
  try {
    await makeVault(root);
    await syncWorkspace(root);
    const s = await serve(root, { scope: { kind: 'obsidian', folders: ['Drafts', 'Notes/Books'] } });
    try {
      const body = await s.get('/api/dashboard');
      assert.deepEqual(body.drafts.map(d => d.title).sort(), ['終電の設計', '時刻表を読む楽しみ', '読書メモA', '読書メモB', '読書メモC'].sort());
      assert.deepEqual(body.scope, { kind: 'obsidian', folders: ['Drafts', 'Notes/Books'], root: 'vault', count: 5, limits: { files: false, deeper: false }, git: null });
    } finally { await s.close(); }
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('with no scope the list shows every file and carries no scope line of its own beyond the root', async () => {
  const tmp = await tmpdir(), root = path.join(tmp, 'vault');
  try {
    await makeVault(root);
    const s = await serve(root);
    try {
      const body = await s.get('/api/dashboard');
      assert.equal(body.drafts.length, 13);
      assert.deepEqual(body.scope, { kind: null, folders: null, root: 'vault', count: 13, limits: { files: false, deeper: false }, git: null });
    } finally { await s.close(); }
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('the list answer carries the limits; 503 files are all listed (no 500 cut)', async () => {
  const tmp = await tmpdir();
  try {
    const many = {};
    for (let i = 0; i < 503; i++) many[`posts/n${i}.md`] = `# n${i}\n`;
    await put(tmp, many);
    const s = await serve(tmp, { scope: { kind: 'folder', folders: ['posts'] } });
    try {
      const body = await s.get('/api/dashboard');
      assert.equal(body.scope.count, 503);
      assert.equal(body.drafts.length, 503);
      assert.equal(body.scope.limits.files, false);
    } finally { await s.close(); }
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('the list of a server without a plain folder (cms mode) has no scope field', async () => {
  const tmp = await tmpdir();
  try {
    const drafts = path.join(tmp, 'drafts');
    await mkdir(drafts);
    const server = await createEditorServer({ draftsRoot: drafts, ledgerDir: null, port: 0, github: null, taskNotesDir: null, distill: null });
    try {
      const body = await (await fetch(`http://127.0.0.1:${server.address().port}/api/dashboard`)).json();
      assert.equal('scope' in body, false);
    } finally { await new Promise(r => server.close(r)); }
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('inside handles filesystem roots, trailing separators, siblings, and Windows drive roots', () => {
  assert.equal(typeof scopeMod.inside, 'function', 'inside is exported from scope.mjs');
  const { inside } = scopeMod;
  assert.equal(inside('/', '/a/b', path.posix), true);
  assert.equal(inside('/', '/', path.posix), true);
  assert.equal(inside('/a/', '/a/b', path.posix), true);
  assert.equal(inside('/a', '/a/b', path.posix), true);
  assert.equal(inside('/a', '/a', path.posix), true);
  assert.equal(inside('/a', '/ab', path.posix), false);
  assert.equal(inside('/a/b', '/a', path.posix), false);
  assert.equal(inside('/a', '/a/..hidden', path.posix), true);

  assert.equal(inside('C:\\', 'C:\\a\\b', path.win32), true);
  assert.equal(inside('C:\\', 'C:\\', path.win32), true);
  assert.equal(inside('C:\\a\\', 'C:\\a\\b', path.win32), true);
  assert.equal(inside('C:\\a', 'C:\\ab', path.win32), false);
  assert.equal(inside('C:\\', 'D:\\a', path.win32), false);
  assert.equal(inside('C:\\a', 'C:\\a\\..hidden', path.win32), true);
});

test('a scoped listing reports when .md files exist deeper than three levels', async () => {
  const deep = await tmpdir();
  const deepOnly = await tmpdir();
  const calm = await tmpdir();
  try {
    await put(deep, { 'a.md': 'x', 'l1/l2/b.md': 'x', 'l1/l2/l3/hidden.md': 'x', 'other/c.md': 'x' });
    assert.equal((await listScoped(deep, { kind: 'folder', folders: ['', 'l1/l2', 'other'] })).limits.deeper, true);
    assert.equal((await listScoped(deep, { kind: 'folder', folders: ['l1/l2'] })).limits.deeper, true);
    assert.equal((await listScoped(deep, { kind: 'obsidian', folders: ['l1/l2'] })).limits.deeper, true);
    assert.equal((await listScoped(deep, { kind: 'folder', folders: ['other'] })).limits.deeper, false);

    await put(deepOnly, { 'a.md': 'x', 'l1/l2/l3/hidden.md': 'x' });
    assert.equal((await listScoped(deepOnly, { kind: 'folder', folders: [''] })).limits.deeper, true);

    await put(calm, { 'a.md': 'x', 'l1/l2/b.md': 'x', 'l1/l2/assets/pics/none.txt': 'x' });
    assert.equal((await listScoped(calm, { kind: 'folder', folders: ['', 'l1/l2'] })).limits.deeper, false);
  } finally {
    await rm(deep, { recursive: true, force: true });
    await rm(deepOnly, { recursive: true, force: true });
    await rm(calm, { recursive: true, force: true });
  }
});
