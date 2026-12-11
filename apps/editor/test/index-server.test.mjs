// T2-B2: the plain list from the workspace index, runs made lazily, the O(1) signature, search, and teardown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createStaleWhileRevalidate, setArchived } from '@wle/core';
import { createEditorServer } from '../server.mjs';
import { createStoreBridge } from '../store-bridge.mjs';
import { expandRow } from '../src/compact-rows.mjs';

async function workspace(files) {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-t2b2-')));
  const root = path.join(tmp, 'vault');
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }
  return { tmp, root, storeDir: path.join(tmp, 'state'), done: () => rm(tmp, { recursive: true, force: true }) };
}

async function serve(root, storeDir, extra = {}) {
  const server = await createEditorServer({ draftsRoot: path.join(root, '.bragi', 'runs'), ledgerDir: path.join(root, '.bragi', 'ledger'), plainRoot: root, storeDir, port: 0, github: null, taskNotesDir: null, distill: null, ...extra });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body !== undefined ? { 'content-type': 'application/json', origin } : {}) } });
  const get = async url => (await api(url)).json();
  const send = (url, method, body) => api(url, { method, body: JSON.stringify(body) });
  return { server, get, send, api, close: () => new Promise(resolve => server.close(resolve)) };
}

const runSlugs = async root => (await readdir(path.join(root, '.bragi', 'runs')).catch(() => [])).filter(n => !n.startsWith('.')).sort();
async function until(check, ms = 8000) {
  const end = Date.now() + ms;
  while (!(await check())) { if (Date.now() > end) throw new Error('timed out waiting'); await new Promise(r => setTimeout(r, 20)); }
}
/** SHA-256 of every file outside .bragi: what Bragi must never change on its own. */
async function manifest(root) {
  const out = {};
  for (const rel of (await readdir(root, { recursive: true })).map(String).sort()) {
    if (rel.startsWith('.bragi')) continue;
    const bytes = await readFile(path.join(root, rel)).catch(() => null);
    if (bytes) out[rel] = createHash('sha256').update(bytes).digest('hex');
  }
  return out;
}

test('620 files are all listed from the index, no run is made until one is opened, and that one then edits and finishes into its file', async () => {
  const files = {};
  for (let i = 0; i < 620; i++) files[`${i % 2 ? 'essays' : 'notes'}/doc-${String(i).padStart(4, '0')}.md`] = `# Doc ${i}\n\nBody ${i}.\n`;
  const w = await workspace(files);
  const app = await serve(w.root, w.storeDir);
  try {
    const list = await app.get('/api/dashboard');
    assert.equal(list.drafts.length, 620, 'no 500 cut');
    assert.equal(list.scope.limits.files, false);
    assert.deepEqual(await runSlugs(w.root), [], 'listing makes no run');
    const one = list.drafts.find(d => d.file === 'doc-0007.md');
    assert.equal(one.title, 'Doc 7');
    const base = `/r/${one.editorRuns[0].key}`;
    const draft = await app.get(`${base}/api/drafts/text`);
    assert.deepEqual(await runSlugs(w.root), [one.slug], 'opening makes only its run');
    assert.equal((await app.send(`${base}/api/drafts/text`, 'PUT', { state: { markdown: '# Doc 7\n\nEdited.\n', notes: [] }, baseRevision: draft.revision })).status, 200);
    const saved = await app.get(`${base}/api/drafts/text`);
    assert.equal((await app.send(`${base}/api/drafts/text/finish`, 'POST', { baseRevision: saved.revision })).status, 200);
    assert.match(await readFile(path.join(w.root, 'essays/doc-0007.md'), 'utf8'), /Edited\./);
    const after = (await app.get('/api/dashboard')).drafts.find(d => d.slug === one.slug);
    assert.equal(after.stage, 'finished');
  } finally { await app.close(); await w.done(); }
});

