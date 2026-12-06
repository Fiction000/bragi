import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm, realpath, cp, chmod } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { createEditorServer, splitFront } from '../server.mjs';
import { slugFor } from '../plain.mjs';
import { applySetup } from '../setup.mjs';
import ja from '../src/locales/ja.ts';
import en from '../src/locales/en.ts';

const runKey = rel => Buffer.from(rel, 'utf8').toString('base64url');
const baseOf = (file, n) => `/r/${runKey(`${slugFor(file)}/v${n}`)}`;

async function serve(options) {
  const server = await createEditorServer({ port: 0, github: null, taskNotesDir: null, distill: null, ...options });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  const get = async url => (await api(url)).json();
  const post = (url, body = {}) => api(url, { method: 'POST', body: JSON.stringify(body) });
  const put = (url, markdown, baseRevision, notes = []) => api(url, { method: 'PUT', body: JSON.stringify({ state: { markdown, notes }, baseRevision }) });
  const finishWith = async (base, markdown) => {
    const draft = await get(`${base}/api/drafts/text`);
    const saved = await (await put(`${base}/api/drafts/text`, markdown, draft.revision)).json();
    return post(`${base}/api/drafts/text/finish`, { baseRevision: saved.revision });
  };
  return { server, api, get, post, put, finishWith, close: () => new Promise(resolve => server.close(() => resolve())) };
}

async function plain(files, run) {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-life-')));
  const root = path.join(tmp, 'notes');
  await mkdir(root);
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(root, name), text);
  const s = await serve({ draftsRoot: path.join(root, '.bragi', 'runs'), ledgerDir: path.join(root, '.bragi', 'ledger'), plainRoot: root });
  try { await run({ ...s, root, tmp }); } finally { await s.close(); await rm(tmp, { recursive: true, force: true }); }
}

async function singleRun(run) {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-life-run-')));
  const dir = path.join(tmp, 'run');
  await cp(path.resolve(import.meta.dirname, 'fixtures/run'), dir, { recursive: true });
  const s = await serve({ run: dir });
  try { await run({ ...s, dir }); } finally { await s.close(); await rm(tmp, { recursive: true, force: true }); }
}

const editorFiles = (runDir, id) => path.join(runDir, '05_final', 'editor', id);

test('a finished plain draft refuses saves until it is reopened', () => plain({ 'post.md': '# T\n\none\n' }, async ({ root, get, put, finishWith }) => {
  assert.equal((await finishWith(baseOf('post.md', 1), '# T\n\ntwo\n')).status, 200);
  const url = `${baseOf('post.md', 1)}/api/drafts/text`;
  const draft = await get(url);
  const stored = editorFiles(path.join(root, '.bragi', 'runs', slugFor('post.md'), 'v1'), 'text');
  const before = await Promise.all(['nat-final.md', 'nat-notes.json'].map(f => readFile(path.join(stored, f), 'utf8')));
  const refused = await put(url, '# T\n\nsilent\n', draft.revision, [{ id: 'n', anchor: { blockIndex: 0, text: 'T' }, body: 'memo' }]);
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).error, 'Already finished');
  assert.deepEqual(await Promise.all(['nat-final.md', 'nat-notes.json'].map(f => readFile(path.join(stored, f), 'utf8'))), before);
  assert.equal(await readFile(path.join(root, 'post.md'), 'utf8'), '# T\n\ntwo\n');
}));

test('reopen, edit and finish again writes the file and keeps both backups', () => plain({ 'post.md': '# T\n\none\n' }, async ({ root, get, post, finishWith }) => {
  const first = await (await finishWith(baseOf('post.md', 1), '# T\n\ntwo\n')).json();
  assert.equal(first.reopenable, true);
  assert.equal((await get(`${baseOf('post.md', 1)}/api/drafts/text`)).reopenable, true);
  const { key } = await (await post(`${baseOf('post.md', 1)}/api/drafts/text/reopen`)).json();
  assert.equal((await get(`${baseOf('post.md', 1)}/api/drafts/text`)).reopenable, undefined, 'an older version offers no reopening');
  const second = await finishWith(`/r/${key}`, '# T\n\nthree\n');
  assert.equal(second.status, 200);
  assert.equal(await readFile(path.join(root, 'post.md'), 'utf8'), '# T\n\nthree\n');
  const backups = path.join(root, '.bragi', 'backups');
  const kept = await Promise.all((await readdir(backups)).sort().map(f => readFile(path.join(backups, f), 'utf8')));
  assert.deepEqual(kept.sort(), ['# T\n\none\n', '# T\n\ntwo\n']);
}));

test('a server-mode run refuses saves after finish and offers no reopening', () => singleRun(async ({ dir, get, post, put }) => {
  const url = '/api/drafts/market-note';
  const draft = await get(url);
  const finished = await (await post(`${url}/finish`, { baseRevision: draft.revision })).json();
  assert.equal(finished.reopenable, undefined);
  const after = await get(url);
  assert.equal(after.finished, true);
  assert.equal(after.reopenable, undefined);
  assert.equal((await put(url, `${after.state.markdown}\nlate`, after.revision)).status, 409);
  await assert.rejects(readFile(path.join(editorFiles(dir, 'market-note'), 'nat-final.md')), { code: 'ENOENT' });
  assert.equal((await post(`${url}/reopen`)).status, 404);
}));

