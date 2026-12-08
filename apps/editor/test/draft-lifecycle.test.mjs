import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, readFile, readdir, writeFile, symlink, rm, realpath, chmod, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../server.mjs';
import { createDraft, duplicateDraft, renameDraft, slugFor, syncWorkspace } from '../plain.mjs';
import { reviewSections } from '../review.mjs';
import { filenameFromTitle, validateExplicitFilename } from '../src/draft-filename.mjs';

const FRONT = '---\ntags: [essay]\nsecret_note: DO_NOT_COPY\n---\n\n';

async function workspace(files = {}) {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-lifecycle-')));
  const root = path.join(tmp, 'notes');
  await mkdir(root, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    const full = path.join(root, name);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, text);
  }
  return { tmp, root };
}

async function servePlain(root, { scope = null, distill = null } = {}) {
  const server = await createEditorServer({
    draftsRoot: path.join(root, '.bragi', 'runs'),
    ledgerDir: path.join(root, '.bragi', 'ledger'),
    plainRoot: root,
    scope,
    port: 0,
    github: null,
    taskNotesDir: null,
    distill,
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, {
    ...init,
    headers: {
      ...(init.method && init.method !== 'GET' ? { 'content-type': 'application/json', origin } : {}),
      ...init.headers,
    },
  });
  return { server, origin, api, close: () => new Promise(resolve => server.close(resolve)) };
}

async function serveCms(root) {
  const server = await createEditorServer({
    draftsRoot: root,
    ledgerDir: path.join(root, '.ledger'),
    plainRoot: null,
    port: 0,
    github: null,
    taskNotesDir: null,
    distill: null,
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, {
    ...init,
    headers: {
      ...(init.method && init.method !== 'GET' ? { 'content-type': 'application/json', origin } : {}),
      ...init.headers,
    },
  });
  return { server, origin, api, close: () => new Promise(resolve => server.close(resolve)) };
}

async function trySymlink(target, link) {
  try { await symlink(target, link); return true; }
  catch (e) { if (process.platform === 'win32' && e.code === 'EPERM') return false; throw e; }
}

test('pure filename helpers sanitize Japanese titles, strip forbidden chars, and reject unsafe explicit names', () => {
  assert.equal(filenameFromTitle('朝のメモ'), '朝のメモ.md');
  assert.equal(filenameFromTitle('設計: 案/A?*"<>|'), '設計 案 A.md');
  assert.equal(filenameFromTitle('   :::   '), 'untitled.md');
  assert.equal(filenameFromTitle('...'), 'untitled.md');
  assert.equal(filenameFromTitle('CON'), 'CON-draft.md');
  assert.equal(filenameFromTitle('memo.md'), 'memo.md');

  assert.deepEqual(validateExplicitFilename('新しい名前'), { ok: true, stem: '新しい名前', filename: '新しい名前.md' });
  assert.deepEqual(validateExplicitFilename('renamed.md'), { ok: true, stem: 'renamed', filename: 'renamed.md' });
  for (const bad of ['', '   ', '../a', 'a/b', 'a\\b', '.hidden', '.md', 'a..b', 'a:b', 'a*b', 'a?b', 'a"b', 'a<b', 'a>b', 'a|b', 'a\0b', 'CON', 'nul.md', 'trailing.']) {
    assert.equal(validateExplicitFilename(bad).ok, false, `should reject ${JSON.stringify(bad)}`);
  }
});

test('create: Japanese title, multi-folder scope, collision numbering, explicit filename 409, and template frontmatter keys', async () => {
  const { tmp, root } = await workspace({
    'Blog/first.md': '---\ntags: [tech]\nstatus: published\nsecret: keep-out\n---\n\n# First\n\nSecret body.\n',
    'Blog/second.md': '---\ntags: [life]\nstatus: draft\nextra: only-second\n---\n\n# Second\n\nOther body.\n',
    'Inbox/note.md': '# Inbox Note\n',
    'Outside/hidden.md': '# Outside\n',
  });
  const scope = { kind: 'obsidian', folders: ['Blog', 'Inbox'] };
  const { api, close } = await servePlain(root, { scope });
  try {
    // 1. Japanese title in Blog with template frontmatter (only common keys with empty values, never secret values/body)
    const r1 = await api('/api/drafts/create', {
      method: 'POST',
      body: JSON.stringify({ title: '朝のメモ：初稿', folder: 'Blog', useTemplate: true }),
    });
    assert.equal(r1.status, 201);
    const d1 = await r1.json();
    assert.equal(d1.folder, 'Blog');
    assert.equal(d1.filename, '朝のメモ：初稿.md');
    assert.equal(d1.origin, 'Blog/朝のメモ：初稿.md');
    assert.equal(d1.slug, slugFor('Blog/朝のメモ：初稿.md'));
    assert.match(d1.url, /^\/r\/[A-Za-z0-9_-]+\/$/);
    const createdText = await readFile(path.join(root, 'Blog', '朝のメモ：初稿.md'), 'utf8');
    assert.equal(createdText, '---\ntags:\nstatus:\n---\n\n# 朝のメモ：初稿\n\n');
    assert.doesNotMatch(createdText, /keep-out|Secret body|extra/);

    // Immediately openable via returned URL with plainDraft metadata
    const opened = await api(`${d1.url.replace(/\/$/, '')}/api/drafts/text`);
    assert.equal(opened.status, 200);
    const openedJson = await opened.json();
    assert.equal(openedJson.plainDraft.slug, d1.slug);
    assert.equal(openedJson.plainDraft.origin, d1.origin);
    assert.equal(openedJson.state.markdown, '# 朝のメモ：初稿\n\n');

    // 2. Same title auto-numbers (-2, -3) without overwriting
    const r2 = await api('/api/drafts/create', {
      method: 'POST',
      body: JSON.stringify({ title: '朝のメモ：初稿', folder: 'Blog' }),
    });
    assert.equal(r2.status, 201);
    const d2 = await r2.json();
    assert.equal(d2.filename, '朝のメモ：初稿-2.md');
    assert.equal(await readFile(path.join(root, 'Blog', '朝のメモ：初稿-2.md'), 'utf8'), '# 朝のメモ：初稿\n\n');

    const r3 = await api('/api/drafts/create', {
      method: 'POST',
      body: JSON.stringify({ title: '朝のメモ：初稿', folder: 'Blog' }),
    });
    assert.equal(r3.status, 201);
    assert.equal((await r3.json()).filename, '朝のメモ：初稿-3.md');

    // 3. Omitting folder defaults to scope.folders[0] ('Blog'), explicit filename works, collision returns 409
    const r4 = await api('/api/drafts/create', {
      method: 'POST',
      body: JSON.stringify({ title: 'Explicit', filename: 'custom-slug' }),
    });
    assert.equal(r4.status, 201);
    const d4 = await r4.json();
    assert.equal(d4.origin, 'Blog/custom-slug.md');

    const r4Dup = await api('/api/drafts/create', {
      method: 'POST',
      body: JSON.stringify({ title: 'Overwrite attempt', folder: 'Blog', filename: 'CUSTOM-SLUG.md' }),
    });
    assert.equal(r4Dup.status, 409);
    assert.equal(await readFile(path.join(root, 'Blog', 'custom-slug.md'), 'utf8'), '# Explicit\n\n');

    // 4. Folder outside scope is rejected with 400
    const rOut = await api('/api/drafts/create', {
      method: 'POST',
      body: JSON.stringify({ title: 'Out of scope', folder: 'Outside' }),
    });
    assert.equal(rOut.status, 400);

    // 5. Fallback filename when title has only forbidden chars
    const rFallback = await api('/api/drafts/create', {
      method: 'POST',
      body: JSON.stringify({ title: ':::///***', folder: 'Inbox' }),
    });
    assert.equal(rFallback.status, 201);
    assert.equal((await rFallback.json()).origin, 'Inbox/untitled.md');
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('create: respects scope.frontmatter so the newly created draft appears in the scoped list', async () => {
  const { tmp, root } = await workspace({
    'Posts/existing.md': '---\nstatus: draft\n---\n\n# Existing\n',
  });
  const scope = { kind: 'obsidian', folders: ['Posts'], frontmatter: { key: 'status', value: 'draft' } };
  const { api, close } = await servePlain(root, { scope });
  try {
    const res = await api('/api/drafts/create', {
      method: 'POST',
      body: JSON.stringify({ title: 'New Scoped', folder: 'Posts' }),
    });
    assert.equal(res.status, 201);
    const created = await res.json();
    const raw = await readFile(path.join(root, created.origin), 'utf8');
    assert.match(raw, /^---\nstatus: draft\n---\n\n# New Scoped\n\n$/);
    const dash = await (await api('/api/dashboard')).json();
    assert.ok(dash.drafts.some(d => d.slug === created.slug));
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('duplicate: copies content into <stem>-copy.md sequence without modifying original file, run, or ledger', async () => {
  const originalContent = `${FRONT}# Original\n\nOriginal paragraph.\n`;
  const { tmp, root } = await workspace({ 'Blog/post.md': originalContent });
  await mkdir(path.join(root, '.bragi', 'ledger'), { recursive: true });
  await writeFile(path.join(root, '.bragi', 'ledger', 'D-2026-12-08-rule.md'), '---\nid: D-2026-12-08-rule\n---\nRule\n');
  const { api, close } = await servePlain(root);
  try {
    const dash1 = await (await api('/api/dashboard')).json();
    const orig = dash1.drafts.find(d => d.slug === slugFor('Blog/post.md'));
    assert.ok(orig);
    const origRunBase = `/r/${orig.editorRuns[0].key}`;
    const origDraft = await (await api(`${origRunBase}/api/drafts/text`)).json();

    // Save an unfinished edit in Bragi (original .md stays untouched)
    const put = await api(`${origRunBase}/api/drafts/text`, {
      method: 'PUT',
      body: JSON.stringify({
        state: { markdown: '# Original\n\nSaved draft edit.\n', notes: [] },
        baseRevision: origDraft.revision,
      }),
    });
    assert.equal(put.status, 200);

    const origTargetsBefore = await readFile(path.join(root, '.bragi', 'runs', orig.slug, 'v1', 'editor-targets.json'), 'utf8');
    const origLedgerBefore = await readFile(path.join(root, '.bragi', 'ledger', 'D-2026-12-08-rule.md'), 'utf8');

    // First duplicate
    const dup1Res = await api('/api/drafts/duplicate', {
      method: 'POST',
      body: JSON.stringify({ slug: orig.slug }),
    });
    assert.equal(dup1Res.status, 200);
    const dup1 = await dup1Res.json();
    assert.equal(dup1.origin, 'Blog/post-copy.md');
    assert.equal(dup1.slug, slugFor('Blog/post-copy.md'));
    assert.notEqual(dup1.slug, orig.slug);

    // Copy carries frontmatter + latest saved body; original disk file, run, and ledger are untouched
    assert.equal(await readFile(path.join(root, 'Blog', 'post-copy.md'), 'utf8'), `${FRONT}# Original\n\nSaved draft edit.\n`);
    assert.equal(await readFile(path.join(root, 'Blog', 'post.md'), 'utf8'), originalContent);
    assert.equal(await readFile(path.join(root, '.bragi', 'runs', orig.slug, 'v1', 'editor-targets.json'), 'utf8'), origTargetsBefore);
    assert.equal(await readFile(path.join(root, '.bragi', 'ledger', 'D-2026-12-08-rule.md'), 'utf8'), origLedgerBefore);

    // Second duplicate gets -copy-2.md
    const dup2Res = await api('/api/drafts/duplicate', {
      method: 'POST',
      body: JSON.stringify({ slug: orig.slug }),
    });
    assert.equal(dup2Res.status, 200);
    assert.equal((await dup2Res.json()).origin, 'Blog/post-copy-2.md');

    // Editing and finishing the copy never affects the original
    const copyBase = dup1.url.replace(/\/$/, '');
    const copyDraft = await (await api(`${copyBase}/api/drafts/text`)).json();
    const copyPut = await api(`${copyBase}/api/drafts/text`, {
      method: 'PUT',
      body: JSON.stringify({ state: { markdown: '# Copy Edited\n\nIndependent.\n', notes: [] }, baseRevision: copyDraft.revision }),
    });
    assert.equal(copyPut.status, 200);
    const copyFinish = await api(`${copyBase}/api/drafts/text/finish`, {
      method: 'POST',
      body: JSON.stringify({ baseRevision: (await copyPut.json()).revision }),
    });
    assert.equal(copyFinish.status, 200);
    assert.equal(await readFile(path.join(root, 'Blog', 'post.md'), 'utf8'), originalContent);
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('rename: migrates file, .bragi/runs/<slug>, nat-final.md, status.override.json, and editor-targets.json origins cleanly', async () => {
  const { tmp, root } = await workspace({
    'Blog/old-name.md': `${FRONT}# Keep Heading\n\nFirst text.\n`,
  });
  const { api, close } = await servePlain(root);
  try {
    const dash1 = await (await api('/api/dashboard')).json();
    const oldSlug = slugFor('Blog/old-name.md');
    const oldRun = dash1.drafts.find(d => d.slug === oldSlug).editorRuns[0];
    const oldBase = `/r/${oldRun.key}`;

    // Save an unfinished edit + archive override to verify both migrate intact
    const loaded = await (await api(`${oldBase}/api/drafts/text`)).json();
    const put = await api(`${oldBase}/api/drafts/text`, {
      method: 'PUT',
      body: JSON.stringify({
        state: {
          markdown: '# Keep Heading\n\nUnfinished valuable edit.\n',
          notes: [{ id: 'n1', anchor: { blockIndex: 1, text: 'Unfinished valuable edit.' }, body: 'remember this' }],
        },
        baseRevision: loaded.revision,
      }),
    });
    assert.equal(put.status, 200);
    const arch = await api('/api/drafts/archive', { method: 'POST', body: JSON.stringify({ slug: oldSlug, archived: true }) });
    assert.equal(arch.status, 200);

    // Rename without .md extension (auto-appended) to Japanese filename
    const ren = await api('/api/drafts/rename', {
      method: 'POST',
      body: JSON.stringify({ slug: oldSlug, newName: '改名後の記事' }),
    });
    assert.equal(ren.status, 200);
    const renamed = await ren.json();
    const newSlug = slugFor('Blog/改名後の記事.md');
    assert.equal(renamed.slug, newSlug);
    assert.equal(renamed.oldSlug, oldSlug);
    assert.equal(renamed.origin, 'Blog/改名後の記事.md');
    assert.equal(renamed.filename, '改名後の記事.md');

    // Old file and old run folder are gone; new file and migrated run exist
    const blogFiles = await readdir(path.join(root, 'Blog'));
    assert.deepEqual(blogFiles, ['改名後の記事.md']);
    const runDirs = await readdir(path.join(root, '.bragi', 'runs'));
    assert.deepEqual(runDirs, [newSlug]);

    // editor-targets.json origin updated & status.override.json preserved
    const targetsJson = JSON.parse(await readFile(path.join(root, '.bragi', 'runs', newSlug, 'v1', 'editor-targets.json'), 'utf8'));
    assert.equal(targetsJson.targets[0].origin, 'Blog/改名後の記事.md');
    const overrideJson = JSON.parse(await readFile(path.join(root, '.bragi', 'runs', newSlug, 'status.override.json'), 'utf8'));
    assert.equal(overrideJson.archived, true);

    // Old run URL is now 404; new run URL preserves nat-final.md and notes
    assert.equal((await api(`${oldBase}/api/drafts/text`)).status, 404);
    const newBase = renamed.url.replace(/\/$/, '');
    const afterRename = await (await api(`${newBase}/api/drafts/text`)).json();
    assert.equal(afterRename.state.markdown, '# Keep Heading\n\nUnfinished valuable edit.\n');
    assert.equal(afterRename.state.notes.length, 1);
    assert.equal(afterRename.plainDraft.slug, newSlug);
    assert.equal(afterRename.plainDraft.filename, '改名後の記事.md');

    // Finish after rename writes back cleanly to the renamed file with original frontmatter
    const finish = await api(`${newBase}/api/drafts/text/finish`, {
      method: 'POST',
      body: JSON.stringify({ baseRevision: afterRename.revision }),
    });
    assert.equal(finish.status, 200);
    assert.deepEqual((await finish.json()).writeBack, { written: true, path: 'Blog/改名後の記事.md' });
    assert.equal(await readFile(path.join(root, 'Blog', '改名後の記事.md'), 'utf8'), `${FRONT}# Keep Heading\n\nUnfinished valuable edit.\n`);

    // Subsequent sync keeps v1 without creating duplicate versions
    await syncWorkspace(root);
    assert.deepEqual(await readdir(path.join(root, '.bragi', 'runs', newSlug)), ['status.override.json', 'v1']);
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('security: rejects traversal, absolute paths, dot folders, symlink escapes, case collisions, and overwrites', async () => {
  const { tmp, root } = await workspace({
    'Blog/Alpha.md': '# Alpha\n\nkeep alpha\n',
    'Blog/Beta.md': '# Beta\n\nkeep beta\n',
    '.git/HEAD': 'ref: refs/heads/main\n',
    '.obsidian/app.json': '{}\n',
  });
  const outside = path.join(tmp, 'outside');
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, 'secret.md'), '# Secret\n');
  const linkedDir = await trySymlink(outside, path.join(root, 'escape-dir'));
  const linkedNested = await trySymlink(outside, path.join(root, 'Blog', 'escape-sub'));
  const linkedInternal = await trySymlink(path.join(root, 'Blog'), path.join(root, 'blog-alias'));

  const { api, close } = await servePlain(root);
  try {
    // 1. Unsafe folders on create -> 400
    for (const folder of ['..', '../outside', 'Blog/..', '/tmp', 'C:\\evil', 'Blog\\sub', '.git', '.bragi', '.obsidian', 'Blog/.hidden', 'Blog\0x', 'nonexistent']) {
      const res = await api('/api/drafts/create', { method: 'POST', body: JSON.stringify({ title: 'Bad', folder }) });
      assert.equal(res.status, 400, `folder ${JSON.stringify(folder)} must be rejected with 400`);
    }
    if (linkedDir) {
      const res = await api('/api/drafts/create', { method: 'POST', body: JSON.stringify({ title: 'Escape', folder: 'escape-dir' }) });
      assert.equal(res.status, 400, 'symlink folder must be rejected with 400');
      assert.deepEqual(await readdir(outside), ['secret.md'], 'nothing written outside workspace');
    }
    if (linkedNested) {
      const res = await api('/api/drafts/create', { method: 'POST', body: JSON.stringify({ title: 'Escape2', folder: 'Blog/escape-sub' }) });
      assert.equal(res.status, 400, 'nested symlink folder must be rejected with 400');
      assert.deepEqual(await readdir(outside), ['secret.md'], 'nothing written outside workspace');
    }
    if (linkedInternal) {
      const res = await api('/api/drafts/create', { method: 'POST', body: JSON.stringify({ title: 'InternalLink', folder: 'blog-alias' }) });
      assert.equal(res.status, 400, 'in-workspace symlink folder must also be rejected with 400');
    }

    // 2. Unsafe explicit filenames on create -> 400
    for (const filename of ['../evil.md', 'sub/evil.md', 'sub\\evil.md', '.secret.md', 'a..b.md', 'bad:name.md', 'CON.md', 'a\0b.md']) {
      const res = await api('/api/drafts/create', { method: 'POST', body: JSON.stringify({ title: 'BadFile', folder: 'Blog', filename }) });
      assert.equal(res.status, 400, `filename ${JSON.stringify(filename)} must be rejected with 400`);
    }

    // 3. Unsafe newName & collision on rename -> 400 / 409
    const alphaSlug = slugFor('Blog/Alpha.md');
    for (const newName of ['', '../x', 'a/b', 'a\\b', '.dot', 'x..y', 'bad:name', 'a*b', 'a?b', 'a|b', 'CON', 'a\0b']) {
      const res = await api('/api/drafts/rename', { method: 'POST', body: JSON.stringify({ slug: alphaSlug, newName }) });
      assert.equal(res.status, 400, `rename newName ${JSON.stringify(newName)} must be 400`);
    }

    // Exact collision and cross-file case-insensitive collision -> 409 (files intact)
    const exactCol = await api('/api/drafts/rename', { method: 'POST', body: JSON.stringify({ slug: alphaSlug, newName: 'Beta.md' }) });
    assert.equal(exactCol.status, 409);
    const caseCol = await api('/api/drafts/rename', { method: 'POST', body: JSON.stringify({ slug: alphaSlug, newName: 'beta' }) });
    assert.equal(caseCol.status, 409);
    const selfExactCol = await api('/api/drafts/rename', { method: 'POST', body: JSON.stringify({ slug: alphaSlug, newName: 'Alpha' }) });
    assert.equal(selfExactCol.status, 409);
    assert.equal(await readFile(path.join(root, 'Blog', 'Alpha.md'), 'utf8'), '# Alpha\n\nkeep alpha\n');
    assert.equal(await readFile(path.join(root, 'Blog', 'Beta.md'), 'utf8'), '# Beta\n\nkeep beta\n');

    // Invalid slugs -> 400, missing slugs -> 404
    for (const badSlug of ['../other', '.bragi', 'a/b', '']) {
      assert.equal((await api('/api/drafts/rename', { method: 'POST', body: JSON.stringify({ slug: badSlug, newName: 'ok' }) })).status, 400);
      assert.equal((await api('/api/drafts/duplicate', { method: 'POST', body: JSON.stringify({ slug: badSlug }) })).status, 400);
    }
    assert.equal((await api('/api/drafts/rename', { method: 'POST', body: JSON.stringify({ slug: 'missing-00000000', newName: 'ok' }) })).status, 404);
    assert.equal((await api('/api/drafts/duplicate', { method: 'POST', body: JSON.stringify({ slug: 'missing-00000000' }) })).status, 404);

    // Wrong HTTP methods -> 405, and no delete endpoint -> 404
    assert.equal((await api('/api/drafts/create')).status, 405);
    assert.equal((await api('/api/drafts/duplicate')).status, 405);
    assert.equal((await api('/api/drafts/rename')).status, 405);
    assert.equal((await api('/api/drafts/delete', { method: 'POST', body: JSON.stringify({ slug: alphaSlug }) })).status, 404);
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('security: CMS pipeline mode (plainRoot == null) rejects create, duplicate, and rename with 404', async () => {
  const { tmp, root } = await workspace({
    'sample-article/editor-run-v1/source.md': '# CMS Article\n',
    'sample-article/editor-run-v1/editor-targets.json': JSON.stringify({
      targets: [{ id: 'text', title: 'CMS Article', medium: 'article', version: 'v1', source: 'source.md' }],
    }),
  });
  const { api, close } = await serveCms(root);
  try {
    assert.equal((await api('/api/drafts/create', { method: 'POST', body: JSON.stringify({ title: 'Blocked' }) })).status, 404);
    assert.equal((await api('/api/drafts/duplicate', { method: 'POST', body: JSON.stringify({ slug: 'sample-article' }) })).status, 404);
    assert.equal((await api('/api/drafts/rename', { method: 'POST', body: JSON.stringify({ slug: 'sample-article', newName: 'x' }) })).status, 404);
    assert.deepEqual(await readdir(root), ['sample-article']);
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('concurrency: parallel creates with the same title serialize cleanly into unique files', async () => {
  const { tmp, root } = await workspace({ 'init.md': '# Init\n' });
  const { api, close } = await servePlain(root);
  try {
    const responses = await Promise.all([1, 2, 3, 4].map(() => api('/api/drafts/create', {
      method: 'POST',
      body: JSON.stringify({ title: '同時作成テスト', folder: '' }),
    })));
    for (const r of responses) assert.equal(r.status, 201);
    const items = await Promise.all(responses.map(r => r.json()));
    const names = items.map(i => i.filename).sort();
    assert.deepEqual(names, ['同時作成テスト-2.md', '同時作成テスト-3.md', '同時作成テスト-4.md', '同時作成テスト.md']);
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('regression(blocker-1): scope undefined and whole-root scope { kind: "folder", folders: null } allow create, duplicate, and rename', async () => {
  // 1. Direct plain.mjs calls with scope === undefined (must not throw TypeError)
  const w1 = await workspace({ 'Blog/seed.md': '# Seed\n\nBody.\n' });
  try {
    await syncWorkspace(w1.root, undefined);
    const created = await createDraft(w1.root, { title: 'Unscoped Create', folder: 'Blog' }, undefined);
    assert.equal(created.origin, 'Blog/Unscoped Create.md');

    const dup = await duplicateDraft(w1.root, created.slug, undefined);
    assert.equal(dup.origin, 'Blog/Unscoped Create-copy.md');

    const ren = await renameDraft(w1.root, dup.slug, 'unscoped-renamed', undefined);
    assert.equal(ren.origin, 'Blog/unscoped-renamed.md');
    assert.equal(await readFile(path.join(w1.root, 'Blog', 'unscoped-renamed.md'), 'utf8'), '# Unscoped Create\n\n');
  } finally { await rm(w1.tmp, { recursive: true, force: true }); }

  // 2. HTTP API with whole-root scope { kind: 'folder', folders: null }
  const w2 = await workspace({ 'Blog/init.md': '# Init\n\nText.\n' });
  const { api, close } = await servePlain(w2.root, { scope: { kind: 'folder', folders: null } });
  try {
    const rCreate = await api('/api/drafts/create', {
      method: 'POST',
      body: JSON.stringify({ title: 'Whole Root New', folder: 'Blog' }),
    });
    assert.equal(rCreate.status, 201);
    const created = await rCreate.json();
    assert.equal(created.origin, 'Blog/Whole Root New.md');
    assert.equal((await api(`${created.url.replace(/\/$/, '')}/api/drafts/text`)).status, 200);

    const rDup = await api('/api/drafts/duplicate', {
      method: 'POST',
      body: JSON.stringify({ slug: created.slug }),
    });
    assert.equal(rDup.status, 200);
    const dup = await rDup.json();
    assert.equal(dup.origin, 'Blog/Whole Root New-copy.md');
    assert.equal((await api(`${dup.url.replace(/\/$/, '')}/api/drafts/text`)).status, 200);

    const rRen = await api('/api/drafts/rename', {
      method: 'POST',
      body: JSON.stringify({ slug: dup.slug, newName: 'whole-root-renamed' }),
    });
    assert.equal(rRen.status, 200);
    const ren = await rRen.json();
    assert.equal(ren.origin, 'Blog/whole-root-renamed.md');
    assert.equal((await api(`${ren.url.replace(/\/$/, '')}/api/drafts/text`)).status, 200);
  } finally { await close(); await rm(w2.tmp, { recursive: true, force: true }); }

  // 3. Scope object with folders: undefined also behaves as unscoped
  const w3 = await workspace({ 'Blog/init.md': '# Init\n' });
  try {
    await syncWorkspace(w3.root, { kind: 'folder', folders: undefined });
    const created = await createDraft(w3.root, { title: 'Undefined Folders', folder: 'Blog' }, { kind: 'folder', folders: undefined });
    assert.equal(created.origin, 'Blog/Undefined Folders.md');
  } finally { await rm(w3.tmp, { recursive: true, force: true }); }
});

test('regression(blocker-2): duplicate and rename succeed for existing drafts inside subfolders of scope.folders', async () => {
  const { tmp, root } = await workspace({
    'Blog/top.md': '# Top\n',
    'Blog/2026/post.md': '# Subfolder Post\n\nNested content.\n',
    'Outside/other.md': '# Outside\n',
  });
  // Sync all existing runs before applying scoped view (e.g., after rescoping or pre-existing nested runs)
  await syncWorkspace(root, null);
  const scope = { kind: 'obsidian', folders: ['Blog'] };
  const { api, close } = await servePlain(root, { scope });
  try {
    const nestedSlug = slugFor('Blog/2026/post.md');

    // Duplicate of nested draft inside Blog/2026 must succeed and be openable
    const rDup = await api('/api/drafts/duplicate', {
      method: 'POST',
      body: JSON.stringify({ slug: nestedSlug }),
    });
    assert.equal(rDup.status, 200);
    const dup = await rDup.json();
    assert.equal(dup.origin, 'Blog/2026/post-copy.md');
    assert.equal(await readFile(path.join(root, 'Blog', '2026', 'post-copy.md'), 'utf8'), '# Subfolder Post\n\nNested content.\n');
    assert.equal((await api(`${dup.url.replace(/\/$/, '')}/api/drafts/text`)).status, 200);

    // Rename of nested draft inside Blog/2026 must succeed and migrate its run cleanly
    const rRen = await api('/api/drafts/rename', {
      method: 'POST',
      body: JSON.stringify({ slug: nestedSlug, newName: 'post-renamed' }),
    });
    assert.equal(rRen.status, 200);
    const ren = await rRen.json();
    assert.equal(ren.origin, 'Blog/2026/post-renamed.md');
    assert.equal(await readFile(path.join(root, 'Blog', '2026', 'post-renamed.md'), 'utf8'), '# Subfolder Post\n\nNested content.\n');
    assert.equal((await api(`${ren.url.replace(/\/$/, '')}/api/drafts/text`)).status, 200);

    // Create remains aligned with UI createFolders (exact scope.folders membership, not nested subfolders)
    assert.equal((await api('/api/drafts/create', { method: 'POST', body: JSON.stringify({ title: 'Nested Create', folder: 'Blog/2026' }) })).status, 400);

    // Draft completely outside scope.folders must still be rejected
    const outsideSlug = slugFor('Outside/other.md');
    assert.equal((await api('/api/drafts/duplicate', { method: 'POST', body: JSON.stringify({ slug: outsideSlug }) })).status, 400);
    assert.equal((await api('/api/drafts/rename', { method: 'POST', body: JSON.stringify({ slug: outsideSlug, newName: 'nope' }) })).status, 400);
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('regression(blocker-3a): rename rolls back real file, run dir, editor-targets.json, and orphaned run on readFile failure (cross-OS)', async () => {
  const existsPath = p => access(p).then(() => true, () => false);
  const w1 = await workspace({ 'Blog/alpha.md': '# Alpha\n\nBody.\n' });
  try {
    await syncWorkspace(w1.root, null);
    const oldSlug = slugFor('Blog/alpha.md');
    const newSlug = slugFor('Blog/beta.md');
    const runsRoot = path.join(w1.root, '.bragi', 'runs');
    const oldArticleDir = path.join(runsRoot, oldSlug);
    const v1TargetsPath = path.join(oldArticleDir, 'v1', 'editor-targets.json');
    const v1OrigBytes = await readFile(v1TargetsPath);

    // Create v2 with editor-targets.json as a directory (triggers EISDIR across macOS/Linux/Windows)
    await mkdir(path.join(oldArticleDir, 'v2', 'editor-targets.json'), { recursive: true });
    // Create valid v3 as latest so resolveArticleBySlug succeeds
    await mkdir(path.join(oldArticleDir, 'v3'), { recursive: true });
    await writeFile(path.join(oldArticleDir, 'v3', 'source.md'), '# Alpha\n\nBody.\n');
    const v3TargetsOrig = JSON.stringify({
      targets: [{ id: 'text', title: 'Alpha', medium: 'article', version: 'v3', source: 'source.md', origin: 'Blog/alpha.md', originSha256: 'abc' }],
    }, null, 2) + '\n';
    await writeFile(path.join(oldArticleDir, 'v3', 'editor-targets.json'), v3TargetsOrig);

    // Seed an orphaned run at newSlug that would be backed up before moving
    const orphanDir = path.join(runsRoot, newSlug);
    await mkdir(path.join(orphanDir, 'v1'), { recursive: true });
    await writeFile(path.join(orphanDir, 'v1', 'marker.txt'), 'orphan-keep');

    await assert.rejects(() => renameDraft(w1.root, oldSlug, 'beta.md', null));

    // Everything must be fully rolled back
    assert.equal(await existsPath(path.join(w1.root, 'Blog', 'alpha.md')), true, 'original file restored');
    assert.equal(await existsPath(path.join(w1.root, 'Blog', 'beta.md')), false, 'new file not left behind');
    assert.equal(await existsPath(oldArticleDir), true, 'old run dir restored');
    assert.deepEqual(await readFile(v1TargetsPath), v1OrigBytes, 'v1 editor-targets.json restored byte-for-byte');
    assert.equal(await readFile(path.join(oldArticleDir, 'v3', 'editor-targets.json'), 'utf8'), v3TargetsOrig, 'v3 editor-targets.json intact');
    assert.equal(await readFile(path.join(orphanDir, 'v1', 'marker.txt'), 'utf8'), 'orphan-keep', 'orphaned run restored to original location');
  } finally { await rm(w1.tmp, { recursive: true, force: true }); }
});

test('regression(blocker-3b): rename rolls back real file, run dir, editor-targets.json, and orphaned run on atomicWrite failure (POSIX)', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const existsPath = p => access(p).then(() => true, () => false);
  const w2 = await workspace({ 'Blog/alpha.md': '# Alpha\n\nBody.\n' });
  const oldSlug = slugFor('Blog/alpha.md');
  const newSlug = slugFor('Blog/beta.md');
  const runsRoot = path.join(w2.root, '.bragi', 'runs');
  const oldArticleDir = path.join(runsRoot, oldSlug);
  const v2Dir = path.join(oldArticleDir, 'v2');
  try {
    await syncWorkspace(w2.root, null);
    const v1TargetsPath = path.join(oldArticleDir, 'v1', 'editor-targets.json');
    const v1OrigBytes = await readFile(v1TargetsPath);

    await mkdir(v2Dir, { recursive: true });
    await writeFile(path.join(v2Dir, 'source.md'), '# Alpha\n\nBody.\n');
    const v2TargetsOrig = JSON.stringify({
      targets: [{ id: 'text', title: 'Alpha', medium: 'article', version: 'v2', source: 'source.md', origin: 'Blog/alpha.md', originSha256: 'abc' }],
    }, null, 2) + '\n';
    await writeFile(path.join(v2Dir, 'editor-targets.json'), v2TargetsOrig);

    const orphanDir = path.join(runsRoot, newSlug);
    await mkdir(path.join(orphanDir, 'v1'), { recursive: true });
    await writeFile(path.join(orphanDir, 'v1', 'marker.txt'), 'orphan-keep-2');

    // Make v2 read-only so reading succeeds (resolveArticleBySlug passes), v1 writes, then v2 atomicWrite fails!
    await chmod(v2Dir, 0o555);
    await assert.rejects(() => renameDraft(w2.root, oldSlug, 'beta.md', null));
    await chmod(v2Dir, 0o755).catch(() => {});

    assert.equal(await existsPath(path.join(w2.root, 'Blog', 'alpha.md')), true, 'original file restored after atomicWrite failure');
    assert.equal(await existsPath(path.join(w2.root, 'Blog', 'beta.md')), false, 'new file not left behind after atomicWrite failure');
    assert.equal(await existsPath(oldArticleDir), true, 'old run dir restored after atomicWrite failure');
    assert.deepEqual(await readFile(v1TargetsPath), v1OrigBytes, 'v1 editor-targets.json rolled back byte-for-byte');
    assert.equal(await readFile(path.join(v2Dir, 'editor-targets.json'), 'utf8'), v2TargetsOrig, 'v2 editor-targets.json unchanged');
    assert.equal(await readFile(path.join(orphanDir, 'v1', 'marker.txt'), 'utf8'), 'orphan-keep-2', 'orphaned run restored');
  } finally {
    await chmod(v2Dir, 0o755).catch(() => {});
    await chmod(path.join(runsRoot, newSlug, 'v2'), 0o755).catch(() => {});
    await rm(w2.tmp, { recursive: true, force: true });
  }
});

test('create and duplicate return an explicit error instead of a 404 URL when syncNow cannot index the new file', async () => {
  // 1. Create: unscoped walkAll stops at MAX_DEPTH (3), so a/b/c/d is written outside indexed depth
  const w1 = await workspace({ 'a/b/c/d/seed.md': '# Deep Seed\n' });
  const s1 = await servePlain(w1.root, { scope: null });
  try {
    const res = await s1.api('/api/drafts/create', {
      method: 'POST',
      body: JSON.stringify({ title: 'Too Deep', folder: 'a/b/c/d' }),
    });
    assert.equal(res.status, 422);
    const body = await res.json();
    assert.equal(body.code, 'notIndexed');
  } finally { await s1.close(); await rm(w1.tmp, { recursive: true, force: true }); }

  // 2. Duplicate: pre-existing run whose file does not match scope.frontmatter cannot be indexed by syncNow
  const w2 = await workspace({ 'Blog/unmatched.md': '---\nstatus: published\n---\n\n# Unmatched\n' });
  await syncWorkspace(w2.root, null);
  const s2 = await servePlain(w2.root, { scope: { kind: 'obsidian', folders: ['Blog'], frontmatter: { key: 'status', value: 'draft' } } });
  try {
    const res = await s2.api('/api/drafts/duplicate', {
      method: 'POST',
      body: JSON.stringify({ slug: slugFor('Blog/unmatched.md') }),
    });
    assert.equal(res.status, 422);
    const body = await res.json();
    assert.equal(body.code, 'notIndexed');
  } finally { await s2.close(); await rm(w2.tmp, { recursive: true, force: true }); }
});

test('regression(case-only-rename): renaming alpha.md -> Alpha.md succeeds via case-only path while cross-file and exact self collisions still return 409', async () => {
  const { tmp, root } = await workspace({
    'Blog/alpha.md': '# Alpha\n\nkeep alpha\n',
    'Blog/Beta.md': '# Beta\n\nkeep beta\n',
  });
  const { api, close } = await servePlain(root);
  try {
    const oldSlug = slugFor('Blog/alpha.md');

    // Exact same name -> 409
    const sameRes = await api('/api/drafts/rename', { method: 'POST', body: JSON.stringify({ slug: oldSlug, newName: 'alpha' }) });
    assert.equal(sameRes.status, 409);

    // Cross-file case-insensitive collision -> 409
    const otherCaseRes = await api('/api/drafts/rename', { method: 'POST', body: JSON.stringify({ slug: oldSlug, newName: 'beta' }) });
    assert.equal(otherCaseRes.status, 409);

    // Case-only self-rename (alpha.md -> Alpha.md) -> 200
    const caseSelfRes = await api('/api/drafts/rename', { method: 'POST', body: JSON.stringify({ slug: oldSlug, newName: 'Alpha.md' }) });
    assert.equal(caseSelfRes.status, 200);
    const renamed = await caseSelfRes.json();
    const newSlug = slugFor('Blog/Alpha.md');
    assert.equal(renamed.filename, 'Alpha.md');
    assert.equal(renamed.origin, 'Blog/Alpha.md');
    assert.equal(renamed.slug, newSlug);
    assert.notEqual(newSlug, oldSlug);

    // On-disk casing, content, run dir, editor-targets.json, and new URL all updated cleanly
    const blogFiles = (await readdir(path.join(root, 'Blog'))).sort();
    assert.deepEqual(blogFiles, ['Alpha.md', 'Beta.md']);
    assert.equal(await readFile(path.join(root, 'Blog', 'Alpha.md'), 'utf8'), '# Alpha\n\nkeep alpha\n');
    const targetsJson = JSON.parse(await readFile(path.join(root, '.bragi', 'runs', newSlug, 'v1', 'editor-targets.json'), 'utf8'));
    assert.equal(targetsJson.targets[0].origin, 'Blog/Alpha.md');
    const draftRes = await api(`${renamed.url.replace(/\/$/, '')}/api/drafts/text`);
    assert.equal(draftRes.status, 200);
    assert.equal((await draftRes.json()).plainDraft.filename, 'Alpha.md');

    // Subsequent sync does not duplicate versions
    await syncWorkspace(root);
    assert.deepEqual(await readdir(path.join(root, '.bragi', 'runs', newSlug)), ['v1']);
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('regression(rename-busy): rejects rename with 409 busy while server-side review, inline edit, ask, save, or distill is active, then succeeds once finished', async () => {
  const savedEnv = {
    BRAGI_AGENT: process.env.BRAGI_AGENT,
    BRAGI_HERMES_API_URL: process.env.BRAGI_HERMES_API_URL,
    BRAGI_HERMES_API_KEY: process.env.BRAGI_HERMES_API_KEY,
  };
  const runs = new Map();
  let seq = 0;
  let releaseReview = false;
  let releaseEdit = false;
  let releaseAsk = false;
  const fakeAgent = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method === 'POST' && req.url === '/v1/runs') {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const input = String(body.input ?? '');
      const kind = input.startsWith("Answer the writer's question")
        ? 'ask'
        : input.includes('Edit only the exact quoted text')
          ? 'edit'
          : 'review';
      const id = `fake-${kind}-${++seq}`;
      runs.set(id, { kind, status: 'running', input });
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ run_id: id, status: 'queued' }));
      return;
    }
    const m = req.url?.match(/^\/v1\/runs\/(fake-[a-z]+-\d+)$/);
    if (req.method === 'GET' && m && runs.has(m[1])) {
      const run = runs.get(m[1]);
      if (run.kind === 'review' && releaseReview && run.status !== 'completed') {
        const sectionId = run.input.match(/section_id=(s-[a-f0-9]+)/)?.[1] ?? '';
        const sectionSha = run.input.match(/section_sha=([a-f0-9]{64})/)?.[1] ?? '';
        run.status = 'completed';
        run.output = JSON.stringify({
          findings: [{
            finding_id: 'f-busy-1',
            section_id: sectionId,
            base_revision: sectionSha,
            anchor: { quote: '最初の段落です。', occurrence: 1 },
            category: 'auto',
            rationale: '文末を整えます。',
            proposal: '最初の段落を整えました。',
            decision_required: false,
            source_refs: [],
          }],
        });
      } else if (run.kind === 'edit' && releaseEdit && run.status !== 'completed') {
        run.status = 'completed';
        run.output = JSON.stringify({
          quote: '最初の段落です。',
          replacement: '最初の段落を整えました。',
          rationale: '簡潔にしました。',
        });
      } else if (run.kind === 'ask' && releaseAsk && run.status !== 'completed') {
        run.status = 'completed';
        run.output = JSON.stringify({ answer: 'そのまま進めて問題ありません。' });
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ run_id: m[1], status: run.status, ...(run.output ? { output: run.output } : {}) }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const agentPort = await new Promise(resolve => fakeAgent.listen(0, '127.0.0.1', () => resolve(fakeAgent.address().port)));
  process.env.BRAGI_AGENT = 'hermes';
  process.env.BRAGI_HERMES_API_URL = `http://127.0.0.1:${agentPort}`;
  process.env.BRAGI_HERMES_API_KEY = 'fake-key';

  let releaseDistill;
  const distillPromise = new Promise(resolve => { releaseDistill = resolve; });
  const { tmp, root } = await workspace({ 'Blog/alpha.md': '# タイトル\n\n最初の段落です。\n' });
  await mkdir(path.join(root, '.bragi', 'ledger'), { recursive: true });
  const { server, origin, api, close } = await servePlain(root, { distill: () => distillPromise });
  try {
    let curSlug = slugFor('Blog/alpha.md');
    let dash = await (await api('/api/dashboard')).json();
    let curBase = `/r/${dash.drafts.find(d => d.slug === curSlug).editorRuns[0].key}`;
    let draft = await (await api(`${curBase}/api/drafts/text`)).json();

    // 1. Active section review blocks rename with 409 busy; once completed, rename succeeds
    const section = reviewSections(draft.state.markdown)[0];
    const startRev = await api(`${curBase}/api/reviews/start?target=text`, {
      method: 'POST',
      body: JSON.stringify({ sectionId: section.section_id, baseRevision: draft.revision }),
    });
    assert.equal(startRev.status, 202);
    const revSession = await startRev.json();

    const busyRev = await api('/api/drafts/rename', {
      method: 'POST',
      body: JSON.stringify({ slug: curSlug, newName: 'renamed-1' }),
    });
    assert.equal(busyRev.status, 409);
    assert.equal((await busyRev.json()).code, 'busy');
    assert.deepEqual(await readdir(path.join(root, 'Blog')), ['alpha.md']);
    const revOnDisk = JSON.parse(await readFile(path.join(root, '.bragi', 'runs', curSlug, 'v1', '05_final', 'editor', 'text', 'reviews', `${revSession.id}.json`), 'utf8'));
    assert.notEqual(revOnDisk.status, 'discarded');

    releaseReview = true;
    const revDone = await (await api(`${curBase}/api/reviews/${revSession.id}?target=text`)).json();
    assert.equal(revDone.status, 'completed');
    assert.equal(revDone.result?.state, 'valid');

    const ok1 = await api('/api/drafts/rename', {
      method: 'POST',
      body: JSON.stringify({ slug: curSlug, newName: 'renamed-1' }),
    });
    assert.equal(ok1.status, 200);
    const r1 = await ok1.json();
    curSlug = r1.slug;
    curBase = r1.url.replace(/\/$/, '');
    draft = await (await api(`${curBase}/api/drafts/text`)).json();

    // 2. Active inline edit blocks rename with 409 busy; once settled, rename succeeds
    const startEdit = await api(`${curBase}/api/edits`, {
      method: 'POST',
      body: JSON.stringify({
        target: 'text',
        revision: draft.revision,
        quote: '最初の段落です。',
        occurrence: 1,
        context_before: '',
        context_after: '',
        request: '簡潔にしてください',
      }),
    });
    assert.equal(startEdit.status, 202);
    const editSession = await startEdit.json();

    const busyEdit = await api('/api/drafts/rename', {
      method: 'POST',
      body: JSON.stringify({ slug: curSlug, newName: 'renamed-2' }),
    });
    assert.equal(busyEdit.status, 409);
    assert.equal((await busyEdit.json()).code, 'busy');

    releaseEdit = true;
    const editDone = await (await api(`${curBase}/api/edits/${editSession.id}?target=text`)).json();
    assert.equal(editDone.status, 'completed');

    const ok2 = await api('/api/drafts/rename', {
      method: 'POST',
      body: JSON.stringify({ slug: curSlug, newName: 'renamed-2' }),
    });
    assert.equal(ok2.status, 200);
    const r2 = await ok2.json();
    curSlug = r2.slug;
    curBase = r2.url.replace(/\/$/, '');
    draft = await (await api(`${curBase}/api/drafts/text`)).json();

    // 3. Active Ask blocks rename with 409 busy; once settled, rename succeeds
    const startAsk = await api(`${curBase}/api/asks`, {
      method: 'POST',
      body: JSON.stringify({
        target: 'text',
        revision: draft.revision,
        scope: { kind: 'article' },
        question: '構成はどうですか？',
      }),
    });
    assert.equal(startAsk.status, 202);
    const askSession = await startAsk.json();

    const busyAsk = await api('/api/drafts/rename', {
      method: 'POST',
      body: JSON.stringify({ slug: curSlug, newName: 'renamed-3' }),
    });
    assert.equal(busyAsk.status, 409);
    assert.equal((await busyAsk.json()).code, 'busy');

    releaseAsk = true;
    const askDone = await (await api(`${curBase}/api/asks/${askSession.id}?target=text`)).json();
    assert.equal(askDone.status, 'completed');

    const ok3 = await api('/api/drafts/rename', {
      method: 'POST',
      body: JSON.stringify({ slug: curSlug, newName: 'renamed-3' }),
    });
    assert.equal(ok3.status, 200);
    const r3 = await ok3.json();
    curSlug = r3.slug;
    curBase = r3.url.replace(/\/$/, '');
    draft = await (await api(`${curBase}/api/drafts/text`)).json();

    // 4. In-flight save (PUT from another tab) blocks rename with 409 busy; once saved, rename succeeds and preserves edit
    const port = server.address().port;
    const putPayload = JSON.stringify({
      state: { markdown: '# タイトル\n\n別タブからの保存本文。\n', notes: [] },
      baseRevision: draft.revision,
    });
    const splitAt = Math.floor(putPayload.length / 2);
    const putDone = new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: `${curBase}/api/drafts/text`,
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          origin,
          'content-length': Buffer.byteLength(putPayload),
        },
      }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      });
      req.on('error', reject);
      req.write(putPayload.slice(0, splitAt), () => {
        // Give the server headroom (including slower Windows CI runners) to enter handleRun/readBody before firing rename
        setTimeout(async () => {
          try {
            const busySave = await api('/api/drafts/rename', {
              method: 'POST',
              body: JSON.stringify({ slug: curSlug, newName: 'renamed-4' }),
            });
            assert.equal(busySave.status, 409);
            assert.equal((await busySave.json()).code, 'busy');
          } catch (err) {
            req.destroy();
            reject(err);
            return;
          }
          req.end(putPayload.slice(splitAt));
        }, 100);
      });
    });
    const putRes = await putDone;
    assert.equal(putRes.status, 200);

    const ok4 = await api('/api/drafts/rename', {
      method: 'POST',
      body: JSON.stringify({ slug: curSlug, newName: 'renamed-4' }),
    });
    assert.equal(ok4.status, 200);
    const r4 = await ok4.json();
    curSlug = r4.slug;
    curBase = r4.url.replace(/\/$/, '');
    draft = await (await api(`${curBase}/api/drafts/text`)).json();
    assert.equal(draft.state.markdown, '# タイトル\n\n別タブからの保存本文。\n');

    // 5. Active background judgment distillation after finish blocks rename with 409 busy; once done, rename succeeds
    const fin = await api(`${curBase}/api/drafts/text/finish`, {
      method: 'POST',
      body: JSON.stringify({ baseRevision: draft.revision }),
    });
    assert.equal(fin.status, 200);

    const busyDistill = await api('/api/drafts/rename', {
      method: 'POST',
      body: JSON.stringify({ slug: curSlug, newName: 'renamed-5' }),
    });
    assert.equal(busyDistill.status, 409);
    assert.equal((await busyDistill.json()).code, 'busy');

    releaseDistill(JSON.stringify({ candidates: [], recurrence: [] }));
    let judgedStatus = '';
    for (let i = 0; i < 100; i++) {
      const j = await (await api(`${curBase}/api/drafts/text/judgments`)).json();
      judgedStatus = j.status;
      if (judgedStatus === 'done') break;
      await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(judgedStatus, 'done');

    const ok5 = await api('/api/drafts/rename', {
      method: 'POST',
      body: JSON.stringify({ slug: curSlug, newName: 'renamed-5' }),
    });
    assert.equal(ok5.status, 200);
    assert.deepEqual(await readdir(path.join(root, 'Blog')), ['renamed-5.md']);
  } finally {
    releaseDistill?.(JSON.stringify({ candidates: [], recurrence: [] }));
    await close();
    await new Promise(resolve => fakeAgent.close(resolve));
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(tmp, { recursive: true, force: true });
  }
});

test('regression(orphan-live-origin): rename rejects with 409 when existing target run dir points to a still-existing origin file, but backs up genuine orphan runs', async () => {
  const existsPath = p => access(p).then(() => true, () => false);
  const { tmp, root } = await workspace({
    'Blog/alpha.md': '# Alpha\n\nBody.\n',
    'Blog/live-other.md': '# Live Other\n\nStill exists.\n',
  });
  try {
    await syncWorkspace(root, null);
    const alphaSlug = slugFor('Blog/alpha.md');
    const betaSlug = slugFor('Blog/beta.md');
    const betaRunDir = path.join(root, '.bragi', 'runs', betaSlug);

    // Seed a target run dir whose latest run points to an origin file that STILL EXISTS
    await mkdir(path.join(betaRunDir, 'v1'), { recursive: true });
    await writeFile(path.join(betaRunDir, 'v1', 'source.md'), '# Live Other\n\nStill exists.\n');
    await writeFile(
      path.join(betaRunDir, 'v1', 'editor-targets.json'),
      JSON.stringify({
        targets: [{ id: 'text', title: 'Live Other', medium: 'article', version: 'v1', source: 'source.md', origin: 'Blog/live-other.md', originSha256: 'abc' }],
      }, null, 2) + '\n',
    );

    await assert.rejects(
      () => renameDraft(root, alphaSlug, 'beta.md', null),
      err => err.status === 409,
    );
    assert.equal(await existsPath(path.join(root, 'Blog', 'alpha.md')), true, 'alpha.md untouched');
    assert.equal(await existsPath(path.join(root, 'Blog', 'beta.md')), false, 'beta.md not created');
    assert.equal(await existsPath(path.join(betaRunDir, 'v1', 'editor-targets.json')), true, 'live run dir not moved');
    assert.equal(await existsPath(path.join(root, '.bragi', 'backups', 'orphaned-runs')), false, 'no orphan backup created');

    // Now delete Blog/live-other.md so betaRunDir becomes a genuine orphan run -> rename succeeds and evacuates it
    await rm(path.join(root, 'Blog', 'live-other.md'));
    const renamed = await renameDraft(root, alphaSlug, 'beta.md', null);
    assert.equal(renamed.origin, 'Blog/beta.md');
    assert.equal(await existsPath(path.join(root, 'Blog', 'beta.md')), true);
    const backups = await readdir(path.join(root, '.bragi', 'backups', 'orphaned-runs'));
    assert.equal(backups.length, 1);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});
