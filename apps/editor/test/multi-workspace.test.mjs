// Recent places: the writer goes between an Obsidian vault, GitHub clones and folders with one press. What must hold:
//   - the list is newest first, one entry per folder, five at most, and a settings file from before the list still works,
//   - the page is told names and kinds only, never where a folder is on this machine,
//   - a place that is gone or no longer usable is refused with its reason, and nothing changes,
//   - taking a place off the list touches the settings file and nothing else,
//   - a server that is not the desktop app has none of this.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadSettings } from '@wle/core';
import { createEditorServer } from '../server.mjs';
import { workspaceId } from '../workspaces.mjs';
import { testSecrets } from './fixtures/secret-store.mjs';

const CLAUDE = process.platform === 'win32' ? 'claude.cmd' : 'claude';
const posixOnly = process.platform === 'win32' || process.getuid?.() === 0;
const exists = file => stat(file).then(() => true, () => false);
const gitEnv = home => ({ ...process.env, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' });
const folderScope = { kind: 'folder', folders: [''] };

async function serve({ saved } = {}) {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-recent-')));
  const bin = path.join(tmp, 'bin'), home = path.join(tmp, 'home'), configFile = path.join(tmp, 'config', 'bragi.config.json');
  await mkdir(bin);
  await mkdir(home);
  await writeFile(path.join(bin, CLAUDE), '#!/bin/sh\n');
  await chmod(path.join(bin, CLAUDE), 0o755);
  const env = { PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const make = async (name, title = name) => {
    const dir = path.join(home, name);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, `${title}.md`), `# ${title}\n\n${title} の本文。\n`);
    return dir;
  };
  const oldPath = process.env.PATH;
  process.env.PATH = env.PATH;
  const setup = { configFile, home, env, secrets: testSecrets(), lookup: { home, systemDirs: [] } };
  let server;
  const start = async (options = {}) => {
    server = await createEditorServer({ port: 0, github: null, taskNotesDir: null, distill: null, setup, ...options });
  };
  if (saved) {
    const options = await saved({ make, configFile, home });
    await start(options);
  } else await start();
  const send = async (url, body) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const r = await fetch(origin + url, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, text, body: JSON.parse(text) };
  };
  const config = async () => JSON.parse(await readFile(configFile, 'utf8'));
  const titles = async () => (await send('/api/dashboard')).body.drafts.map(d => d.title).sort();
  const list = async () => (await send('/api/workspaces')).body.workspaces;
  const open = async (folder, scope = folderScope) => {
    const r = await send('/api/setup/location', { folder, scope });
    assert.equal(r.status, 200, r.text);
  };
  const close = async () => { process.env.PATH = oldPath; delete process.env.BRAGI_AGENT; delete process.env.BRAGI_CLAUDE_BIN; await new Promise(r => server.close(r)); await rm(tmp, { recursive: true, force: true }); };
  return { tmp, home, configFile, env, make, send, config, titles, list, open, close };
}

const setUp = async (s, folder, scope = folderScope) => assert.equal((await s.send('/api/setup', { folder, scope, agent: 'claude' })).status, 200);

// Every file of a folder with its bytes.
async function snapshot(root) {
  const out = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    out[path.relative(root, file)] = createHash('sha256').update(await readFile(file)).digest('hex');
  }
  return out;
}

test('every opened place is remembered newest first, once each, five at most, and the page never learns a path', async () => {
  const s = await serve();
  try {
    const places = [];
    for (const name of ['p1', 'p2', 'p3', 'p4', 'p5', 'p6']) places.push(await s.make(name));
    await setUp(s, places[0]);
    assert.deepEqual((await s.list()).map(w => [w.name, w.current]), [['p1', true]]);
    for (const place of places.slice(1)) await s.open(place);
    assert.deepEqual((await s.list()).map(w => w.name), ['p6', 'p5', 'p4', 'p3', 'p2']);
    await s.open(places[2]);
    assert.deepEqual((await s.list()).map(w => w.name), ['p3', 'p6', 'p5', 'p4', 'p2'], 'opening one again moves it up, without a second entry');

    const saved = await s.config();
    assert.deepEqual(saved.recentWorkspaces.map(e => e.vault), [places[2], places[5], places[4], places[3], places[1]]);
    assert.deepEqual(Object.keys(saved.recentWorkspaces[0]).sort(), ['git', 'id', 'kind', 'lastOpenedAt', 'name', 'scope', 'vault']);
    assert.equal(saved.recentWorkspaces[0].id, workspaceId(places[2]));
    assert.match(saved.recentWorkspaces[0].id, /^ws_[0-9a-f]{8}$/);
    assert.ok(!Number.isNaN(Date.parse(saved.recentWorkspaces[0].lastOpenedAt)));

    const answer = await s.send('/api/workspaces');
    assert.deepEqual(Object.keys(answer.body.workspaces[1]).sort(), ['available', 'current', 'folderCount', 'id', 'kind', 'name']);
    const switched = await s.send('/api/workspaces/switch', { id: workspaceId(places[5]) });
    const removed = await s.send('/api/workspaces/remove', { id: workspaceId(places[4]) });
    for (const r of [answer, switched, removed]) {
      assert.equal(r.status, 200, r.text);
      assert.ok(!r.text.includes(s.tmp) && !r.text.includes(JSON.stringify(s.tmp).slice(1, -1)), `a path in ${r.text}`);
    }
  } finally { await s.close(); }
});

