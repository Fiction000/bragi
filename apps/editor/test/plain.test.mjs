import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, writeFile, symlink, rm, stat, realpath, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../server.mjs';
import { placeDrafts, serialized, listMarkdown, originPath, slugFor, syncWorkspace, titleFor } from '../plain.mjs';

const FRONT = '---\ntags: [a]\ncreated: 2026-12-04\n---\n\n';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9]);
const SVG = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');

async function workspace(files = {}) {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-plain-')));
  const root = path.join(tmp, 'notes');
  await mkdir(root);
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), text);
  }
  return { tmp, root };
}

async function serve(root) {
  const server = await createEditorServer({ draftsRoot: path.join(root, '.bragi', 'runs'), ledgerDir: path.join(root, '.bragi', 'ledger'), plainRoot: root, port: 0, github: null, taskNotesDir: null, distill: null });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  return { server, api, close: () => new Promise(resolve => server.close(resolve)) };
}

// Windows lets only an administrator (or developer mode) make symlinks; there the symlink cases are skipped.
async function trySymlink(target, link) {
  try { await symlink(target, link); return true; } catch (e) { if (process.platform === 'win32' && e.code === 'EPERM') return false; throw e; }
}

const runKey = rel => Buffer.from(rel, 'utf8').toString('base64url');
const listing = async dir => (await readdir(dir, { recursive: true })).sort();