test('a compact list is the full list row for row, under half the size; an opened or marked row goes whole', async () => {
  const files = { 'marked.md': '# Marked\n\n〔要確認：日付〕\n' };
  for (let i = 0; i < 60; i++) files[`notes/doc-${i}.md`] = `# Doc ${i}\n\nBody.\n`;
  const w = await workspace(files);
  const app = await serve(w.root, w.storeDir);
  try {
    const opened = (await app.get('/api/dashboard')).drafts.find(d => d.file === 'doc-3.md');
    const text = await app.get(`/r/${opened.editorRuns[0].key}/api/drafts/text`);
    assert.equal((await app.send(`/r/${opened.editorRuns[0].key}/api/drafts/text`, 'PUT', { state: { markdown: '# Doc 3\n\nEdited.\n', notes: [] }, baseRevision: text.revision })).status, 200);
    const fullRes = await app.api('/api/dashboard'), compactRes = await app.api('/api/dashboard?compact=1');
    const fullText = await fullRes.text(), compactText = await compactRes.text();
    const full = JSON.parse(fullText), compact = JSON.parse(compactText);
    assert.equal(compact.drafts.length, 61);
    assert.deepEqual(compact.drafts.map(expandRow), full.drafts.map(d => (compact.drafts.find(c => c.slug === d.slug).c ? { ...d, path: undefined } : d)).map(d => JSON.parse(JSON.stringify(d))));
    const edited = compact.drafts.find(d => d.slug === opened.slug);
    assert.equal(edited.c, undefined, 'an edited row is sent whole');
    assert.equal(edited.edited, true);
    assert.deepEqual(expandRow(compact.drafts.find(d => d.file === 'marked.md')).placeholders, ['要確認：日付']);
    assert.ok(compactText.length < fullText.length / 2, `${compactText.length} vs ${fullText.length}`);
    const byHeader = await (await fetch(`http://127.0.0.1:${app.server.address().port}/api/dashboard`, { headers: { 'x-bragi-rows': 'compact' } })).json();
    assert.deepEqual(byHeader.drafts, compact.drafts, 'the page asks by header, at the same address');
    assert.deepEqual({ ...compact, drafts: null, scannedAt: null }, { ...full, drafts: null, scannedAt: null });
  } finally { await app.close(); await w.done(); }
});

test('the index-backed list equals the list the eager copy gives for the same files', async () => {
  const w = await workspace({
    'a.md': '---\ntitle: Front title\n---\n\n# Heading\n',
    'notes/b.md': '## Sub only\n\n〔要確認：日付〕 and 〔other〕\n',
    'notes/deep/c.md': '# 日本語の題\n\n本文。\n',
    'd.md': 'no heading at all\n',
  });
  try {
    const lazy = await serve(w.root, w.storeDir);
    const fromIndex = await lazy.get('/api/dashboard');
    await lazy.close();
    assert.deepEqual(await runSlugs(w.root), []);
    const eager = await serve(w.root, null);
    const copied = await eager.get('/api/dashboard');
    await eager.close();
    const strip = drafts => drafts.map(({ path: _p, ...d }) => d);
    assert.deepEqual(strip(fromIndex.drafts), strip(copied.drafts));
    assert.deepEqual(fromIndex.drafts.map(d => path.basename(d.path)), copied.drafts.map(d => path.basename(d.path)));
    assert.deepEqual(fromIndex.scope, copied.scope);
  } finally { await w.done(); }
});

test('the signature is the index version: an outside create, edit and delete move it, and so does a write Bragi answers', async () => {
  const w = await workspace({ 'a.md': '# A\n', 'b.md': '# B\n' });
  const app = await serve(w.root, w.storeDir);
  try {
    // a.md is opened first: its run must follow the outside edit below, as the eager copy did.
    const opened = (await app.get('/api/dashboard')).drafts.find(d => d.file === 'a.md');
    assert.equal((await app.api(`/r/${opened.editorRuns[0].key}/api/drafts/text`)).status, 200);
    const sig = async () => (await app.get('/api/dashboard/signature')).signature;
    let last = await sig();
    assert.match(last, /^i\d+\.\d+$/);
    const moved = async () => { const now = await sig(); if (now === last) return false; last = now; return true; };
    // A list read may bring an opened run up to date (its own write): the next change is measured from there.
    const list = async () => { const body = await app.get('/api/dashboard'); last = await sig(); return body; };
    await writeFile(path.join(w.root, 'c.md'), '# C\n');
    await until(moved);
    assert.ok((await list()).drafts.some(d => d.file === 'c.md'));
    await writeFile(path.join(w.root, 'a.md'), '# A changed\n');
    await until(moved);
    assert.equal((await list()).drafts.find(d => d.file === 'a.md').title, 'A changed');
    await unlink(path.join(w.root, 'b.md'));
    await until(moved);
    assert.ok(!(await list()).drafts.some(d => d.file === 'b.md'));
    const slug = (await app.get('/api/dashboard')).drafts.find(d => d.file === 'a.md').slug;
    const before = await sig();
    assert.equal((await app.send('/api/drafts/archive', 'POST', { slug, archived: true })).status, 200);
    assert.notEqual(await sig(), before, 'moved by the time the write is answered');
    assert.equal((await app.get('/api/dashboard')).drafts.find(d => d.slug === slug).archived, true);
    const archived = await sig();
    assert.equal((await app.send('/api/drafts/archive', 'POST', { slug, archived: false })).status, 200);
    assert.notEqual(await sig(), archived, 'a write to a run that already exists moves it too');
  } finally { await app.close(); await w.done(); }
});