test('one press goes between an Obsidian vault and a GitHub clone, with each one\'s range, git setting and ledger', async () => {
  const s = await serve();
  try {
    const vault = await s.make('vault', 'ノートの記事');
    await mkdir(path.join(vault, '.obsidian'));
    const repo = await s.make('repo', 'リポの記事');
    execFileSync('git', ['init', '-q', '-b', 'main', repo], { env: gitEnv(s.tmp) });
    await setUp(s, vault, { kind: 'obsidian', folders: [''] });
    await s.open(repo, { kind: 'github', folders: [''] });
    const [, back] = await s.list();
    assert.deepEqual([back.name, back.kind, back.folderCount, back.current, back.available], ['vault', 'obsidian', 1, false, true]);

    assert.equal((await s.send('/api/workspaces/switch', { id: back.id })).status, 200);
    assert.deepEqual(await s.titles(), ['ノートの記事']);
    let saved = await s.config();
    assert.deepEqual([saved.vault, saved.scope.kind, 'git' in saved, saved.agent], [vault, 'obsidian', false, 'claude']);
    assert.equal((await s.send('/api/dashboard')).body.scope.git, null, 'a folder outside git says nothing about git');

    assert.equal((await s.send('/api/workspaces/switch', { id: workspaceId(repo) })).status, 200);
    assert.deepEqual(await s.titles(), ['リポの記事']);
    saved = await s.config();
    assert.deepEqual([saved.vault, saved.scope.kind, saved.git], [repo, 'github', { commit: true }]);
    assert.deepEqual((await s.send('/api/dashboard')).body.scope.git, { branch: 'main', detached: false, ahead: null, hasUpstream: false });
    // The MCP server reads this same file on every call: it follows the switch and accepts the list in it.
    const read = loadSettings({ BRAGI_CONFIG: s.configFile });
    assert.deepEqual([read.vault, read.ledgerDir], [repo, path.join(repo, '.bragi', 'ledger')]);

    const before = await readFile(s.configFile);
    assert.equal((await s.send('/api/workspaces/switch', { id: workspaceId(repo) })).status, 200);
    assert.deepEqual(await readFile(s.configFile), before, 'switching to the open place does nothing');
  } finally { await s.close(); }
});

test('a place that is gone or unusable is refused with its reason, and nothing changes', async () => {
  const s = await serve();
  try {
    const gone = await s.make('gone'), file = await s.make('file'), repo = await s.make('repo'), locked = await s.make('locked'), here = await s.make('here');
    execFileSync('git', ['init', '-q', repo], { env: gitEnv(s.tmp) });
    await setUp(s, gone);
    await s.open(file);
    await s.open(repo, { kind: 'github', folders: [''] });
    await s.open(locked);
    await s.open(here);
    await rename(gone, `${gone}-moved`);
    await rm(file, { recursive: true });
    await writeFile(file, 'now a file');
    await rm(path.join(repo, '.git'), { recursive: true });
    const before = await readFile(s.configFile);
    assert.deepEqual((await s.list()).map(w => [w.name, w.available]), [['here', true], ['locked', true], ['repo', true], ['file', false], ['gone', false]]);

    const refused = async (folder, code) => {
      const r = await s.send('/api/workspaces/switch', { id: workspaceId(folder) });
      assert.deepEqual([r.status, r.body.code], [400, code], r.text);
      assert.ok(!r.text.includes(s.tmp), `a path in ${r.text}`);
    };
    await refused(gone, 'missing');
    await refused(file, 'missing');
    await refused(repo, 'notRepo');
    if (!posixOnly) {
      await chmod(locked, 0o555);
      try { await refused(locked, 'readOnly'); } finally { await chmod(locked, 0o755); }
    }
    for (const id of ['ws_00000000', here, undefined]) {
      const r = await s.send('/api/workspaces/switch', { id });
      assert.deepEqual([r.status, r.body.code], [404, 'unknownWorkspace'], r.text);
    }
    assert.deepEqual(await readFile(s.configFile), before);
    assert.equal(await exists(gone), false, 'a missing folder is not made again');
    assert.deepEqual(await s.titles(), ['here']);
  } finally { await s.close(); }
});

