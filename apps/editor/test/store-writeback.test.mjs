import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fsPromises, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getUserEditsSince, loadSqlite, openStore, sha256Hex, workspaceKeyFor } from '@wle/core';
import { createEditorServer } from '../server.mjs';
import { slugFor, syncWorkspace, writeBack } from '../plain.mjs';
import { splitFrontmatter } from '../frontmatter.mjs';
import { createStoreBridge, resolveStoreDir } from '../store-bridge.mjs';
import { extractFrontmatterTitle } from '../frontmatter.mjs';

const runKey = rel => Buffer.from(rel, 'utf8').toString('base64url');
const sha256 = data => createHash('sha256').update(data).digest('hex');

async function workspace(files = {}) {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-pr2b1-')));
  const root = path.join(tmp, 'vault');
  const storeDir = path.join(tmp, 'state');
  await mkdir(root, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(root, name);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content);
  }
  return { tmp, root, storeDir };
}

async function serve(root, { storeDir, scope = null, extra = {} } = {}) {
  const server = await createEditorServer({
    draftsRoot: path.join(root, '.bragi', 'runs'),
    ledgerDir: path.join(root, '.bragi', 'ledger'),
    plainRoot: root, scope, storeDir, port: 0, github: null, taskNotesDir: null, distill: null, ...extra,
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, {
    ...init,
    headers: { ...(init.body !== undefined ? { 'content-type': 'application/json', origin } : {}), ...init.headers },
  });
  const json = (url, method, body) => api(url, { method, body: JSON.stringify(body) });
  return { server, origin, api, json, close: () => new Promise(resolve => server.close(resolve)) };
}

async function assertNoSqliteInVault(root) {
  const files = (await readdir(root, { recursive: true })).map(String);
  const bad = files.filter(f => /\.sqlite(?:-wal|-shm|-journal)?$|\.index\.lock$/i.test(f));
  assert.deepEqual(bad, [], `unexpected sqlite files inside vault: ${bad.join(', ')}`);
}

test('resolveStoreDir respects BRAGI_STORE_DIR and platform env isolation without touching real home', () => {
  assert.equal(resolveStoreDir({ storeDir: '/tmp/custom-bragi-state', env: {} }), path.resolve('/tmp/custom-bragi-state'));
  assert.equal(resolveStoreDir({ env: { BRAGI_STORE_DIR: '/tmp/env-bragi-state' } }), path.resolve('/tmp/env-bragi-state'));
  assert.equal(resolveStoreDir({ env: { HOME: '/tmp/fake-home' }, platform: 'darwin' }), path.join('/tmp/fake-home', 'Library', 'Application Support', 'Bragi', 'state'));
  assert.equal(resolveStoreDir({ env: { HOME: '/tmp/fake-home', XDG_STATE_HOME: '/tmp/fake-xdg' }, platform: 'linux' }), path.join('/tmp/fake-xdg', 'bragi', 'state'));
  assert.equal(resolveStoreDir({ env: { HOME: '/tmp/fake-home' }, platform: 'linux' }), path.join('/tmp/fake-home', '.local', 'state', 'bragi', 'state'));
  assert.equal(resolveStoreDir({ env: { APPDATA: '/tmp/fake-appdata', USERPROFILE: '/tmp/fake-user' }, platform: 'win32' }), path.join('/tmp/fake-appdata', 'Bragi', 'state'));
});

test('writeBack uses LocalFsAdapter.write_atomic by default, rejects race via CAS with zero temp files left, and maps NOT_FOUND/DIALECT_VIOLATION/ENCODING_CHANGED', async () => {
  const { tmp, root } = await workspace({
    'post.md': '# Title\n\nOriginal.\n',
    'obs.md': '# Note\n\nSee [[Target Note]] here.\n',
    'bom.md': Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# BOM\r\n\r\nLine.\r\n', 'utf8')]),
  });
  await mkdir(path.join(root, '.obsidian'));
  try {
    await syncWorkspace(root);
    const runDir = rel => path.join(root, '.bragi', 'runs', slugFor(rel), 'v1');

    // Happy path write_atomic
    assert.deepEqual(await writeBack(root, runDir('post.md'), '# Title\n\nAuthor write.\n', { dialectProfile: 'plain' }), { written: true, path: 'post.md' });
    assert.equal(await readFile(path.join(root, 'post.md'), 'utf8'), '# Title\n\nAuthor write.\n');

    // External mutation landing inside write_atomic's onBeforeRename window -> CAS rejects with zero temp files.
    await syncWorkspace(root);
    const raced = await writeBack(root, runDir('post.md'), '# Title\n\nSecond author.\n', {
      dialectProfile: 'plain',
      onBeforeRename: () => writeFileSync(path.join(root, 'post.md'), '# Title\n\nExternal race.\n'),
    });
    assert.deepEqual(raced, { written: false, reason: 'changed' });
    assert.equal(await readFile(path.join(root, 'post.md'), 'utf8'), '# Title\n\nExternal race.\n');
    assert.equal((await readdir(root)).some(f => f.endsWith('.tmp')), false, 'no temp files left in vault');

    // DIALECT_VIOLATION (Obsidian wikilink removed): refused, file untouched.
    const obsBefore = await readFile(path.join(root, 'obs.md'));
    const dialectErr = await writeBack(root, runDir('obs.md'), '# Note\n\nLink removed.\n');
    assert.equal(dialectErr.written, false);
    assert.equal(dialectErr.reason, 'dialect_violation');
    assert.equal(dialectErr.code, 'DIALECT_VIOLATION');
    assert.deepEqual(await readFile(path.join(root, 'obs.md')), obsBefore);

    // ENCODING_CHANGED (BOM/CRLF dropped): refused, file untouched.
    const bomBefore = await readFile(path.join(root, 'bom.md'));
    const encErr = await writeBack(root, runDir('bom.md'), '# BOM\n\nLine.\n', { dialectProfile: 'plain' });
    assert.equal(encErr.written, false);
    assert.equal(encErr.reason, 'encoding_changed');
    assert.equal(encErr.code, 'ENCODING_CHANGED');
    assert.deepEqual(await readFile(path.join(root, 'bom.md')), bomBefore);

    // NOT_FOUND (deleted origin) -> { written: false, reason: 'missing' }.
    await rm(path.join(root, 'post.md'));
    assert.deepEqual(await writeBack(root, runDir('post.md'), '# Title\n\nGone.\n', { dialectProfile: 'plain' }), { written: false, reason: 'missing' });
    await assertNoSqliteInVault(root);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('BRAGI_WRITE_PATH=legacy falls back to legacy writeBack path', async () => {
  const { tmp, root } = await workspace({ 'obs.md': '# Note\n\nKeep [[Link]].\n' });
  await mkdir(path.join(root, '.obsidian'));
  const prev = process.env.BRAGI_WRITE_PATH;
  try {
    await syncWorkspace(root);
    const runDir = path.join(root, '.bragi', 'runs', slugFor('obs.md'), 'v1');
    delete process.env.BRAGI_WRITE_PATH;
    const blocked = await writeBack(root, runDir, '# Note\n\nRemoved link.\n');
    assert.equal(blocked.written, false);
    assert.equal(blocked.reason, 'dialect_violation');

    process.env.BRAGI_WRITE_PATH = 'legacy';
    assert.deepEqual(await writeBack(root, runDir, '# Note\n\nRemoved link.\n'), { written: true, path: 'obs.md' });
    assert.equal(await readFile(path.join(root, 'obs.md'), 'utf8'), '# Note\n\nRemoved link.\n');
  } finally {
    if (prev === undefined) delete process.env.BRAGI_WRITE_PATH;
    else process.env.BRAGI_WRITE_PATH = prev;
    await rm(tmp, { recursive: true, force: true });
  }
});

test('BOM+frontmatter, CRLF, mixed EOL, and trailing newlines 0/1/3 preserve exact bytes through finish writeBack', async () => {
  const bom = s => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(s, 'utf8')]);
  const bomFront = bom('---\ntitle: BOM Article\ntags: [a]\n---\n\n# Heading\n\nBefore.\n');
  const split = splitFrontmatter(bomFront.toString('utf8'));
  assert.equal(split.front, '\uFEFF---\ntitle: BOM Article\ntags: [a]\n---\n\n');
  assert.equal(split.body, '# Heading\n\nBefore.\n');

  const files = {
    'bom-front.md': bomFront,
    'bom-crlf.md': bom('---\r\ntitle: CRLF BOM\r\n---\r\n\r\nFirst line.\r\nSecond line.\r\n'),
    'mixed.md': Buffer.from('Line one.\r\nLine two.\nLine three.\r\n', 'utf8'),
    'trail0.md': Buffer.from('# No newline\n\nBody without trailing newline', 'utf8'),
    'trail1.md': Buffer.from('# One newline\n\nBody with one newline.\n', 'utf8'),
    'trail3.md': Buffer.from('# Three newlines\n\nBody with three.\n\n\n', 'utf8'),
  };
  const { tmp, root, storeDir } = await workspace(files);
  const { api, json, close } = await serve(root, { storeDir });
  try {
    await api('/api/dashboard');
    const cases = [
      ['bom-front.md', '# Heading\n\nAfter edit.\n', bom('---\ntitle: BOM Article\ntags: [a]\n---\n\n# Heading\n\nAfter edit.\n')],
      ['bom-crlf.md', 'First edited.\r\nSecond line.\r\n', bom('---\r\ntitle: CRLF BOM\r\n---\r\n\r\nFirst edited.\r\nSecond line.\r\n')],
      ['mixed.md', 'Line one edited.\r\nLine two.\nLine three.\r\n', Buffer.from('Line one edited.\r\nLine two.\nLine three.\r\n', 'utf8')],
      ['trail0.md', '# No newline\n\nEdited without trailing newline', Buffer.from('# No newline\n\nEdited without trailing newline', 'utf8')],
      ['trail1.md', '# One newline\n\nEdited with one newline.\n', Buffer.from('# One newline\n\nEdited with one newline.\n', 'utf8')],
      ['trail3.md', '# Three newlines\n\nEdited with three.\n\n\n', Buffer.from('# Three newlines\n\nEdited with three.\n\n\n', 'utf8')],
    ];
    for (const [rel, body, expected] of cases) {
      const base = `/r/${runKey(`${slugFor(rel)}/v1`)}`;
      const draft = await (await api(`${base}/api/drafts/text`)).json();
      const put = await json(`${base}/api/drafts/text`, 'PUT', { state: { markdown: body, notes: [] }, baseRevision: draft.revision });
      assert.equal(put.status, 200, rel);
      const { revision } = await put.json();
      const fin = await json(`${base}/api/drafts/text/finish`, 'POST', { baseRevision: revision });
      assert.equal(fin.status, 200, rel);
      assert.deepEqual((await fin.json()).writeBack, { written: true, path: rel }, rel);
      assert.deepEqual(await readFile(path.join(root, rel)), expected, `${rel} exact bytes`);
    }
    await assertNoSqliteInVault(root);
  } finally {
    await close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('PUT, frontmatter, fork, and finish record state.user_edit_events; startup reconcile recovers crash-dropped save; STORE_BUSY never rolls back file save', async () => {
  const { tmp, root, storeDir } = await workspace({ 'post.md': '---\ntitle: Original\ntags: [a]\n---\n\n# T\n\nFirst paragraph.\n' });
  const key = workspaceKeyFor(root);

  const app = await serve(root, { storeDir });
  try {
    await app.api('/api/dashboard');
    const base = `/r/${runKey(`${slugFor('post.md')}/v1`)}`;
    const draft = await (await app.api(`${base}/api/drafts/text`)).json();
    const put1 = await app.json(`${base}/api/drafts/text`, 'PUT', { state: { markdown: '# T\n\nEdited paragraph.\n', notes: [] }, baseRevision: draft.revision });
    assert.equal(put1.status, 200);
    const rev1 = (await put1.json()).revision;
    const fm = await (await app.api(`${base}/api/drafts/text/frontmatter`)).json();
    assert.equal((await app.json(`${base}/api/drafts/text/frontmatter`, 'POST', { baseRevision: fm.revision, set: { title: 'Updated Title' } })).status, 200);
    assert.equal((await app.json(`${base}/api/drafts/text/fork`, 'POST', { state: { markdown: '# T\n\nForked paragraph.\n', notes: [] } })).status, 200);
    assert.equal((await app.json(`${base}/api/drafts/text/finish`, 'POST', { baseRevision: rev1 })).status, 200);
  } finally {
    await app.close();
  }

  const store1 = openStore({ stateDir: storeDir, workspaceKey: key });
  try {
    const { events } = getUserEditsSince(store1, { limit: 50 });
    assert.deepEqual(events.map(e => e.kind), ['save', 'frontmatter', 'fork', 'finish']);
    assert.ok(events[0].pairs.length >= 1);
    assert.equal(events[0].actor, 'author');
  } finally { store1.close(); }

  // Crash simulation: write nat-final.md directly on disk without DB event, then reopen via GET.
  await writeFile(path.join(root, 'crash.md'), '# Crash\n\nBefore crash.\n');
  await syncWorkspace(root);
  const crashEditorDir = path.join(root, '.bragi', 'runs', slugFor('crash.md'), 'v1', '05_final', 'editor', 'text');
  await mkdir(crashEditorDir, { recursive: true });
  const crashedText = '# Crash\n\nSaved right before crash.\n';
  await writeFile(path.join(crashEditorDir, 'nat-final.md'), crashedText);
  await writeFile(path.join(crashEditorDir, 'nat-notes.json'), '[]\n');

  const app2 = await serve(root, { storeDir });
  try {
    const crashBase = `/r/${runKey(`${slugFor('crash.md')}/v1`)}`;
    assert.equal((await app2.api(`${crashBase}/api/drafts/text`)).status, 200);
    assert.equal((await app2.api(`${crashBase}/api/drafts/text`)).status, 200);
  } finally { await app2.close(); }

  const store2 = openStore({ stateDir: storeDir, workspaceKey: key });
  try {
    const recovered = getUserEditsSince(store2, { limit: 50 }).events.filter(e => e.after_hash === sha256Hex(crashedText));
    assert.equal(recovered.length, 1, 'exactly one recovered save event after crash');
    assert.equal(recovered[0].kind, 'save');
    assert.equal(recovered[0].pairs.length, 1);
  } finally { store2.close(); }

  // STORE_BUSY must never fail or roll back a durable file save.
  const busyApp = await serve(root, { storeDir, extra: { storeBusyTimeoutMs: 50 } });
  const blocker = new (loadSqlite().DatabaseSync)(path.join(storeDir, `${key}.state.sqlite`));
  try {
    const crashBase = `/r/${runKey(`${slugFor('crash.md')}/v1`)}`;
    const cur = await (await busyApp.api(`${crashBase}/api/drafts/text`)).json();
    blocker.exec('BEGIN EXCLUSIVE');
    const afterBusyText = '# Crash\n\nSaved while DB locked.\n';
    const putBusy = await busyApp.json(`${crashBase}/api/drafts/text`, 'PUT', { state: { markdown: afterBusyText, notes: [] }, baseRevision: cur.revision });
    assert.equal(putBusy.status, 200, 'file save succeeds even when SQLite is locked');
    assert.equal(await readFile(path.join(crashEditorDir, 'nat-final.md'), 'utf8'), afterBusyText);
    blocker.exec('ROLLBACK');
  } finally {
    try { blocker.close(); } catch { /* ignore */ }
    await busyApp.close();
  }
  await assertNoSqliteInVault(root);
  await rm(tmp, { recursive: true, force: true });
});

test('GET /conflict detects unchanged, externally modified (with 3-way diff), and deleted origin', async () => {
  const baseText = '# Title\n\nParagraph A.\n\nParagraph B.\n';
  const { tmp, root, storeDir } = await workspace({ 'post.md': baseText });
  const { api, json, close } = await serve(root, { storeDir });
  try {
    await api('/api/dashboard');
    const base = `/r/${runKey(`${slugFor('post.md')}/v1`)}`;
    const draft = await (await api(`${base}/api/drafts/text`)).json();

    const clean = await (await api(`${base}/api/drafts/text/conflict`)).json();
    assert.equal(clean.conflicted, false);
    assert.equal(clean.originHash, sha256(baseText));
    assert.equal(clean.currentHash, sha256(baseText));

    const authorText = '# Title\n\nParagraph A.\n\nParagraph B by author.\n';
    assert.equal((await json(`${base}/api/drafts/text`, 'PUT', { state: { markdown: authorText, notes: [] }, baseRevision: draft.revision })).status, 200);
    const externalText = '# Title\n\nParagraph A.\n\nParagraph B by external.\n';
    await writeFile(path.join(root, 'post.md'), externalText);

    const conf = await (await api(`${base}/api/drafts/text/conflict`)).json();
    assert.equal(conf.conflicted, true);
    assert.equal(conf.externalDeleted, false);
    assert.equal(conf.originHash, sha256(baseText));
    assert.equal(conf.currentHash, sha256(externalText));
    assert.equal(conf.baseText, baseText);
    assert.equal(conf.externalText, externalText);
    assert.equal(conf.authorText, authorText);
    assert.equal(conf.diff.hasConflicts, true);
    assert.ok(conf.diff.blocks.some(b => b.status === 'conflict'));

    await rm(path.join(root, 'post.md'));
    const del = await (await api(`${base}/api/drafts/text/conflict`)).json();
    assert.equal(del.conflicted, true);
    assert.equal(del.externalDeleted, true);
    assert.equal(del.currentHash, null);
    await assertNoSqliteInVault(root);
  } finally {
    await close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('POST /resolve-conflict supports adopt_external, keep_author, manual with mandatory stashes, never touches origin, and enforces 409 CAS guards', async () => {
  const baseText = '# Title\n\nShared intro.\n\nOriginal ending.\n';
  const authorText = '# Title\n\nShared intro.\n\nAuthor ending.\n';
  const externalText = '# Title\n\nShared intro.\n\nExternal ending.\n';
  const mergedText = '# Title\n\nShared intro.\n\nMerged both endings.\n';
  const { tmp, root, storeDir } = await workspace({ 'adopt.md': baseText, 'keep.md': baseText, 'manual.md': baseText });
  const { api, json, close } = await serve(root, { storeDir });
  try {
    await api('/api/dashboard');
    const setupConflict = async rel => {
      const base = `/r/${runKey(`${slugFor(rel)}/v1`)}`;
      const draft = await (await api(`${base}/api/drafts/text`)).json();
      const { revision } = await (await json(`${base}/api/drafts/text`, 'PUT', { state: { markdown: authorText, notes: [] }, baseRevision: draft.revision })).json();
      await writeFile(path.join(root, rel), externalText);
      const conflict = await (await api(`${base}/api/drafts/text/conflict`)).json();
      assert.equal(conflict.conflicted, true, rel);
      const editorDir = path.join(root, '.bragi', 'runs', slugFor(rel), 'v1', '05_final', 'editor', 'text');
      return { base, revision, externalHash: conflict.currentHash, editorDir };
    };

    // 1) CAS 409 guards (wrong baseRevision, wrong expectedExternalHash): nothing written.
    const cAdopt = await setupConflict('adopt.md');
    const beforeFiles = (await readdir(cAdopt.editorDir)).sort();
    assert.equal((await json(`${cAdopt.base}/api/drafts/text/resolve-conflict`, 'POST', { resolution: 'adopt_external', baseRevision: 'wrong', expectedExternalHash: cAdopt.externalHash })).status, 409);
    assert.deepEqual((await readdir(cAdopt.editorDir)).sort(), beforeFiles);
    assert.equal((await json(`${cAdopt.base}/api/drafts/text/resolve-conflict`, 'POST', { resolution: 'adopt_external', baseRevision: cAdopt.revision, expectedExternalHash: '0'.repeat(64) })).status, 409);
    assert.deepEqual((await readdir(cAdopt.editorDir)).sort(), beforeFiles);

    // 2) adopt_external: author stashed; draft becomes external; origin untouched.
    const adoptRes = await json(`${cAdopt.base}/api/drafts/text/resolve-conflict`, 'POST', { resolution: 'adopt_external', baseRevision: cAdopt.revision, expectedExternalHash: cAdopt.externalHash });
    assert.equal(adoptRes.status, 200);
    const authorStash = (await readdir(cAdopt.editorDir)).find(f => /^nat-final\.conflict-.*\.md$/.test(f));
    assert.ok(authorStash, 'adopt_external must stash author version');
    assert.equal(await readFile(path.join(cAdopt.editorDir, authorStash), 'utf8'), authorText);
    assert.equal(await readFile(path.join(root, 'adopt.md'), 'utf8'), externalText);
    assert.equal((await (await api(`${cAdopt.base}/api/drafts/text`)).json()).state.markdown, externalText);
    assert.equal((await (await api(`${cAdopt.base}/api/drafts/text/conflict`)).json()).conflicted, false);

    // 3) keep_author: external stashed; origin untouched until human finish; finish then succeeds.
    const cKeep = await setupConflict('keep.md');
    const keepRes = await json(`${cKeep.base}/api/drafts/text/resolve-conflict`, 'POST', { resolution: 'keep_author', baseRevision: cKeep.revision, expectedExternalHash: cKeep.externalHash });
    assert.equal(keepRes.status, 200);
    const keepBody = await keepRes.json();
    const externalStash = (await readdir(cKeep.editorDir)).find(f => /^nat-final\.external-.*\.md$/.test(f));
    assert.ok(externalStash, 'keep_author must stash external version');
    assert.equal(await readFile(path.join(cKeep.editorDir, externalStash), 'utf8'), externalText);
    assert.equal(await readFile(path.join(root, 'keep.md'), 'utf8'), externalText);
    const finKeep = await json(`${cKeep.base}/api/drafts/text/finish`, 'POST', { baseRevision: keepBody.revision });
    assert.deepEqual((await finKeep.json()).writeBack, { written: true, path: 'keep.md' });
    assert.equal(await readFile(path.join(root, 'keep.md'), 'utf8'), authorText);

    // 4) manual: both author and external stashed; nat-final updated; origin untouched until finish.
    const cManual = await setupConflict('manual.md');
    const manualRes = await json(`${cManual.base}/api/drafts/text/resolve-conflict`, 'POST', { resolution: 'manual', baseRevision: cManual.revision, expectedExternalHash: cManual.externalHash, mergedMarkdown: mergedText });
    assert.equal(manualRes.status, 200);
    const manualBody = await manualRes.json();
    const manualFiles = await readdir(cManual.editorDir);
    const manualAuthorStash = manualFiles.find(f => /^nat-final\.conflict-.*\.md$/.test(f));
    const manualExternalStash = manualFiles.find(f => /^nat-final\.external-.*\.md$/.test(f));
    assert.ok(manualAuthorStash && manualExternalStash, 'manual must stash both author and external');
    assert.equal(await readFile(path.join(cManual.editorDir, manualAuthorStash), 'utf8'), authorText);
    assert.equal(await readFile(path.join(cManual.editorDir, manualExternalStash), 'utf8'), externalText);
    assert.equal(await readFile(path.join(root, 'manual.md'), 'utf8'), externalText);
    const finManual = await json(`${cManual.base}/api/drafts/text/finish`, 'POST', { baseRevision: manualBody.revision });
    assert.deepEqual((await finManual.json()).writeBack, { written: true, path: 'manual.md' });
    assert.equal(await readFile(path.join(root, 'manual.md'), 'utf8'), mergedText);

    await assertNoSqliteInVault(root);
  } finally { await close(); }

  const store = openStore({ stateDir: storeDir, workspaceKey: workspaceKeyFor(root) });
  try {
    const { events } = getUserEditsSince(store, { limit: 100 });
    assert.ok(events.filter(e => e.kind === 'fork').length >= 2);
    assert.ok(events.some(e => e.kind === 'save' && e.after_hash === sha256Hex(mergedText)));
  } finally { store.close(); }
  await rm(tmp, { recursive: true, force: true });
});

test('BOM+CRLF frontmatter edit preserves BOM and CRLF bytes through finish; Thymer dialect violation leaves origin untouched', async () => {
  const bom = s => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(s, 'utf8')]);
  const { tmp, root, storeDir } = await workspace({ 'bom.md': bom('---\r\ntitle: Before\r\ntags: [a]\r\n---\r\n\r\nBody line.\r\n') });
  const { api, json, close } = await serve(root, { storeDir });
  try {
    await api('/api/dashboard');
    const base = `/r/${runKey(`${slugFor('bom.md')}/v1`)}`;
    const fm = await (await api(`${base}/api/drafts/text/frontmatter`)).json();
    assert.equal(fm.status, 'ok');
    assert.equal((await json(`${base}/api/drafts/text/frontmatter`, 'POST', { baseRevision: fm.revision, set: { title: 'After' } })).status, 200);
    const draft = await (await api(`${base}/api/drafts/text`)).json();
    const fin = await json(`${base}/api/drafts/text/finish`, 'POST', { baseRevision: draft.revision });
    assert.deepEqual((await fin.json()).writeBack, { written: true, path: 'bom.md' });
    assert.deepEqual(await readFile(path.join(root, 'bom.md')), bom('---\r\ntitle: After\r\ntags: [a]\r\n---\r\n\r\nBody line.\r\n'));
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }

  const thymerNote = '---\nguid: g-123\nCollection: Notes\n---\n\n# Note\n\nPlain text.\n';
  const th = await workspace({ 'Journal/j.md': thymerNote, 'Notes/n.md': thymerNote, 'Tasks/t.md': thymerNote });
  try {
    await syncWorkspace(th.root);
    const res = await writeBack(th.root, path.join(th.root, '.bragi', 'runs', slugFor('Notes/n.md'), 'v1'), '---\nguid: g-123\nCollection: Notes\n---\n\n# Note\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n');
    assert.equal(res.written, false);
    assert.equal(res.reason, 'dialect_violation');
    assert.equal(res.code, 'DIALECT_VIOLATION');
    assert.equal(await readFile(path.join(th.root, 'Notes/n.md'), 'utf8'), thymerNote);
  } finally { await rm(th.tmp, { recursive: true, force: true }); }
});

test('conflict endpoints enforce desktop cookie and Origin protection, refuse non-plain runs with 404, and store-bridge refuses storeDir inside vault', async () => {
  const { tmp, root, storeDir } = await workspace({ 'post.md': '# T\n\nBody.\n' });
  const warnings = [];
  const badBridge = createStoreBridge({ vaultRoot: root, storeDir: path.join(root, 'nested-state'), onWarning: (l, e) => warnings.push(`${l}:${e.message}`) });
  assert.equal(badBridge.recordEdit({ relativePath: 'post.md', slug: slugFor('post.md'), runRef: 'r:text', kind: 'save', beforeText: 'a', afterText: 'b', durableRef: 'nat-final.md' }), null);
  assert.match(warnings[0], /Refusing to place SQLite store inside the manuscript folder/);
  badBridge.close();
  await assertNoSqliteInVault(root);

  const { origin, close } = await serve(root, { storeDir, extra: { desktopToken: 'desktop-a' } });
  try {
    await syncWorkspace(root);
    const base = `/r/${runKey(`${slugFor('post.md')}/v1`)}`;
    assert.equal((await fetch(`${origin}${base}/api/drafts/text/conflict`)).status, 403);
    assert.equal((await fetch(`${origin}${base}/api/drafts/text/conflict`, { headers: { cookie: 'bragi_desktop=desktop-a' } })).status, 200);
    assert.equal((await fetch(`${origin}${base}/api/drafts/text/resolve-conflict`, {
      method: 'POST', headers: { cookie: 'bragi_desktop=desktop-a', origin: 'http://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ resolution: 'keep_author', baseRevision: 'x', expectedExternalHash: '0'.repeat(64) }),
    })).status, 403);
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }

  const cmsTmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-pr2b1-cms-')));
  const cmsRun = path.join(cmsTmp, 'run');
  await mkdir(cmsRun, { recursive: true });
  await writeFile(path.join(cmsRun, 'source.md'), '# CMS\n\nBody.\n');
  await writeFile(path.join(cmsRun, 'editor-targets.json'), JSON.stringify({ targets: [{ id: 'text', title: 'CMS', medium: 'article', version: 'v1', source: 'source.md' }] }));
  const cmsServer = await createEditorServer({ run: cmsRun, port: 0, github: null, taskNotesDir: null, distill: null, storeDir: null });
  const cmsOrigin = `http://127.0.0.1:${cmsServer.address().port}`;
  try {
    assert.equal((await fetch(`${cmsOrigin}/api/drafts/text/conflict`)).status, 404);
    assert.equal((await fetch(`${cmsOrigin}/api/drafts/text/resolve-conflict`, {
      method: 'POST', headers: { origin: cmsOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ resolution: 'keep_author', baseRevision: 'x', expectedExternalHash: '0'.repeat(64) }),
    })).status, 404);
  } finally {
    await new Promise(resolve => cmsServer.close(resolve));
    await rm(cmsTmp, { recursive: true, force: true });
  }
});

test('writeBack still reports written:true with backupWarning when backup transfer fails after write_atomic succeeds', async () => {
  const { tmp, root } = await workspace({ 'post.md': '# T\n\nOriginal.\n' });
  try {
    await syncWorkspace(root);
    const runDir = path.join(root, '.bragi', 'runs', slugFor('post.md'), 'v1');
    // Block .bragi/backups with a regular file so mkdir/rename fails AFTER write_atomic has replaced post.md.
    await writeFile(path.join(root, '.bragi', 'backups'), 'blocking-file');
    const res = await writeBack(root, runDir, '# T\n\nUpdated.\n', { dialectProfile: 'plain' });
    assert.equal(res.written, true, 'origin was already replaced, must not report written:false');
    assert.equal(res.path, 'post.md');
    assert.equal(typeof res.backupWarning, 'string');
    assert.ok(res.backupWarning.length > 0);
    assert.equal(await readFile(path.join(root, 'post.md'), 'utf8'), '# T\n\nUpdated.\n');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('resolve-conflict stashes draft.suggestions on adopt_external, keeps source.md synced with originSha256 on keep_author/manual, invalidates keyed cache, and returns clear 409 on deleted origin', async () => {
  const baseText = '# Base Title\n\nIntro.\n\nOriginal ending.\n';
  const authorText = '# Base Title\n\nIntro.\n\nAuthor ending.\n';
  const ext1Text = '# External Title\n\nIntro.\n\nExternal 1 ending.\n';
  const ext2Text = '# External Title\n\nIntro.\n\nExternal 2 ending.\n';
  const mergedText = '# Base Title\n\nIntro.\n\nMerged ending.\n';
  const suggestions = [{ id: 'sug-1', quote: 'Author ending.', replacement: 'Polished ending.', status: 'pending' }];

  const { tmp, root, storeDir } = await workspace({
    'adopt.md': baseText,
    'keep.md': baseText,
    'manual.md': baseText,
    'gone.md': baseText,
  });
  const { api, json, close } = await serve(root, { storeDir });
  try {
    await api('/api/dashboard');

    // 1) adopt_external must stash draft.suggestions alongside author markdown and reload updated target.title from disk.
    const adoptBase = `/r/${runKey(`${slugFor('adopt.md')}/v1`)}`;
    const adoptDraft = await (await api(`${adoptBase}/api/drafts/text`)).json();
    const putAdopt = await json(`${adoptBase}/api/drafts/text`, 'PUT', {
      state: { markdown: authorText, notes: [] },
      suggestions,
      baseRevision: adoptDraft.revision,
    });
    assert.equal(putAdopt.status, 200);
    const adoptRev = (await putAdopt.json()).revision;
    await writeFile(path.join(root, 'adopt.md'), ext1Text);
    const adoptRes = await json(`${adoptBase}/api/drafts/text/resolve-conflict`, 'POST', {
      resolution: 'adopt_external',
      baseRevision: adoptRev,
      expectedExternalHash: sha256(ext1Text),
    });
    assert.equal(adoptRes.status, 200);
    const adoptEditorDir = path.join(root, '.bragi', 'runs', slugFor('adopt.md'), 'v1', '05_final', 'editor', 'text');
    const sugStash = (await readdir(adoptEditorDir)).find(f => /^nat-final\.conflict-.*\.suggestions\.json$/.test(f));
    assert.ok(sugStash, 'adopt_external must stash non-empty draft.suggestions');
    assert.deepEqual(JSON.parse(await readFile(path.join(adoptEditorDir, sugStash), 'utf8')), suggestions);
    // Subsequent GET (without calling /api/dashboard) must observe invalidated keyed cache with updated title.
    const reloaded = await (await api(`${adoptBase}/api/drafts/text`)).json();
    assert.equal(reloaded.target.title, 'External Title');

    // 2) keep_author and manual must advance source.md to ext1Text so sha256(source.md) === originSha256 and next conflict baseText is ext1Text.
    for (const [rel, resolution] of [['keep.md', 'keep_author'], ['manual.md', 'manual']]) {
      const base = `/r/${runKey(`${slugFor(rel)}/v1`)}`;
      const draft = await (await api(`${base}/api/drafts/text`)).json();
      const { revision } = await (await json(`${base}/api/drafts/text`, 'PUT', { state: { markdown: authorText, notes: [] }, baseRevision: draft.revision })).json();
      await writeFile(path.join(root, rel), ext1Text);
      const res = await json(`${base}/api/drafts/text/resolve-conflict`, 'POST', {
        resolution,
        baseRevision: revision,
        expectedExternalHash: sha256(ext1Text),
        ...(resolution === 'manual' ? { mergedMarkdown: mergedText } : {}),
      });
      assert.equal(res.status, 200, rel);
      const runDir = path.join(root, '.bragi', 'runs', slugFor(rel), 'v1');
      const sourceBytes = await readFile(path.join(runDir, 'source.md'));
      const targets = JSON.parse(await readFile(path.join(runDir, 'editor-targets.json'), 'utf8'));
      assert.equal(sha256(sourceBytes), sha256(ext1Text), `${rel}: source.md hash must equal expectedExternalHash`);
      assert.equal(targets.targets[0].originSha256, sha256(sourceBytes), `${rel}: originSha256 must match source.md`);

      // Second external edit: GET /conflict must report baseText === ext1Text.
      await writeFile(path.join(root, rel), ext2Text);
      const conf2 = await (await api(`${base}/api/drafts/text/conflict`)).json();
      assert.equal(conf2.conflicted, true, rel);
      assert.equal(conf2.baseText, ext1Text, `${rel}: second conflict baseText must be the first external version`);
      assert.equal(conf2.externalText, ext2Text, rel);
    }

    // 3) Deleted origin returns 409 with clear message naming deletion/fork guidance.
    const goneBase = `/r/${runKey(`${slugFor('gone.md')}/v1`)}`;
    const goneDraft = await (await api(`${goneBase}/api/drafts/text`)).json();
    await rm(path.join(root, 'gone.md'));
    const goneRes = await json(`${goneBase}/api/drafts/text/resolve-conflict`, 'POST', {
      resolution: 'keep_author',
      baseRevision: goneDraft.revision,
      expectedExternalHash: sha256(baseText),
    });
    assert.equal(goneRes.status, 409);
    const goneBody = await goneRes.json();
    assert.match(goneBody.error, /deleted/i);
    assert.equal(goneBody.currentHash, null);
  } finally {
    await close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('BOM frontmatter title extraction and default busyTimeoutMs keeps locked PUT fast and durable', async () => {
  const bomText = '\uFEFF---\ntitle: "BOM タイトル"\n---\n\n本文\n';
  assert.deepEqual(extractFrontmatterTitle(bomText), { title: 'BOM タイトル', body: '\n本文\n' });

  // Behavioral check without overriding storeBusyTimeoutMs: default timeout must return quickly (< 1500ms) while saving the file.
  const { tmp, root, storeDir } = await workspace({ 'lock.md': '# Lock\n\nInitial.\n' });
  const key = workspaceKeyFor(root);
  const { api, json, close } = await serve(root, { storeDir });
  let blocker = null;
  try {
    await api('/api/dashboard');
    const base = `/r/${runKey(`${slugFor('lock.md')}/v1`)}`;
    const draft = await (await api(`${base}/api/drafts/text`)).json();
    const first = await json(`${base}/api/drafts/text`, 'PUT', { state: { markdown: '# Lock\n\nWarmup.\n', notes: [] }, baseRevision: draft.revision });
    assert.equal(first.status, 200);
    const { revision } = await first.json();

    blocker = new (loadSqlite().DatabaseSync)(path.join(storeDir, `${key}.state.sqlite`));
    blocker.exec('BEGIN EXCLUSIVE');
    const startedAt = Date.now();
    const lockedPut = await json(`${base}/api/drafts/text`, 'PUT', { state: { markdown: '# Lock\n\nSaved under lock.\n', notes: [] }, baseRevision: revision });
    const elapsedMs = Date.now() - startedAt;
    blocker.exec('ROLLBACK');
    assert.equal(lockedPut.status, 200, 'file save succeeds under SQLite exclusive lock');
    assert.ok(elapsedMs < 1500, `locked PUT took ${elapsedMs}ms (expected < 1500ms)`);
    const savedFile = path.join(root, '.bragi', 'runs', slugFor('lock.md'), 'v1', '05_final', 'editor', 'text', 'nat-final.md');
    assert.equal(await readFile(savedFile, 'utf8'), '# Lock\n\nSaved under lock.\n');
  } finally {
    try { blocker?.close(); } catch { /* ignore */ }
    await close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('concurrent first GET reconcile and PUT record exactly one save event; suggestions-only PUT records no empty save event', async () => {
  const initial = '# Race\n\nBefore.\n';
  const edited = '# Race\n\nAfter concurrent save.\n';
  const { tmp, root, storeDir } = await workspace({ 'race.md': initial });
  const key = workspaceKeyFor(root);
  await syncWorkspace(root);
  const base = `/r/${runKey(`${slugFor('race.md')}/v1`)}`;
  // Plain unedited sourceRevision so we can issue PUT before any GET has populated reconciledRuns on this server.
  const initialRev = `source:${sha256(initial).slice(0, 16)}`;

  const { api, json, close } = await serve(root, { storeDir });
  const origRename = fsPromises.rename;
  let notesBarrierReached;
  const atNotesBarrier = new Promise(resolve => { notesBarrierReached = resolve; });
  let releaseNotes;
  const holdNotes = new Promise(resolve => { releaseNotes = resolve; });
  let sawMarkdownRename = false;
  fsPromises.rename = async function (oldPath, newPath, ...rest) {
    const dest = String(newPath);
    if (sawMarkdownRename && dest.endsWith('nat-notes.json')) {
      notesBarrierReached();
      await holdNotes;
    }
    const out = await origRename.call(this, oldPath, newPath, ...rest);
    if (dest.endsWith('nat-final.md')) sawMarkdownRename = true;
    return out;
  };
  try {
    const putPromise = json(`${base}/api/drafts/text`, 'PUT', {
      state: { markdown: edited, notes: [] },
      baseRevision: initialRev,
    });
    await atNotesBarrier;
    // Now nat-final.md is already on disk, but PUT has not yet reached onSaved/recordEdit.
    // Fire first GET concurrently and give it a brief window before releasing PUT.
    const getPromise = api(`${base}/api/drafts/text`);
    await new Promise(resolve => setTimeout(resolve, 60));
    releaseNotes();
    const [putRes, getRes] = await Promise.all([putPromise, getPromise]);
    assert.equal(putRes.status, 200);
    assert.equal(getRes.status, 200);
    const { revision } = await putRes.json();

    // Suggestions-only PUT (body & frontmatter unchanged) must not record an empty save event.
    const sugPut = await json(`${base}/api/drafts/text`, 'PUT', {
      state: { markdown: edited, notes: [] },
      suggestions: [{ id: 's1', quote: 'After concurrent save.', replacement: 'After edit.', status: 'pending' }],
      baseRevision: revision,
    });
    assert.equal(sugPut.status, 200);
  } finally {
    releaseNotes();
    fsPromises.rename = origRename;
    await close();
  }

  const store = openStore({ stateDir: storeDir, workspaceKey: key });
  try {
    const { events } = getUserEditsSince(store, { limit: 50 });
    const matching = events.filter(e => e.after_hash === sha256Hex(edited));
    assert.equal(matching.length, 1, `expected exactly 1 save event, got ${matching.length}: ${JSON.stringify(matching.map(e => ({ kind: e.kind, pairs: e.pairs.length })))}`);
  } finally {
    store.close();
    await rm(tmp, { recursive: true, force: true });
  }
});