test('Bragi\'s own create and rename show in the next list at once, and an outside delete of either is still seen', async () => {
  const w = await workspace({ 'a.md': '# A\n' });
  let app = await serve(w.root, w.storeDir);
  try {
    await app.get('/api/dashboard');
    assert.equal((await app.send('/api/drafts/create', 'POST', { title: 'New one' })).status, 201);
    assert.ok((await app.get('/api/dashboard')).drafts.some(d => d.title === 'New one'));
    const slug = (await app.get('/api/dashboard')).drafts.find(d => d.file === 'a.md').slug;
    assert.equal((await app.send('/api/drafts/rename', 'POST', { slug, newName: 'renamed.md' })).status, 200);
    const files = (await app.get('/api/dashboard')).drafts.map(d => d.file).sort();
    assert.deepEqual(files, ['New one.md', 'renamed.md']);
    // macOS reports no delete of a file whose inode was hard-linked before the watcher started: Bragi's files are not made that way.
    await app.close();
    app = await serve(w.root, w.storeDir);
    await app.get('/api/dashboard');
    // The page reloads the list only when the signature moves.
    const sig = async () => (await app.get('/api/dashboard/signature')).signature;
    for (const name of files) {
      const before = await sig();
      await unlink(path.join(w.root, name));
      await until(async () => (await sig()) !== before, 4000);
      assert.ok(!(await app.get('/api/dashboard')).drafts.some(d => d.file === name));
    }
  } finally { await app.close(); await w.done(); }
});

test('a deleted or damaged index is rebuilt from the files; no file outside .bragi changes', async () => {
  const w = await workspace({ 'a.md': '# A\n', 'notes/b.md': '# B\n\n本文\n', 'c.md': '---\ntitle: C\n---\nx\n' });
  try {
    const before = await manifest(w.root);
    const titles = async () => { const app = await serve(w.root, w.storeDir); try { return (await app.get('/api/dashboard')).drafts.map(d => d.title).sort(); } finally { await app.close(); } };
    const want = await titles();
    assert.deepEqual(want, ['A', 'B', 'C']);
    const indexFile = async () => path.join(w.storeDir, (await readdir(w.storeDir)).find(n => n.endsWith('.index.sqlite')));
    await writeFile(await indexFile(), 'not a database');
    assert.deepEqual(await titles(), want);
    await rm(await indexFile());
    assert.deepEqual(await titles(), want);
    assert.deepEqual(await manifest(w.root), before);
    assert.deepEqual(await runSlugs(w.root), []);
  } finally { await w.done(); }
});

test('search: one or two characters (JA/EN) match titles, three and up the body; quotes and wildcards are text', async () => {
  const w = await workspace({ 'a.md': '# Alpha 記事\n\nThe quick brown fox.\n', 'b.md': '# Beta\n\n吾輩は猫である。100% "quoted"\n', 'sub/c.md': '# Gamma\n\nnothing here\n', 'l1/l2/l3/deep.md': '# Gamma too deep for the range\n' });
  const app = await serve(w.root, w.storeDir);
  try {
    await app.get('/api/dashboard');
    const hits = async (q, extra = '') => (await app.get(`/api/search?q=${encodeURIComponent(q)}${extra}`)).results.map(r => r.path).sort();
    assert.deepEqual(await hits('Al'), ['a.md']);
    assert.deepEqual(await hits('記事'), ['a.md']);
    assert.deepEqual(await hits('brown fox'), ['a.md']);
    assert.deepEqual(await hits('吾輩は猫'), ['b.md']);
    assert.deepEqual(await hits('100%'), ['b.md']);
    assert.deepEqual(await hits('"quoted"'), ['b.md']);
    assert.deepEqual(await hits('%'), []);
    assert.deepEqual(await hits('a', '&folder=sub'), ['sub/c.md']);
    assert.deepEqual(await hits('Gamma'), ['sub/c.md'], 'a file the list does not hold is not found either');
    const one = (await app.get('/api/search?q=Gamma')).results[0];
    assert.equal(one.slug, (await app.get('/api/dashboard')).drafts.find(d => d.file === 'c.md').slug);
  } finally { await app.close(); await w.done(); }
});