test('going back to a place that was emptied leaves it empty: no sample is written into it', async () => {
  const s = await serve();
  try {
    const a = await s.make('a'), b = await s.make('b');
    await setUp(s, a, null);
    await s.open(b);
    await rm(path.join(a, 'a.md'));
    assert.equal((await s.send('/api/workspaces/switch', { id: workspaceId(a) })).status, 200);
    assert.deepEqual((await readdir(a)).filter(n => n.endsWith('.md')), []);
  } finally { await s.close(); }
});

test('taking a place off the list changes the list only: its files and .bragi stay, and the open place cannot be taken off', async () => {
  const s = await serve();
  try {
    const a = await s.make('a'), b = await s.make('b');
    await setUp(s, a);
    await s.open(b);
    const kept = await snapshot(a);
    assert.ok(await exists(path.join(a, '.bragi')));
    const r = await s.send('/api/workspaces/remove', { id: workspaceId(a) });
    assert.deepEqual(r.body.workspaces.map(w => w.name), ['b']);
    assert.deepEqual(await snapshot(a), kept);
    assert.ok(await exists(path.join(a, '.bragi', 'runs')));
    assert.deepEqual((await s.config()).recentWorkspaces.map(e => e.name), ['b']);
    const current = await s.send('/api/workspaces/remove', { id: workspaceId(b) });
    assert.deepEqual([current.status, current.body.code], [409, 'currentWorkspace']);
    assert.equal((await s.send('/api/workspaces/remove', { id: workspaceId(a) })).status, 404);
  } finally { await s.close(); }
});

test('changing the range updates the remembered entry instead of adding one', async () => {
  const s = await serve();
  try {
    const a = await s.make('a'), b = await s.make('b');
    await mkdir(path.join(a, 'posts'));
    await writeFile(path.join(a, 'posts', 'x.md'), '# x\n');
    await setUp(s, b);
    await s.open(a);
    assert.equal((await s.send('/api/setup/scope', { scope: { kind: 'folder', folders: ['', 'posts'] } })).status, 200);
    assert.deepEqual((await s.list()).map(w => [w.name, w.folderCount]), [['a', 2], ['b', 1]]);
    await s.send('/api/workspaces/switch', { id: workspaceId(b) });
    await s.send('/api/workspaces/switch', { id: workspaceId(a) });
    assert.deepEqual((await s.config()).scope.folders, ['', 'posts']);
  } finally { await s.close(); }
});

test('a settings file from before the list: the open place is its one entry, and damaged entries are skipped', async () => {
  let a, b;
  const s = await serve({
    saved: async ({ make, configFile }) => {
      a = await make('a');
      b = await make('b');
      await mkdir(path.dirname(configFile), { recursive: true });
      await writeFile(configFile, JSON.stringify({ layout: 'plain', vault: a, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', agent: 'claude' }));
      return { draftsRoot: path.join(a, '.bragi', 'runs'), ledgerDir: path.join(a, '.bragi', 'ledger'), plainRoot: a };
    },
  });
  try {
    assert.deepEqual((await s.list()).map(w => [w.name, w.kind, w.folderCount, w.current]), [['a', 'folder', 0, true]]);
    await s.open(b);
    assert.deepEqual((await s.list()).map(w => w.name), ['b', 'a'], 'the place left is remembered');
    assert.equal((await s.send('/api/workspaces/switch', { id: workspaceId(a) })).status, 200);
    assert.equal('scope' in (await s.config()), false, 'a place with no range comes back with none');

    const saved = await s.config();
    await writeFile(s.configFile, JSON.stringify({ ...saved, recentWorkspaces: [null, 7, { vault: 'relative' }, { name: 'no folder' }, ...saved.recentWorkspaces] }));
    assert.doesNotThrow(() => loadSettings({ BRAGI_CONFIG: s.configFile }));
    assert.deepEqual((await s.list()).map(w => w.name), ['a', 'b']);
  } finally { await s.close(); }
});

test('only the desktop app with a place open has recent places: a server (CMS) answers 404, first launch asks for setup', async () => {
  const s = await serve();
  try {
    assert.equal((await s.send('/api/workspaces')).status, 409);
  } finally { await s.close(); }
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-recent-cms-')));
  try {
    for (const options of [{ draftsRoot: path.join(tmp, 'drafts') }, { draftsRoot: path.join(tmp, '.bragi', 'runs'), plainRoot: tmp }]) {
      const server = await createEditorServer({ ledgerDir: null, port: 0, github: null, taskNotesDir: null, distill: null, ...options });
      const origin = `http://127.0.0.1:${server.address().port}`;
      try {
        assert.equal((await fetch(`${origin}/api/workspaces`)).status, 404);
        for (const route of ['switch', 'remove']) {
          const r = await fetch(`${origin}/api/workspaces/${route}`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ id: workspaceId(tmp) }) });
          assert.equal(r.status, 404);
        }
      } finally { await new Promise(r => server.close(r)); }
    }
  } finally { await rm(tmp, { recursive: true, force: true }); }
});