// A save and a finish sent together: whichever goes first, the finish record must name the text that is stored.
test('a save racing a finish never changes the text under the finish record', async () => {
  for (let round = 0; round < 20; round++) await singleRun(async ({ dir, get, post, put }) => {
    const url = '/api/drafts/market-note';
    const draft = await get(url);
    const [finish] = await Promise.all([post(`${url}/finish`, { baseRevision: draft.revision }), put(url, `${draft.state.markdown}\nracing`, draft.revision)]);
    if (finish.status !== 200) return;
    const record = await finish.json();
    const stored = (await get(url)).state.markdown;
    const target = JSON.parse(await readFile(path.join(dir, 'editor-targets.json'), 'utf8')).targets.find(t => t.id === 'market-note');
    const { front } = splitFront(await readFile(path.join(dir, target.source), 'utf8'));
    assert.equal(createHash('sha256').update(front + stored).digest('hex'), record.finalSha256);
  });
});

test('the plain list knows only writing and finished, and shows the latest version', () => plain({ 'a.md': '# A\n\none\n', 'b.md': '# B\n' }, async ({ get, post, finishWith, root }) => {
  await get('/api/dashboard');
  await finishWith(baseOf('a.md', 1), '# A\n\ntwo\n');
  const done = await get('/api/dashboard');
  assert.equal(done.plain, true);
  const row = (scan, file) => scan.drafts.find(d => d.slug === slugFor(file));
  assert.deepEqual([row(done, 'a.md').stage, row(done, 'a.md').waitingOn], ['finished', 'none']);
  assert.deepEqual([row(done, 'b.md').stage, row(done, 'b.md').waitingOn], ['writing', 'author']);
  assert.doesNotMatch(JSON.stringify(done.drafts), /PR不明|pr-unknown|エージェント/);
  // Past v9 the folder names no longer sort as versions.
  for (let n = 1; n <= 10; n++) {
    const { key } = await (await post(`${baseOf('a.md', n)}/api/drafts/text/reopen`)).json();
    if (n < 10) await finishWith(`/r/${key}`, `# A${n + 1}\n`);
  }
  const reopened = row(await get('/api/dashboard'), 'a.md');
  assert.equal(reopened.stage, 'writing');
  assert.deepEqual(reopened.editorRuns.map(r => r.key), [runKey(`${slugFor('a.md')}/v11`)]);
  await finishWith(baseOf('a.md', 11), '# Renamed\n');
  await writeFile(path.join(root, 'a.md'), '# Changed outside\n');
  assert.equal(row(await get('/api/dashboard'), 'a.md').title, 'Changed outside');
}));

test('the list signature moves when a file is added, changed or deleted, and a deleted file leaves the list', () => plain({ 'a.md': '# A\n' }, async ({ root, get }) => {
  const signature = async () => (await get('/api/dashboard/signature')).signature;
  const first = await signature();
  assert.equal(typeof first, 'string');
  assert.equal((await get('/api/dashboard')).signature, first);
  assert.equal(await signature(), first, 'reading the list does not move it');
  await writeFile(path.join(root, 'new.md'), '# New\n');
  const added = await signature();
  assert.notEqual(added, first);
  await writeFile(path.join(root, 'new.md'), '# New and longer\n');
  assert.notEqual(await signature(), added);
  assert.equal((await get('/api/dashboard')).drafts.length, 2);
  await rm(path.join(root, 'new.md'));
  assert.equal(await signature(), first);
  assert.deepEqual((await get('/api/dashboard')).drafts.map(d => d.title), ['A']);
}));

// An open plain list asks every second over one kept-alive connection; that must not hold the server open.
test('closing the server ends while a list is still watching it', () => plain({ 'a.md': '# A\n' }, async ({ server }) => {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const ask = () => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/api/dashboard/signature', agent }, res => res.resume().on('end', resolve)).on('error', reject);
  });
  const { port } = server.address();
  await ask();
  // Close while a question is being answered: its connection is busy, so close() cannot drop it as idle.
  let closed;
  server.once('request', () => { closed = new Promise(resolve => server.close(() => resolve(true))); });
  let asking = true;
  const watcher = (async () => { while (asking) { try { await ask(); } catch { return; } await new Promise(r => setTimeout(r, 50)); } })();
  while (!closed) await new Promise(r => setTimeout(r, 10));
  let deadline;
  const ended = await Promise.race([closed, new Promise(resolve => { deadline = setTimeout(resolve, 4000, false); })]);
  clearTimeout(deadline);
  asking = false;
  server.closeAllConnections();
  agent.destroy();
  await watcher;
  assert.equal(ended, true);
}));

test('server mode keeps its stages and has no list signature', async () => {
  const s = await serve({ draftsRoot: path.resolve(import.meta.dirname, '../../../packages/core/test/fixtures/drafts') });
  try {
    const scan = await (await s.api('/api/dashboard')).json();
    assert.equal(scan.plain, undefined);
    assert.equal(scan.signature, undefined);
    assert.ok(scan.drafts.some(d => d.stage === 'pr-unknown' && d.stageLabel === 'PR不明'));
    assert.equal((await s.api('/api/dashboard/signature')).status, 404);
  } finally { await s.close(); }
});

test('the sample article names the finish button as the screen does', async () => {
  for (const [lang, dict, quote] of [['ja', ja, text => `「${text}」`], ['en', en, text => `"${text}"`]]) {
    const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-life-home-')));
    try {
      // What findClaude looks for: Windows installs a .cmd shim, elsewhere an executable named claude.
      const claude = path.join(home, process.platform === 'win32' ? 'claude.cmd' : 'claude');
      await writeFile(claude, '#!/bin/sh\n');
      await chmod(claude, 0o755);
      const done = await applySetup({ configFile: path.join(home, 'config.json'), sample: true, agent: 'claude', env: { PATH: home }, home, lang });
      const text = await readFile(path.join(done.root, done.sample), 'utf8');
      assert.ok(text.includes(quote(dict['finish.button'])), `${lang}: ${text}`);
    } finally { await rm(home, { recursive: true, force: true }); }
  }
});