test('only ordinary .md files outside dot folders and node_modules become articles', async () => {
  const { tmp, root } = await workspace({ 'a.md': '# A\n', 'sub/b.md': 'b\n', '.hidden/c.md': 'c\n', 'node_modules/d.md': 'd\n', 'e.txt': 'e\n' });
  try {
    await mkdir(path.join(tmp, 'outside'));
    await writeFile(path.join(tmp, 'outside', 'x.md'), 'secret\n');
    await trySymlink(path.join(tmp, 'outside', 'x.md'), path.join(root, 'link.md'));
    await trySymlink(path.join(tmp, 'outside'), path.join(root, 'linkdir'));
    assert.deepEqual(await listMarkdown(root), ['a.md', 'sub/b.md']);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('syncing twice changes nothing; an unedited version follows the file', async () => {
  const { tmp, root } = await workspace({ 'a.md': '# A\n\none\n' });
  try {
    await syncWorkspace(root);
    const runs = path.join(root, '.bragi', 'runs');
    const first = await listing(runs);
    const targets = path.join(runs, slugFor('a.md'), 'v1', 'editor-targets.json');
    const before = await readFile(targets, 'utf8');
    await syncWorkspace(root);
    assert.deepEqual(await listing(runs), first);
    assert.equal(await readFile(targets, 'utf8'), before);
    await writeFile(path.join(root, 'a.md'), '# A\n\ntwo\n');
    await syncWorkspace(root);
    assert.deepEqual(await listing(runs), first, 'no new version for an unedited one');
    assert.equal(await readFile(path.join(runs, slugFor('a.md'), 'v1', 'source.md'), 'utf8'), '# A\n\ntwo\n');
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('finish writes the text back to the file, keeps the front matter byte-for-byte and backs up the old file', async () => {
  const original = `${FRONT}# Title\n\nFirst draft.\n`;
  const { tmp, root } = await workspace({ 'post.md': original });
  const { api, close } = await serve(root);
  try {
    const dash = await (await api('/api/dashboard')).json();
    assert.equal(dash.drafts.length, 1);
    const base = `/r/${runKey(`${slugFor('post.md')}/v1`)}`;
    const draft = await (await api(`${base}/api/drafts/text`)).json();
    assert.equal(draft.sourceMarkdown, '# Title\n\nFirst draft.\n');
    const put = await api(`${base}/api/drafts/text`, { method: 'PUT', body: JSON.stringify({ state: { markdown: '# Title\n\nSecond draft.\n', notes: [] }, baseRevision: draft.revision }) });
    assert.equal(put.status, 200);
    assert.equal(await readFile(path.join(root, 'post.md'), 'utf8'), original, 'saving does not touch the file');
    const { revision } = await put.json();
    const finish = await api(`${base}/api/drafts/text/finish`, { method: 'POST', body: JSON.stringify({ baseRevision: revision }) });
    assert.equal(finish.status, 200);
    assert.deepEqual((await finish.json()).writeBack, { written: true, path: 'post.md' });
    assert.equal(await readFile(path.join(root, 'post.md'), 'utf8'), `${FRONT}# Title\n\nSecond draft.\n`);
    const backups = await readdir(path.join(root, '.bragi', 'backups'));
    assert.equal(backups.length, 1);
    assert.equal(await readFile(path.join(root, '.bragi', 'backups', backups[0]), 'utf8'), original);
    await api('/api/dashboard');
    assert.deepEqual(await readdir(path.join(root, '.bragi', 'runs', slugFor('post.md'))), ['v1'], 'the finished text is not a new version');
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('finish leaves a file changed elsewhere alone and says so', async () => {
  const { tmp, root } = await workspace({ 'post.md': '# T\n\nmine\n' });
  const { api, close } = await serve(root);
  try {
    await api('/api/dashboard');
    const base = `/r/${runKey(`${slugFor('post.md')}/v1`)}`;
    const draft = await (await api(`${base}/api/drafts/text`)).json();
    const put = await api(`${base}/api/drafts/text`, { method: 'PUT', body: JSON.stringify({ state: { markdown: '# T\n\nedited in Bragi\n', notes: [] }, baseRevision: draft.revision }) });
    await writeFile(path.join(root, 'post.md'), '# T\n\nedited elsewhere\n');
    const finish = await api(`${base}/api/drafts/text/finish`, { method: 'POST', body: JSON.stringify({ baseRevision: (await put.json()).revision }) });
    assert.equal(finish.status, 200);
    assert.deepEqual((await finish.json()).writeBack, { written: false, reason: 'changed' });
    assert.equal(await readFile(path.join(root, 'post.md'), 'utf8'), '# T\n\nedited elsewhere\n');
    await api('/api/dashboard');
    assert.deepEqual((await readdir(path.join(root, '.bragi', 'runs', slugFor('post.md')))).sort(), ['v1', 'v2'], 'the outside edit opens as a new version');
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('a save based on the text before the file changed is refused', async () => {
  const { tmp, root } = await workspace({ 'post.md': '# T\n\nold\n' });
  const { api, close } = await serve(root);
  try {
    await api('/api/dashboard');
    const base = `/r/${runKey(`${slugFor('post.md')}/v1`)}`;
    const stale = await (await api(`${base}/api/drafts/text`)).json();
    await writeFile(path.join(root, 'post.md'), '# T\n\nnew\n');
    await api('/api/dashboard');
    const fresh = await (await api(`${base}/api/drafts/text`)).json();
    assert.equal(fresh.state.markdown, '# T\n\nnew\n');
    assert.notEqual(fresh.revision, stale.revision);
    const put = await api(`${base}/api/drafts/text`, { method: 'PUT', body: JSON.stringify({ state: { markdown: '# T\n\nold, edited\n', notes: [] }, baseRevision: stale.revision }) });
    assert.equal(put.status, 409);
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('reopen starts the next version from the finished file', async () => {
  const { tmp, root } = await workspace({ 'post.md': '# T\n\none\n' });
  const { api, close } = await serve(root);
  try {
    await api('/api/dashboard');
    const base = `/r/${runKey(`${slugFor('post.md')}/v1`)}`;
    const draft = await (await api(`${base}/api/drafts/text`)).json();
    const early = await api(`${base}/api/drafts/text/reopen`, { method: 'POST', body: '{}' });
    assert.equal(early.status, 409, 'an unfinished version cannot be reopened');
    const put = await api(`${base}/api/drafts/text`, { method: 'PUT', body: JSON.stringify({ state: { markdown: '# T\n\ntwo\n', notes: [] }, baseRevision: draft.revision }) });
    await api(`${base}/api/drafts/text/finish`, { method: 'POST', body: JSON.stringify({ baseRevision: (await put.json()).revision }) });
    const reopened = await api(`${base}/api/drafts/text/reopen`, { method: 'POST', body: '{}' });
    assert.equal(reopened.status, 200);
    const { key } = await reopened.json();
    assert.equal(key, runKey(`${slugFor('post.md')}/v2`));
    const next = await (await api(`/r/${key}/api/drafts/text`)).json();
    assert.equal(next.state.markdown, '# T\n\ntwo\n');
    assert.equal(next.finished, false);
    assert.equal((await api(`${base}/api/drafts/text/reopen`, { method: 'POST', body: '{}' })).status, 409, 'only the latest version reopens');
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('images resolve next to the writer\'s file and never outside the workspace', async () => {
  const { tmp, root } = await workspace({ 'post.md': '# T\n\n![a](pics/a.png)\n' });
  await mkdir(path.join(root, 'pics'));
  await writeFile(path.join(root, 'pics', 'a.png'), PNG);
  await writeFile(path.join(tmp, 'outside.png'), PNG);
  const { api, close } = await serve(root);
  try {
    await api('/api/dashboard');
    const base = `/r/${runKey(`${slugFor('post.md')}/v1`)}`;
    assert.equal((await api(`${base}/api/drafts/text/assets?src=pics/a.png`)).status, 200);
    assert.equal((await api(`${base}/api/drafts/text/assets?src=${encodeURIComponent('../outside.png')}`)).status, 404);
    const up = await api(`${base}/api/drafts/text/assets`, { method: 'POST', body: JSON.stringify({ name: 'b.png', data: PNG.toString('base64') }) });
    assert.equal(up.status, 200);
    const { src } = await up.json();
    await stat(path.join(root, src));
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('pictures inside a dot folder at any depth are not served', async () => {
  const { tmp, root } = await workspace({ 'post.md': '# T\n' });
  await mkdir(path.join(root, 'pics', '.git'), { recursive: true });
  await writeFile(path.join(root, 'pics', '.git', 'a.png'), PNG);
  await writeFile(path.join(root, 'pics', 'b.png'), PNG);
  const { api, close } = await serve(root);
  try {
    await api('/api/dashboard');
    const base = `/r/${runKey(`${slugFor('post.md')}/v1`)}`;
    assert.equal((await api(`${base}/api/drafts/text/assets?src=pics/b.png`)).status, 200);
    assert.equal((await api(`${base}/api/drafts/text/assets?src=${encodeURIComponent('pics/.git/a.png')}`)).status, 404);
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('an upload creates nothing when the article\'s folder became a link out of the workspace', { skip: process.platform === 'win32' }, async () => {
  const { tmp, root } = await workspace({ 'sub/post.md': '# T\n' });
  await mkdir(path.join(tmp, 'outside'));
  const { api, close } = await serve(root);
  try {
    await api('/api/dashboard');
    await rm(path.join(root, 'sub'), { recursive: true });
    await symlink(path.join(tmp, 'outside'), path.join(root, 'sub'));
    const base = `/r/${runKey(`${slugFor('sub/post.md')}/v1`)}`;
    const up = await api(`${base}/api/drafts/text/assets`, { method: 'POST', body: JSON.stringify({ name: 'b.png', data: PNG.toString('base64') }) });
    assert.notEqual(up.status, 200);
    assert.deepEqual(await readdir(path.join(tmp, 'outside')), []);
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('a run whose origin points outside the workspace is refused', async () => {
  const { tmp, root } = await workspace({ 'post.md': '# T\n' });
  await writeFile(path.join(tmp, 'secret.md'), 'secret\n');
  const { api, close } = await serve(root);
  try {
    await api('/api/dashboard');
    const run = path.join(root, '.bragi', 'runs', slugFor('post.md'), 'v1');
    const file = path.join(run, 'editor-targets.json');
    const listing = JSON.parse(await readFile(file, 'utf8'));
    for (const origin of ['../secret.md', '/etc/hosts', '.bragi/runs/x.md']) {
      listing.targets[0].origin = origin;
      await writeFile(file, JSON.stringify(listing));
      const tampered = path.join(root, '.bragi', 'runs', `t${origin.length}`, 'v1');
      await mkdir(tampered, { recursive: true });
      await writeFile(path.join(tampered, 'editor-targets.json'), JSON.stringify(listing));
      await writeFile(path.join(tampered, 'source.md'), '# T\n');
      await api('/api/dashboard');
      const res = await api(`/r/${runKey(`t${origin.length}/v1`)}/api/drafts/text`);
      assert.equal(res.status, 500, `origin ${origin}`);
      assert.match((await res.json()).error, /Unsafe origin|outside/);
    }
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('a server without a plain workspace refuses runs that carry an origin', async () => {
  const { tmp, root } = await workspace({ 'post.md': '# T\n' });
  try {
    await syncWorkspace(root);
    const run = path.join(root, '.bragi', 'runs', slugFor('post.md'), 'v1');
    await assert.rejects(createEditorServer({ run, port: 0, github: null, taskNotesDir: null, distill: null }), /Unexpected origin/);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('originPath refuses each way out of the workspace on its own', async () => {
  const { tmp, root } = await workspace({ 'ok.md': '# T\n', '.bragi/x.md': 'x\n' });
  try {
    await writeFile(path.join(tmp, 'secret.md'), 'secret\n');
    const linked = await trySymlink(path.join(tmp, 'secret.md'), path.join(root, 'link.md'));
    assert.equal(await originPath(root, 'ok.md'), path.join(root, 'ok.md'));
    if (linked) await assert.rejects(originPath(root, 'link.md'), /outside/, 'a symlink out is caught by the real path');
    for (const bad of ['../secret.md', '/etc/hosts', '.bragi/x.md', 'a\0b.md', '']) await assert.rejects(originPath(root, bad), /Unsafe/, bad);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('one unreadable file does not take the list down', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const { tmp, root } = await workspace({ 'a.md': '# A\n', 'b.md': '# B\n' });
  const { chmod } = await import('node:fs/promises');
  try {
    await chmod(path.join(root, 'b.md'), 0o000);
    await syncWorkspace(root);
    assert.deepEqual(await readdir(path.join(root, '.bragi', 'runs')), [slugFor('a.md')]);
  } finally { await chmod(path.join(root, 'b.md'), 0o644); await rm(tmp, { recursive: true, force: true }); }
});

async function finishWith(api, base, markdown) {
  const draft = await (await api(`${base}/api/drafts/text`)).json();
  const put = await api(`${base}/api/drafts/text`, { method: 'PUT', body: JSON.stringify({ state: { markdown, notes: [] }, baseRevision: draft.revision }) });
  return api(`${base}/api/drafts/text/finish`, { method: 'POST', body: JSON.stringify({ baseRevision: (await put.json()).revision }) });
}

test('a finished file put back to the text it started from opens as a new version', async () => {
  const { tmp, root } = await workspace({ 'post.md': '# T\n\nfirst\n' });
  const { api, close } = await serve(root);
  try {
    await api('/api/dashboard');
    assert.equal((await finishWith(api, `/r/${runKey(`${slugFor('post.md')}/v1`)}`, '# T\n\nsecond\n')).status, 200);
    await writeFile(path.join(root, 'post.md'), '# T\n\nfirst\n');
    await api('/api/dashboard');
    assert.deepEqual((await readdir(path.join(root, '.bragi', 'runs', slugFor('post.md')))).sort(), ['v1', 'v2']);
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('reopen returns a key that opens when the workspace was given through a symlink', { skip: process.platform === 'win32' }, async () => {
  const { tmp, root } = await workspace({ 'post.md': '# T\n\none\n' });
  await symlink(root, path.join(tmp, 'alias'));
  const alias = path.join(tmp, 'alias');
  const server = await createEditorServer({ draftsRoot: path.join(alias, '.bragi', 'runs'), ledgerDir: path.join(alias, '.bragi', 'ledger'), plainRoot: alias, port: 0, github: null, taskNotesDir: null, distill: null });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  try {
    await api('/api/dashboard');
    const base = `/r/${runKey(`${slugFor('post.md')}/v1`)}`;
    await finishWith(api, base, '# T\n\ntwo\n');
    const { key } = await (await api(`${base}/api/drafts/text/reopen`, { method: 'POST', body: '{}' })).json();
    assert.equal(key, runKey(`${slugFor('post.md')}/v2`));
    assert.equal((await api(`/r/${key}/api/drafts/text`)).status, 200);
  } finally { await new Promise(r => server.close(r)); await rm(tmp, { recursive: true, force: true }); }
});

test('lists read at the same time create each next version once', async () => {
  const { tmp, root } = await workspace({ 'post.md': '# T\n\nfirst\n' });
  const { api, close } = await serve(root);
  try {
    await api('/api/dashboard');
    await finishWith(api, `/r/${runKey(`${slugFor('post.md')}/v1`)}`, '# T\n\nsecond\n');
    await writeFile(path.join(root, 'post.md'), '# T\n\nthird\n');
    await Promise.all(Array.from({ length: 8 }, () => api('/api/dashboard')));
    assert.deepEqual((await readdir(path.join(root, '.bragi', 'runs', slugFor('post.md')))).sort(), ['v1', 'v2']);
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('a deleted file keeps its draft openable, and finish says the file could not be written', async () => {
  const { tmp, root } = await workspace({ 'post.md': '# T\n\nfirst\n' });
  const { api, close } = await serve(root);
  try {
    await api('/api/dashboard');
    await rm(path.join(root, 'post.md'));
    const base = `/r/${runKey(`${slugFor('post.md')}/v1`)}`;
    assert.equal((await api(`${base}/api/drafts/text`)).status, 200);
    const finish = await finishWith(api, base, '# T\n\nsecond\n');
    assert.equal(finish.status, 200);
    assert.equal((await finish.json()).writeBack.written, false);
    await assert.rejects(readFile(path.join(root, 'post.md')), { code: 'ENOENT' });
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('finish waits for a sync in progress and goes through the same queue', async () => {
  const { tmp, root } = await workspace({ 'post.md': '# T\n\nfirst\n' });
  const { api, close } = await serve(root);
  try {
    await api('/api/dashboard');
    const base = `/r/${runKey(`${slugFor('post.md')}/v1`)}`;
    const draft = await (await api(`${base}/api/drafts/text`)).json();
    const put = await (await api(`${base}/api/drafts/text`, { method: 'PUT', body: JSON.stringify({ state: { markdown: '# T\n\nsecond\n', notes: [] }, baseRevision: draft.revision }) })).json();
    let release;
    const held = serialized(() => new Promise(r => { release = r; }));
    const finish = api(`${base}/api/drafts/text/finish`, { method: 'POST', body: JSON.stringify({ baseRevision: put.revision }) });
    await new Promise(r => setTimeout(r, 300));
    assert.equal(await readFile(path.join(root, 'post.md'), 'utf8'), '# T\n\nfirst\n', 'nothing is written while a sync holds the queue');
    release(); await held;
    const res = await finish;
    assert.equal((await res.json()).writeBack.written, true);
    assert.equal(await readFile(path.join(root, 'post.md'), 'utf8'), '# T\n\nsecond\n');
    await api('/api/dashboard');
    assert.deepEqual(await readdir(path.join(root, '.bragi', 'runs', slugFor('post.md'))), ['v1']);
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('an origin that resolves into .bragi is refused', { skip: process.platform === 'win32' }, async () => {
  const { tmp, root } = await workspace({ 'ok.md': '# ok\n' });
  try {
    await mkdir(path.join(root, '.bragi'), { recursive: true });
    await writeFile(path.join(root, '.bragi', 'x.md'), '# x\n');
    await symlink(path.join(root, '.bragi', 'x.md'), path.join(root, 'in.md'));
    await assert.rejects(originPath(root, 'in.md'), /outside/);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('the list says where each file sits and when it last changed, never an absolute path, and edited once Bragi holds a save', async () => {
  const { tmp, root } = await workspace({ 'top.md': '# Top\n', 'Blog/a.md': '# A\n', 'Agent/Notes/b.md': '# B\n' });
  const { api, close } = await serve(root);
  try {
    const stamp = (rel, iso) => utimes(path.join(root, rel), new Date(iso), new Date(iso));
    await stamp('top.md', '2026-01-01T00:00:00Z');
    await stamp('Blog/a.md', '2026-03-01T00:00:00Z');
    await stamp('Agent/Notes/b.md', '2026-02-01T00:00:00Z');
    const read = async () => Object.fromEntries((await (await api('/api/dashboard')).json()).drafts.map(d => [d.title, d]));
    let by = await read();
    assert.deepEqual(['Top', 'A', 'B'].map(t => by[t].folder), ['', 'Blog', 'Agent/Notes']);
    assert.deepEqual(['Top', 'A', 'B'].map(t => by[t].updatedAt), ['2026-01-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'], 'the writer\'s file, not the snapshot taken at sync');
    assert.deepEqual(['Top', 'A', 'B'].map(t => by[t].edited), [false, false, false]);
    for (const d of Object.values(by)) assert.ok(!d.folder.includes(root) && !path.isAbsolute(d.folder));

    const base = `/r/${runKey(`${slugFor('top.md')}/v1`)}`;
    const draft = await (await api(`${base}/api/drafts/text`)).json();
    const put = await api(`${base}/api/drafts/text`, { method: 'PUT', body: JSON.stringify({ state: { markdown: '# Top\n\nedited\n', notes: [] }, baseRevision: draft.revision }) });
    assert.equal(put.status, 200);
    by = await read();
    assert.equal(by.Top.edited, true);
    assert.ok(Date.parse(by.Top.updatedAt) > Date.parse('2026-03-01T00:00:00Z'), 'a save in Bragi moves the article to the top of the newest-first order');
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('a malformed editedAt never turns the time into NaN: the writer\'s file time still dates the draft', async () => {
  const { tmp, root } = await workspace({ 'a.md': '# A\n' });
  try {
    await utimes(path.join(root, 'a.md'), new Date('2026-05-01T00:00:00Z'), new Date('2026-05-01T00:00:00Z'));
    const draft = { slug: slugFor('a.md'), editorRuns: [{ targets: [{ finished: false, editedAt: 'not a date' }] }] };
    const [placed] = await placeDrafts(root, [draft], ['a.md']);
    assert.equal(placed.updatedAt, '2026-05-01T00:00:00.000Z');
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('plain mode serves Zenn /images/<name> from the article folder and the workspace root images/', async () => {
  const { tmp, root } = await workspace({
    'articles/post.md': '# Zenn\n\n![hero](/images/hero.png)\n',
    'post.md': '# Top\n\n![hero](/images/hero.png)\n',
    'articles/nested/deep.md': '# Deep\n\n![local](/images/local.jpg)\n',
  });
  await mkdir(path.join(root, 'images'), { recursive: true });
  await writeFile(path.join(root, 'images', 'hero.png'), PNG);
  await writeFile(path.join(root, 'images', 'diagram.svg'), SVG);
  await mkdir(path.join(root, 'articles', 'nested', 'images'), { recursive: true });
  await writeFile(path.join(root, 'articles', 'nested', 'images', 'local.jpg'), JPEG);
  const { api, close } = await serve(root);
  try {
    await api('/api/dashboard');
    const get = (rel, src) => api(`/r/${runKey(`${slugFor(rel)}/v1`)}/api/drafts/text/assets?src=${encodeURIComponent(src)}`);
    const zennHero = await get('articles/post.md', '/images/hero.png');
    assert.equal(zennHero.status, 200);
    assert.equal(zennHero.headers.get('content-type'), 'image/png');
    assert.equal(zennHero.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await zennHero.arrayBuffer()), PNG);

    const zennSvg = await get('articles/post.md', '/images/diagram.svg');
    assert.equal(zennSvg.status, 200);
    assert.equal(zennSvg.headers.get('content-type'), 'image/svg+xml');
    assert.match(zennSvg.headers.get('content-security-policy'), /sandbox/);
    assert.deepEqual(Buffer.from(await zennSvg.arrayBuffer()), SVG);

    const topHero = await get('post.md', '/images/hero.png');
    assert.equal(topHero.status, 200);
    assert.deepEqual(Buffer.from(await topHero.arrayBuffer()), PNG);

    const nestedLocal = await get('articles/nested/deep.md', '/images/local.jpg');
    assert.equal(nestedLocal.status, 200);
    assert.equal(nestedLocal.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(Buffer.from(await nestedLocal.arrayBuffer()), JPEG);

    const nestedShared = await get('articles/nested/deep.md', '/images/hero.png');
    assert.equal(nestedShared.status, 200);
    assert.deepEqual(Buffer.from(await nestedShared.arrayBuffer()), PNG);

    assert.equal((await get('articles/post.md', '../images/hero.png')).status, 200);
    assert.equal((await get('articles/post.md', '/images/missing.png')).status, 404);
    await assert.rejects(stat(path.join(root, 'articles', 'images')), { code: 'ENOENT' }, 'reads never create images/');
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('plain mode /images/ rejects symlinks escaping the workspace, dot paths, traversal, backslashes, non-files and fake images', async () => {
  const { tmp, root } = await workspace({ 'articles/post.md': '# Zenn\n' });
  await mkdir(path.join(root, 'images', 'subdir.png'), { recursive: true });
  await writeFile(path.join(root, 'images', 'ok.png'), PNG);
  await writeFile(path.join(root, 'images', '.hidden.png'), PNG);
  await writeFile(path.join(root, 'images', 'fake.png'), '<script>alert(1)</script>');
  await writeFile(path.join(root, 'images', 'note.txt'), 'not an image');
  await mkdir(path.join(root, '.bragi'), { recursive: true });
  await writeFile(path.join(root, '.bragi', 'internal.png'), PNG);
  await writeFile(path.join(tmp, 'outside.png'), PNG);
  await mkdir(path.join(root, 'articles', 'images'), { recursive: true });
  const linked = await trySymlink(path.join(tmp, 'outside.png'), path.join(root, 'images', 'escape.png'));
  if (linked) {
    await symlink(path.join(tmp, 'outside.png'), path.join(root, 'articles', 'images', 'escape-article.png'));
    await symlink(path.join(root, '.bragi', 'internal.png'), path.join(root, 'images', 'into-bragi.png'));
    await symlink(path.join(root, 'images', '.hidden.png'), path.join(root, 'images', 'into-dotfile.png'));
    await symlink(tmp, path.join(root, 'images', 'dirlink'), 'dir');
  }
  const { api, close } = await serve(root);
  try {
    await api('/api/dashboard');
    const get = src => api(`/r/${runKey(`${slugFor('articles/post.md')}/v1`)}/api/drafts/text/assets?src=${encodeURIComponent(src)}`);
    assert.equal((await get('/images/ok.png')).status, 200);
    const bad = [
      '/images/../outside.png',
      '/images/../../outside.png',
      '/images/..%2Foutside.png',
      '/images/a\\b.png',
      '/images\\ok.png',
      '/images/sub/ok.png',
      '/images/.hidden.png',
      '/images/.env',
      '/images/fake.png',
      '/images/note.txt',
      '/images/subdir.png',
      '/images/missing.png',
      '/images/ok.png\0.png',
      '/images/',
      ...(linked ? ['/images/escape.png', '/images/escape-article.png', '/images/into-bragi.png', '/images/into-dotfile.png', '/images/dirlink/outside.png'] : []),
    ];
    for (const src of bad) assert.equal((await get(src)).status, 404, src);
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('titleFor prefers YAML frontmatter title over H1 and filename, handling Zenn, Obsidian, quotes, escapes, CRLF, BOM, and multiline values', () => {
  // Zenn format without body H1
  const zennNoH1 = '---\ntitle: "終電の設計"\nemoji: "🚃"\ntype: "tech"\ntopics: ["rails", "design"]\npublished: false\n---\n\n本文に H1 は書かない。\n';
  assert.equal(titleFor('articles/shuuden-no-sekkei.md', zennNoH1), '終電の設計');

  // Zenn format with inline comment and body H1: frontmatter title wins
  const zennWithH1 = '---\ntitle: "Bragi で記事を直す" # 仮題\nemoji: "📝"\n---\n\n# はじめに\n\n本文です。\n';
  assert.equal(titleFor('articles/bragi-draft.md', zennWithH1), 'Bragi で記事を直す');

  // Obsidian format with and without body H1
  assert.equal(titleFor('notes/kawa-memo.md', '---\ntitle: 河原のメモ\ntags: [daily]\n---\n\n# 別の見出し\n'), '河原のメモ');
  assert.equal(titleFor('notes/book-log.md', '---\ntitle: 読書ノート\ncreated: 2026-12-08\n---\n\n見出しなしの本文。\n'), '読書ノート');

  // Quotes, escapes, and colons in title
  assert.equal(titleFor('a.md', '---\ntitle: "引用 \\"テスト\\" \\\\ パス"\n---\n\n本文\n'), '引用 "テスト" \\ パス');
  assert.equal(titleFor('b.md', "---\ntitle: 'It''s a: colon title'\n---\n\nBody\n"), "It's a: colon title");
  assert.equal(titleFor('c.md', '---\ntitle: "設計: フロントマター入門"\n---\n\n本文\n'), '設計: フロントマター入門');

  // CRLF line endings
  assert.equal(titleFor('crlf.md', '---\r\ntitle: "CRLF タイトル"\r\nemoji: "📝"\r\n---\r\n\r\n本文\r\n'), 'CRLF タイトル');

  // UTF-8 BOM (both frontmatter and plain H1)
  assert.equal(titleFor('bom-fm.md', '\uFEFF---\ntitle: "BOM 記事"\n---\n\n本文\n'), 'BOM 記事');
  assert.equal(titleFor('bom-h1.md', '\uFEFF# BOM 見出し\n\n本文\n'), 'BOM 見出し');

  // Multiline block scalars (literal and folded)
  assert.equal(titleFor('lit.md', '---\ntitle: |\n  一行目\n  二行目\n---\n\n本文\n'), '一行目 二行目');
  assert.equal(titleFor('fold.md', '---\ntitle: >-\n  First line\n  second line\n---\n\nBody\n'), 'First line second line');

  // Closing delimiter at EOF without trailing newline
  assert.equal(titleFor('eof.md', '---\ntitle: EOF タイトル\n---'), 'EOF タイトル');

  // Scalar alias
  assert.equal(titleFor('alias.md', '---\nbase: &b "共有タイトル"\ntitle: *b\n---\n\n本文\n'), '共有タイトル');

  // H1 only and filename fallback (no frontmatter or frontmatter without title)
  assert.equal(titleFor('plain-slug.md', '# 素の見出し\n\n本文\n'), '素の見出し');
  assert.equal(titleFor('no-title.md', '---\ntags: [a]\n---\n\n# 本文見出し\n'), '本文見出し');
  assert.equal(titleFor('empty-fm.md', '---\n---\n# 空フロントの後\n'), '空フロントの後');
  assert.equal(titleFor('dir/fallback-slug.md', '見出しもフロントマターもない本文。\n'), 'fallback-slug');
  assert.equal(titleFor('dir/fm-no-h1.md', '---\ntags: [a]\n---\n\n本文だけ。\n'), 'fm-no-h1');
});

test('titleFor safely falls back to H1 then filename for empty, non-string, or broken YAML frontmatter titles', () => {
  const skippedFronts = [
    '---\ntitle: ""\n---\n',
    '---\ntitle: "   \\t  "\n---\n',
    '---\ntitle:\n---\n',
    '---\ntitle: null\n---\n',
    '---\ntitle: ~\n---\n',
    '---\ntitle: [a, b]\n---\n',
    '---\ntitle:\n  ja: 題名\n---\n',
    '---\ntitle: true\n---\n',
    '---\ntitle: false\n---\n',
    '---\ntitle: 123\n---\n',
    '---\ntitle: "unterminated\ntags: [a, b\n---\n',
    '---\ntitle: one\ntitle: two\n---\n',
    '---\n- item1\n- item2\n---\n',
  ];
  for (const front of skippedFronts) {
    assert.equal(titleFor('articles/sample-slug.md', `${front}\n# フォールバック見出し\n\n本文\n`), 'フォールバック見出し', front);
    assert.equal(titleFor('articles/sample-slug.md', `${front}\n本文だけ。\n`), 'sample-slug', front);
  }
});

test('dashboard and editor target API expose frontmatter title instead of filename slug for Zenn and Obsidian drafts', async () => {
  const { tmp, root } = await workspace({
    'articles/shuuden-no-sekkei.md': '---\ntitle: "終電の設計"\nemoji: "🚃"\ntype: "tech"\ntopics: ["design"]\npublished: false\n---\n\n本文に H1 はない。\n',
    'notes/kawa-memo.md': '---\ntitle: 川沿いのメモ\ntags: [essay]\n---\n\n# 別の見出し\n\n本文。\n',
  });
  const { api, close } = await serve(root);
  try {
    const dash = await (await api('/api/dashboard')).json();
    const bySlug = Object.fromEntries(dash.drafts.map(d => [d.slug, d]));
    assert.equal(bySlug[slugFor('articles/shuuden-no-sekkei.md')].title, '終電の設計');
    assert.equal(bySlug[slugFor('notes/kawa-memo.md')].title, '川沿いのメモ');

    const zennKey = runKey(`${slugFor('articles/shuuden-no-sekkei.md')}/v1`);
    const zennDraft = await (await api(`/r/${zennKey}/api/drafts/text`)).json();
    assert.equal(zennDraft.target.title, '終電の設計');
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});

test('starting the server and reading the list copy each file once; a run opened straight away waits for that copy', async () => {
  const { tmp, root } = await workspace({ 'a.md': '# A\n', 'sub/b.md': '# B\n' });
  const { promises } = await import('node:fs');
  const original = promises.readFile;
  const reads = new Map();
  promises.readFile = function (file, ...rest) {
    if (typeof file === 'string' && file.startsWith(root + path.sep) && !file.includes(`${path.sep}.bragi${path.sep}`)) reads.set(file, (reads.get(file) ?? 0) + 1);
    return original.call(this, file, ...rest);
  };
  try {
    const t = await serve(root);
    try {
      assert.equal((await t.api(`/r/${runKey(`${slugFor('a.md')}/v1`)}/api/targets`)).status, 200, 'the run opens before the list is read');
      const body = await (await t.api('/api/dashboard')).json();
      assert.deepEqual(body.drafts.map(d => d.file).sort(), ['a.md', 'b.md']);
      assert.equal(typeof body.signature, 'string');
      assert.deepEqual([...reads.values()], [1, 1], 'each file is read once by the startup copy and the first list together');
      await writeFile(path.join(root, 'a.md'), '# A again\n');
      const next = await (await t.api('/api/dashboard')).json();
      assert.notEqual(next.signature, body.signature, 'a later list syncs again');
      assert.equal(next.drafts.find(d => d.file === 'a.md').title, 'A again');
    } finally { await t.close(); }
  } finally { promises.readFile = original; await rm(tmp, { recursive: true, force: true }); }
});

test('a run that is already on disk waits for the startup copy, so it never opens or keeps the copy from the last session', async () => {
  const { tmp, root } = await workspace({ 'a.md': '# Last session\n' });
  await syncWorkspace(root);
  await writeFile(path.join(root, 'a.md'), '# This session\n');
  const { promises } = await import('node:fs');
  const original = promises.readFile;
  let release;
  const held = new Promise(resolve => { release = resolve; });
  promises.readFile = async function (file, ...rest) {
    if (file === path.join(root, 'a.md')) await held;
    return original.call(this, file, ...rest);
  };
  try {
    const t = await serve(root);
    try {
      const key = runKey(`${slugFor('a.md')}/v1`);
      const opened = t.api(`/r/${key}/api/drafts/text`).then(r => r.json());
      await new Promise(resolve => setTimeout(resolve, 100));
      release();
      assert.equal((await opened).target.title, 'This session', 'the run opened during the copy shows the copy');
      assert.equal((await (await t.api(`/r/${key}/api/drafts/text`)).json()).target.title, 'This session', 'and nothing older was kept');
    } finally { release(); await t.close(); }
  } finally { promises.readFile = original; await rm(tmp, { recursive: true, force: true }); }
});

test('a run key is opened only in its one spelling', async () => {
  const { tmp, root } = await workspace({ 'a.md': '# A\n' });
  const t = await serve(root);
  try {
    const key = (await (await t.api('/api/dashboard')).json()).drafts[0].editorRuns[0].key;
    assert.equal((await t.api(`/r/${key}/api/targets`)).status, 200);
    // The same bytes, spelled with other unused trailing bits: it decodes to the same folder but is not that run's key.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const others = [...alphabet].map(c => key.slice(0, -1) + c).filter(k => k !== key && Buffer.from(k, 'base64url').equals(Buffer.from(key, 'base64url')));
    assert.ok(others.length > 0, 'the key has another spelling');
    for (const other of others) assert.equal((await t.api(`/r/${other}/api/targets`)).status, 404, other);
    // Keys that decode to nothing, or to bytes that are not text, are not keys either.
    for (const bad of ['A', 'AA', '_w', '__8']) assert.equal((await t.api(`/r/${bad}/api/targets`)).status, 404, bad);
  } finally { await t.close(); await rm(tmp, { recursive: true, force: true }); }
});

test('a sync reads several files at once, never more than its bound, and leaves the same runs in the same order', async () => {
  const names = Array.from({ length: 120 }, (_, i) => `d${String(i % 7)}/f${String(i).padStart(3, '0')}.md`);
  const { tmp, root } = await workspace(Object.fromEntries(names.map((n, i) => [n, `# ${i}\n\nbody ${i}\n`])));
  const { promises } = await import('node:fs');
  const original = promises.readFile;
  let inFlight = 0, most = 0;
  promises.readFile = async function (file, ...rest) {
    const mine = typeof file === 'string' && file.startsWith(root + path.sep) && file.endsWith('.md') && !file.includes(`${path.sep}.bragi${path.sep}`);
    if (mine) { inFlight++; most = Math.max(most, inFlight); await new Promise(resolve => setImmediate(resolve)); }
    try { return await original.call(this, file, ...rest); } finally { if (mine) inFlight--; }
  };
  try {
    const listing = await syncWorkspace(root);
    assert.deepEqual(listing.files, [...names].sort());
    assert.ok(most > 1, `files were read one at a time (${most})`);
    assert.ok(most <= 16, `${most} files were read at once`);
    for (const name of names) {
      const target = JSON.parse(await readFile(path.join(root, '.bragi', 'runs', slugFor(name), 'v1', 'editor-targets.json'), 'utf8')).targets[0];
      assert.equal(target.origin, name);
    }
  } finally { promises.readFile = original; await rm(tmp, { recursive: true, force: true }); }
});

test('a sync that meets a file it cannot copy stops with that error after every earlier file is copied', async () => {
  const names = Array.from({ length: 40 }, (_, i) => `f${String(i).padStart(2, '0')}.md`);
  const { tmp, root } = await workspace(Object.fromEntries(names.map(n => [n, `# ${n}\n`])));
  try {
    await mkdir(path.join(root, '.bragi', 'runs'), { recursive: true });
    await writeFile(path.join(root, '.bragi', 'runs', slugFor('f20.md')), 'not a folder');
    await writeFile(path.join(root, '.bragi', 'runs', slugFor('f22.md')), 'not a folder either');
    await assert.rejects(syncWorkspace(root), e => ['EEXIST', 'ENOTDIR'].includes(e.code) && String(e.path).includes(slugFor('f20.md')));
    for (const name of names.slice(0, 20)) await stat(path.join(root, '.bragi', 'runs', slugFor(name), 'v1', 'source.md'));
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('write-back status persists across reload for finished plain-folder drafts (C5)', async () => {
  const { tmp, root } = await workspace({ 'ok.md': '# OK\n\nBefore.\n', 'conflict.md': '# Conflict\n\nBefore.\n' });
  const { api, close } = await serve(root);
  try {
    await api('/api/dashboard');
    const okBase = `/r/${runKey(`${slugFor('ok.md')}/v1`)}`;
    const okRes = await finishWith(api, okBase, '# OK\n\nAfter.\n');
    assert.equal(okRes.status, 200);
    const okFinished = await okRes.json();
    assert.equal(okFinished.writeBack?.written, true);

    // Reloading the finished draft must retain writeBack.written === true.
    const okReloaded = await (await api(`${okBase}/api/drafts/text`)).json();
    assert.equal(okReloaded.finished, true);
    assert.equal(okReloaded.writeBack?.written, true);

    // When write-back fails (external change), reload must retain writeBack.written === false.
    const conflictBase = `/r/${runKey(`${slugFor('conflict.md')}/v1`)}`;
    const draft = await (await api(`${conflictBase}/api/drafts/text`)).json();
    const put = await api(`${conflictBase}/api/drafts/text`, { method: 'PUT', body: JSON.stringify({ state: { markdown: '# Conflict\n\nAuthor.\n', notes: [] }, baseRevision: draft.revision }) });
    const rev = (await put.json()).revision;
    await writeFile(path.join(root, 'conflict.md'), '# Conflict\n\nExternal.\n');
    const badRes = await api(`${conflictBase}/api/drafts/text/finish`, { method: 'POST', body: JSON.stringify({ baseRevision: rev }) });
    assert.equal(badRes.status, 200);
    const badFinished = await badRes.json();
    assert.equal(badFinished.writeBack?.written, false);
    assert.equal(badFinished.writeBack?.reason, 'changed');

    const badReloaded = await (await api(`${conflictBase}/api/drafts/text`)).json();
    assert.equal(badReloaded.finished, true);
    assert.equal(badReloaded.writeBack?.written, false);
    assert.equal(badReloaded.writeBack?.reason, 'changed');
  } finally { await close(); await rm(tmp, { recursive: true, force: true }); }
});