test('close() stops the watcher and the index before the store closes: no watcher is left and the folders can be removed', async () => {
  const handles = () => process._getActiveHandles().filter(h => h?.constructor?.name === 'FSWatcher').length;
  const baseline = handles();
  const w = await workspace({ 'a.md': '# A\n' });
  const app = await serve(w.root, w.storeDir);
  await app.get('/api/dashboard');
  await until(() => handles() > baseline);
  await app.close();
  // A closed watcher leaves the handle list on the next turn of the loop.
  await until(() => handles() === baseline, 1000);
  await w.done();
  const v = await workspace({ 'x.md': '# X\n' });
  const bridge = createStoreBridge({ vaultRoot: v.root, storeDir: v.storeDir });
  const engine = bridge.syncEngine();
  await engine.ready;
  await bridge.close();
  await until(() => handles() === baseline, 1000);
  await assert.rejects(engine.reconcile(), /closed/i);
  await v.done();
});

test('the list is read afresh: a GitHub answer that lands later, and a run written outside the server, are in the next list', async () => {
  let finish;
  const github = createStaleWhileRevalidate(() => new Promise(resolve => { finish = resolve; }), 60_000, { cold: 'background' });
  const w = await workspace({ 'a.md': '# A\n' });
  const app = await serve(w.root, w.storeDir, { github, prRepos: ['example/site'] });
  try {
    const first = await app.get('/api/dashboard');
    assert.equal(first.github, 'pending');
    finish({});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await app.get('/api/dashboard')).github, 'ok', 'no write in between, still the new GitHub state');
    const slug = first.drafts[0].slug;
    assert.equal((await app.api(`/r/${first.drafts[0].editorRuns[0].key}/api/drafts/text`)).status, 200);
    await app.get('/api/dashboard');
    // Another process (an agent, the MCP server) writes into the run, not through this server.
    await setArchived(path.join(w.root, '.bragi', 'runs'), slug, true);
    assert.equal((await app.get('/api/dashboard')).drafts.find(d => d.slug === slug).archived, true);
  } finally { await app.close(); await w.done(); }
});

/** Store bridges whose close takes a while (as a SyncEngine finishing a step does), counting how many are open per place. */
function slowBridges() {
  const events = [], open = new Map(), made = [];
  const t = { events, made, overlap: false };
  t.factory = options => {
    const bridge = createStoreBridge(options), name = path.basename(path.dirname(options.vaultRoot));
    open.set(name, (open.get(name) ?? 0) + 1);
    if (open.get(name) > 1) t.overlap = true;
    events.push(`open ${name}`);
    const slow = { ...bridge, close: () => new Promise(r => setTimeout(r, 150)).then(() => bridge.close()).then(() => { open.set(name, open.get(name) - 1); events.push(`closed ${name}`); }) };
    made.push(slow);
    return slow;
  };
  return t;
}
const place = root => ({ root, scope: null, git: null, settings: { drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals' }, sample: null });
const movable = (w, extra) => serve(w.root, w.storeDir, { setup: { configFile: path.join(w.tmp, 'bragi.config.json'), home: w.tmp, applyLocation: async ({ folder }) => place(folder) }, ...extra });

test('a store that fails to close does not keep the next place from opening', async () => {
  const a = await workspace({ 'a.md': '# A\n' }), b = await workspace({ 'b.md': '# B\n' });
  let first = true;
  const factory = options => {
    const bridge = createStoreBridge(options);
    if (!first) return bridge;
    first = false;
    return { ...bridge, close: () => bridge.close().then(() => { throw new Error('close failed'); }) };
  };
  const app = await movable(a, { storeBridgeFactory: factory });
  try {
    await app.get('/api/dashboard');
    assert.equal((await app.send('/api/setup/location', 'POST', { folder: b.root })).status, 200);
    assert.deepEqual((await app.get('/api/dashboard')).drafts.map(d => d.file), ['b.md']);
    assert.equal((await app.send('/api/setup/location', 'POST', { folder: a.root })).status, 200);
    assert.deepEqual((await app.get('/api/dashboard')).drafts.map(d => d.file), ['a.md']);
  } finally { await app.close(); await a.done(); await b.done(); }
});

test('moving to another place and back waits for the old index to close before the same store opens again', async () => {
  const a = await workspace({ 'a.md': '# A\n' }), b = await workspace({ 'b.md': '# B\n' });
  const t = slowBridges();
  const app = await movable(a, { storeBridgeFactory: t.factory });
  try {
    await app.get('/api/dashboard');
    assert.equal((await app.send('/api/setup/location', 'POST', { folder: b.root })).status, 200);
    assert.equal((await app.send('/api/setup/location', 'POST', { folder: a.root })).status, 200);
    assert.equal((await app.get('/api/dashboard')).drafts[0].file, 'a.md');
    // The same place again, with a list asked for while the old index is still closing.
    const again = app.send('/api/setup/location', 'POST', { folder: a.root });
    await new Promise(r => setTimeout(r, 40));
    assert.equal((await app.get('/api/dashboard')).drafts[0].file, 'a.md');
    assert.equal((await again).status, 200);
    assert.equal(t.overlap, false, t.events.join(', '));
  } finally { await app.close(); await a.done(); await b.done(); }
});

test('a write whose body is still arriving when the place starts to close opens no store until the close is done', async () => {
  const a = await workspace({ 'a.md': '# A\n' });
  const t = slowBridges();
  const app = await movable(a, { storeBridgeFactory: t.factory });
  try {
    await app.get('/api/dashboard');
    const { port } = app.server.address();
    // A create whose body is sent only after the move has begun closing the index.
    const body = JSON.stringify({ title: 'Late one' });
    let answered;
    const created = new Promise(resolve => { answered = resolve; });
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/drafts/create', headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}`, 'content-length': Buffer.byteLength(body) } }, res => { res.resume(); res.on('end', () => answered(res.statusCode)); });
    req.flushHeaders();
    await new Promise(r => setTimeout(r, 30));
    const moved = app.send('/api/setup/location', 'POST', { folder: a.root });
    await new Promise(r => setTimeout(r, 30));
    req.end(body);
    assert.equal(await created, 201);
    assert.equal((await moved).status, 200);
    assert.equal(t.overlap, false, t.events.join(', '));
  } finally { await app.close(); await a.done(); }
});

test('a search whose index closes while it waits answers 503, not a 500 from a closed store', async () => {
  const a = await workspace({ 'a.md': '# A needle\n' });
  let release;
  const held = new Promise(r => { release = r; });
  const t = slowBridges();
  // The first index of this place waits for its engine, which the test holds.
  const factory = options => { const bridge = t.factory(options); return { ...bridge, syncEngine: () => { const e = bridge.syncEngine(); return e && Object.assign(Object.create(e), { ready: held }); } }; };
  const app = await serve(a.root, a.storeDir, { storeBridgeFactory: factory });
  try {
    const searching = app.api('/api/search?q=needle');
    await new Promise(r => setTimeout(r, 30));
    await t.made[0].close();
    release();
    assert.equal((await searching).status, 503);
  } finally { await app.close(); await a.done(); }
});

test('a search whose store goes away after the list was read answers 503, not a 500', async () => {
  const a = await workspace({ 'a.md': '# A needle\n' });
  const t = slowBridges();
  // An engine whose version is kept in memory: the list is read, then the store closes before the query.
  const factory = options => {
    const bridge = t.factory(options);
    return { ...bridge, syncEngine: () => {
      const e = bridge.syncEngine();
      if (!e) return e;
      let last = 0;
      return Object.assign(Object.create(e), { version: () => { try { last = e.version(); } catch { /* closed: the last one */ } return last; } });
    } };
  };
  const app = await serve(a.root, a.storeDir, { storeBridgeFactory: factory });
  try {
    await app.get('/api/dashboard');
    await t.made[0].close();
    assert.equal((await app.api('/api/search?q=needle')).status, 503);
  } finally { await app.close(); await a.done(); }
});

test('a signature asked for after its store closed answers 503, not a 500', async () => {
  const a = await workspace({ 'a.md': '# A\n' });
  const t = slowBridges();
  const app = await serve(a.root, a.storeDir, { storeBridgeFactory: t.factory });
  try {
    await app.get('/api/dashboard');
    await t.made[0].close();
    assert.equal((await app.api('/api/dashboard/signature')).status, 503);
  } finally { await app.close(); await a.done(); }
});

// The first index (place a) waits for its engine, which the test holds. Kept, its version outlives the close, so every
// read after the move succeeds and only the server can tell the answer is for a place it has left; not kept, the
// reads fail on the closed store.
for (const kept of [true, false]) test(`a list asked for just before a move answers for one place or not at all, never a mix (version ${kept ? 'kept' : 'closed'})`, async () => {
  const a = await workspace({ 'a.md': '# A\n' }), b = await workspace({ 'b.md': '# B\n' });
  let release, last = 0;
  const held = new Promise(r => { release = r; });
  const t = slowBridges();
  const version = e => () => { try { last = e.version(); } catch (error) { if (!kept) throw error; } return last; };
  const factory = options => {
    const bridge = t.factory(options);
    if (t.made.length > 1) return bridge;
    return { ...bridge, syncEngine: () => { const e = bridge.syncEngine(); return e && Object.assign(Object.create(e), { ready: held, version: version(e) }); } };
  };
  const app = await movable(a, { storeBridgeFactory: factory });
  try {
    const listing = app.api('/api/dashboard');
    await new Promise(r => setTimeout(r, 30));
    assert.equal((await app.send('/api/setup/location', 'POST', { folder: b.root })).status, 200);
    release();
    const answer = await listing;
    assert.equal(answer.status, 503, 'the place changed under it');
    assert.deepEqual((await app.get('/api/dashboard')).drafts.map(d => d.file), ['b.md']);
  } finally { await app.close(); await a.done(); await b.done(); }
});

test('a server that cannot listen closes the index it opened: no watcher or store is left', async () => {
  const handles = () => process._getActiveHandles().filter(h => h?.constructor?.name === 'FSWatcher').length;
  const baseline = handles();
  const taken = http.createServer();
  await new Promise(r => taken.listen(0, '127.0.0.1', r));
  const w = await workspace({ 'a.md': '# A\n' });
  try {
    await assert.rejects(createEditorServer({ draftsRoot: path.join(w.root, '.bragi', 'runs'), plainRoot: w.root, storeDir: w.storeDir, port: taken.address().port, github: null, taskNotesDir: null, distill: null }), { code: 'EADDRINUSE' });
    await until(() => handles() === baseline, 2000);
    // The store is closed too: it opens again at once from here.
    const bridge = createStoreBridge({ vaultRoot: w.root, storeDir: w.storeDir, busyTimeoutMs: 0 });
    await bridge.syncEngine().ready;
    await bridge.close();
  } finally { await new Promise(r => taken.close(r)); await w.done(); }
});

test('two closes of one bridge are one close', async () => {
  const v = await workspace({ 'x.md': '# X\n' });
  const bridge = createStoreBridge({ vaultRoot: v.root, storeDir: v.storeDir });
  await bridge.syncEngine().ready;
  const first = bridge.close(), second = bridge.close();
  assert.equal(second, first);
  await first;
  await v.done();
});

test('search waits for a first index, and a narrow folder or range is not crowded out by a thousand other matches', async () => {
  const files = { 'want/needle.md': '# needle wanted\n' };
  for (let i = 0; i < 10; i++) files[`other/n-${i}.md`] = `# needle ${i}\n`;
  for (let i = 0; i < 1005; i++) files[`l1/l2/l3/deep-${i}.md`] = `# needle deep ${i}\n`;
  const w = await workspace(files);
  // The wanted one is the oldest, so it sorts after every other match.
  await utimes(path.join(w.root, 'want/needle.md'), new Date(1e12), new Date(1e12));
  const app = await serve(w.root, w.storeDir);
  try {
    const fresh = await app.get('/api/search?q=needle&folder=want');
    assert.deepEqual(fresh.results.map(r => r.path), ['want/needle.md'], 'the first search waits for the index and finds it in its folder');
    const all = await app.get('/api/search?q=needle&limit=1000');
    assert.ok(all.results.every(r => !r.path.startsWith('l1/')), 'nothing out of range');
    assert.ok(all.results.some(r => r.path === 'want/needle.md'), 'the in-range match after 1,005 newer out-of-range ones');
  } finally { await app.close(); await w.done(); }
});
