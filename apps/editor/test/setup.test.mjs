import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile, chmod } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyLocation, applySetup, findClaude, SAMPLE } from '../setup.mjs';
import ja from '../src/locales/ja.ts';
import en from '../src/locales/en.ts';
import { createEditorServer } from '../server.mjs';

// What findClaude looks for: Windows installs a .cmd shim, elsewhere an executable named claude.
const CLAUDE = process.platform === 'win32' ? 'claude.cmd' : 'claude';

async function scratch() {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-setup-')));
  const bin = path.join(tmp, 'bin');
  await mkdir(bin);
  await writeFile(path.join(bin, CLAUDE), '#!/bin/sh\n');
  await chmod(path.join(bin, CLAUDE), 0o755);
  return { tmp, env: { PATH: bin } };
}

test('setup writes the settings, the .bragi folders and one sample in an empty folder only', async () => {
  const { tmp, env } = await scratch();
  try {
    const empty = path.join(tmp, 'empty'), full = path.join(tmp, 'full');
    await mkdir(empty); await mkdir(full);
    await writeFile(path.join(full, 'mine.md'), '# mine\n');
    const configFile = path.join(tmp, 'config', 'bragi.config.json');
    const first = await applySetup({ configFile, folder: empty, agent: 'claude', lang: 'en', env });
    assert.equal(first.sample, 'Welcome to Bragi.md');
    assert.equal(first.samples.length, 2);
    const { recentWorkspaces, ...settings } = JSON.parse(await readFile(configFile, 'utf8'));
    assert.deepEqual(recentWorkspaces.map(w => w.vault), [empty]);
    assert.deepEqual(settings, { layout: 'plain', vault: empty, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', agent: 'claude', claudeBin: path.join(tmp, 'bin', CLAUDE), lang: 'en' });
    assert.deepEqual((await readdir(path.join(empty, '.bragi'))).sort(), ['ledger', 'proposals', 'runs']);
    const second = await applySetup({ configFile, folder: full, agent: 'claude', env });
    assert.equal(second.sample, null);
    assert.deepEqual((await readdir(full)).sort(), ['.bragi', 'mine.md']);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('setup refuses the home folder, a missing folder, a relative path and a missing agent', async () => {
  const { tmp, env } = await scratch();
  const configFile = path.join(tmp, 'bragi.config.json');
  try {
    const reject = (args, code) => assert.rejects(applySetup({ configFile, env, agent: 'claude', ...args }), e => e.code === code);
    await reject({ folder: os.homedir() }, 'tooBroad');
    await reject({ folder: '/' }, 'tooBroad');
    await reject({ folder: path.join(tmp, 'nope') }, 'missing');
    await reject({ folder: 'relative/notes' }, 'folder');
    await reject({ folder: tmp, env: { PATH: '' }, lookup: { home: tmp, systemDirs: [] } }, 'noClaude');
    await reject({ folder: tmp, agent: 'gpt' }, 'agent');
    await assert.rejects(readFile(configFile), { code: 'ENOENT' });
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('findClaude looks on PATH and in the usual install places a Finder-launched app does not have on PATH', async () => {
  const { tmp, env } = await scratch();
  try {
    assert.equal(await findClaude({ env, home: tmp }), path.join(tmp, 'bin', CLAUDE));
    await mkdir(path.join(tmp, '.local', 'bin'), { recursive: true });
    await writeFile(path.join(tmp, '.local', 'bin', CLAUDE), '#!/bin/sh\n');
    await chmod(path.join(tmp, '.local', 'bin', CLAUDE), 0o755);
    assert.equal(await findClaude({ env: { PATH: '' }, home: tmp, systemDirs: [] }), path.join(tmp, '.local', 'bin', CLAUDE));
    assert.equal(await findClaude({ env: { PATH: '' }, home: path.join(tmp, 'none'), systemDirs: [] }), null);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('two setup requests at once: one sets up, the other is refused', async () => {
  const { tmp, env } = await scratch();
  const folder = path.join(tmp, 'notes');
  await mkdir(folder);
  const oldPath = process.env.PATH;
  process.env.PATH = env.PATH;
  const server = await createEditorServer({ port: 0, github: null, taskNotesDir: null, distill: null, setup: { configFile: path.join(tmp, 'bragi.config.json') } });
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const post = () => fetch(`${origin}/api/setup`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ folder, agent: 'claude' }) });
    assert.equal((await fetch(`${origin}/r/abc/api/drafts/x`)).status, 409, 'run APIs wait for setup too');
    const statuses = (await Promise.all([post(), post()])).map(r => r.status).sort();
    assert.deepEqual(statuses, [200, 409]);
    assert.deepEqual((await readdir(folder)).filter(n => n.endsWith('.md')).length, 2);
  } finally { process.env.PATH = oldPath; delete process.env.BRAGI_AGENT; delete process.env.BRAGI_CLAUDE_BIN; await new Promise(r => server.close(r)); await rm(tmp, { recursive: true, force: true }); }
});

test('the agent chosen on the setup screen replaces one set in the environment', async () => {
  const { tmp, env } = await scratch();
  try {
    await mkdir(path.join(tmp, 'notes'));
    env.BRAGI_AGENT = 'hermes';
    env.BRAGI_CLAUDE_BIN = '/old/claude';
    await applySetup({ configFile: path.join(tmp, 'c.json'), folder: path.join(tmp, 'notes'), agent: 'claude', env });
    assert.equal(env.BRAGI_AGENT, 'claude');
    assert.equal(env.BRAGI_CLAUDE_BIN, path.join(tmp, 'bin', CLAUDE));
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

// ---- the first-launch flow by integration (Obsidian / GitHub / folder / sample) ----
import { execFileSync } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { inspectFolder, previewScope, applyScope } from '../setup.mjs';
import { makeVault, VAULT_FILES } from './fixtures/vault.mjs';
import { NARROW_FROM as MAX_FILES } from '../scope.mjs';

// The scratch env has only the fake claude on PATH; the GitHub cases also need the real git.
const withGit = env => ({ ...env, PATH: `${env.PATH}${path.delimiter}${process.env.PATH}` });
const gitEnv = tmp => ({ ...process.env, HOME: tmp, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' });
const exists = file => stat(file).then(() => true, () => false);

async function home() {
  const { tmp, env } = await scratch();
  const home = path.join(tmp, 'home');
  await mkdir(home);
  return { tmp, env, home, vault: path.join(home, 'vault'), configFile: path.join(tmp, 'config', 'bragi.config.json') };
}

test('inspecting a folder reads it and writes nothing', async () => {
  const { tmp, home: h, vault } = await home();
  try {
    await makeVault(vault);
    const before = (await readdir(vault)).sort();
    const found = await inspectFolder(vault, { home: h });
    assert.equal(found.root, vault);
    assert.equal(found.name, 'vault');
    assert.equal(found.obsidian, true);
    assert.equal(found.total, 13);
    assert.equal(found.over, false);
    assert.deepEqual(found.obsidianFolders, { template: 'Templates', daily: 'Daily' });
    assert.deepEqual(found.suggested, { obsidian: ['Drafts', 'Notes/Books'], github: ['Daily'], folder: ['', 'Daily', 'Drafts', 'Notes/Books', 'Templates'] });
    assert.deepEqual(found.top.map(t => [t.path, t.sub]), [['Daily', 5], ['Drafts', 2], ['Notes', 3], ['Templates', 2]]);
    assert.equal(found.preview.length, 5);
    assert.deepEqual(found.preview[0], { path: 'Daily/2026-12-01.md', title: '2026-12-01' });
    assert.equal(found.git.repo, false);
    assert.deepEqual((await readdir(vault)).sort(), before, 'no .bragi, no sample: nothing was written');
    await assert.rejects(inspectFolder(h, { home: h }), { code: 'tooBroad' });
    await assert.rejects(inspectFolder(path.join(h, 'nope'), { home: h }), { code: 'missing' });
    await assert.rejects(inspectFolder('relative', { home: h }), { code: 'folder' });
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('inspecting a folder with more than 500 files says so and offers its subfolders to narrow to', async () => {
  const { tmp, home: h, vault } = await home();
  try {
    for (let i = 0; i < MAX_FILES + 5; i++) { await mkdir(path.join(vault, i < 300 ? 'a' : 'b'), { recursive: true }); await writeFile(path.join(vault, i < 300 ? 'a' : 'b', `n${i}.md`), `# n${i}\n`); }
    const found = await inspectFolder(vault, { home: h });
    assert.equal(found.over, true);
    assert.equal(found.total, MAX_FILES + 5);
    assert.deepEqual(found.top.map(t => [t.path, t.sub]), [['a', 300], ['b', 205]]);
    assert.equal(found.preview.length, 5);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('previewing a range counts what the list would hold, with the front matter condition, and writes nothing', async () => {
  const { tmp, home: h, vault } = await home();
  try {
    await makeVault(vault, { files: { 'Drafts/a.md': '---\nstatus: draft\n---\n# 改札の前\n', 'Drafts/b.md': '# b\n', 'Notes/c.md': '---\nstatus: draft\n---\n# c\n' } });
    const wide = await previewScope(vault, { kind: 'obsidian', folders: ['Drafts', 'Notes'] }, { home: h });
    assert.deepEqual([wide.count, wide.titles, wide.limits.files], [3, ['改札の前', 'b', 'c'], false]);
    const narrow = await previewScope(vault, { kind: 'obsidian', folders: ['Drafts', 'Notes'], frontmatter: { key: 'status', value: 'draft' } }, { home: h });
    assert.equal(narrow.count, 2);
    assert.equal((await previewScope(vault, { kind: 'obsidian', folders: [] }, { home: h })).count, 0, 'nothing chosen is a count of zero, not an error');
    await assert.rejects(previewScope(vault, { kind: 'obsidian', folders: ['../x'] }, { home: h }), { code: 'scopeFolder' });
    assert.equal(await exists(path.join(vault, '.bragi')), false);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('setup inspection and range preview use frontmatter title instead of filename slug when H1 is absent', async () => {
  const { tmp, home: h, vault } = await home();
  try {
    await makeVault(vault, {
      files: {
        'articles/shuuden-no-sekkei.md': '---\ntitle: "終電の設計"\nemoji: "🚃"\npublished: false\n---\n\n本文に H1 は書かない。\n',
        'articles/kawa-note.md': '---\ntitle: 川沿いのノート\n---\n\n# 別の見出し\n',
      },
    });
    const preview = await previewScope(vault, { kind: 'github', folders: ['articles'] }, { home: h });
    assert.deepEqual(preview.titles, ['川沿いのノート', '終電の設計']);
    const found = await inspectFolder(vault, { home: h });
    const zenn = found.preview.find(item => item.path === 'articles/shuuden-no-sekkei.md');
    assert.deepEqual(zenn, { path: 'articles/shuuden-no-sekkei.md', title: '終電の設計' });
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('setup with a scope keeps it in the settings and adds no sample file to the folder', async () => {
  const { tmp, env, home: h, vault, configFile } = await home();
  try {
    await makeVault(vault);
    const scope = { kind: 'obsidian', folders: ['Drafts', 'Notes/Books'] };
    const done = await applySetup({ configFile, folder: vault, agent: 'claude', scope, env, home: h });
    assert.equal(done.sample, null);
    assert.deepEqual(done.scope, scope);
    const saved = JSON.parse(await readFile(configFile, 'utf8'));
    assert.deepEqual(saved.scope, scope);
    assert.equal('git' in saved, false);
    assert.equal((await readdir(vault)).filter(n => n.endsWith('.md')).length, 1, 'only the vault\'s own top-level note');
    await rm(configFile);
    await assert.rejects(applySetup({ configFile, folder: vault, agent: 'claude', scope: { kind: 'obsidian', folders: [] }, env, home: h }), { code: 'emptyScope' });
    await assert.rejects(applySetup({ configFile, folder: vault, agent: 'claude', scope: { kind: 'obsidian', folders: ['../../etc'] }, env, home: h }), { code: 'scopeFolder' });
    await assert.rejects(readFile(configFile), { code: 'ENOENT' }, 'a refused range leaves no settings behind');
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('GitHub setup needs a git clone, keeps the commit choice, and keeps .bragi out of the clone\'s status', async () => {
  const { tmp, env, home: h, vault, configFile } = await home();
  try {
    await makeVault(vault, { obsidian: false });
    const scope = { kind: 'github', folders: ['Drafts'] };
    await assert.rejects(applySetup({ configFile, folder: vault, agent: 'claude', scope, env: withGit(env), home: h }), { code: 'notRepo' });
    await assert.rejects(readFile(configFile), { code: 'ENOENT' });
    const genv = gitEnv(tmp);
    execFileSync('git', ['init', '-b', 'main', vault], { env: genv });
    const done = await applySetup({ configFile, folder: vault, agent: 'claude', scope, env: withGit(env), home: h });
    assert.deepEqual(JSON.parse(await readFile(configFile, 'utf8')).git, { commit: true });
    assert.deepEqual(done.git, { commit: true });
    execFileSync('git', ['add', '.'], { cwd: vault, env: genv });
    assert.doesNotMatch(execFileSync('git', ['status', '--porcelain'], { cwd: vault, env: genv, encoding: 'utf8' }), /\.bragi/);
    assert.equal((await readFile(path.join(vault, '.git', 'info', 'exclude'), 'utf8')).split('\n').filter(l => l === '.bragi/').length, 1);
    await applySetup({ configFile, folder: vault, agent: 'claude', scope, env: withGit(env), home: h });
    assert.equal((await readFile(path.join(vault, '.git', 'info', 'exclude'), 'utf8')).split('\n').filter(l => l === '.bragi/').length, 1, 'once only');
    const plain = path.join(h, 'plain');
    await mkdir(plain); await writeFile(path.join(plain, 'a.md'), '# a\n');
    await assert.rejects(applySetup({ configFile, folder: plain, agent: 'claude', scope: { kind: 'github', folders: [''] }, env: { ...env, PATH: path.join(tmp, 'nowhere') }, home: h }), { code: 'noGit' }, 'no git program is told apart from no clone');
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('folder setup excludes .bragi/ via .git/info/exclude when inside a local Git repo, and leaves non-Git folders untouched', async () => {
  const { tmp, env, home: h, vault, configFile } = await home();
  try {
    await makeVault(vault, { obsidian: false });
    const genv = gitEnv(tmp);
    execFileSync('git', ['init', '-b', 'main', vault], { env: genv });
    const done = await applySetup({ configFile, folder: vault, agent: 'claude', scope: { kind: 'folder', folders: [''] }, env: withGit(env), home: h });
    assert.equal(done.git, null, 'folder kind does not force legacy auto-commit mode');
    const savedRepo = JSON.parse(await readFile(configFile, 'utf8'));
    assert.deepEqual(savedRepo.scope, { kind: 'folder', folders: [''] });
    assert.equal('git' in savedRepo, false, 'saved config leaves git unset for folder kind');
    await writeFile(path.join(vault, '.bragi', 'state.json'), '{}\n');
    execFileSync('git', ['add', '.'], { cwd: vault, env: genv });
    assert.doesNotMatch(execFileSync('git', ['status', '--porcelain'], { cwd: vault, env: genv, encoding: 'utf8' }), /\.bragi/);
    assert.equal((await readFile(path.join(vault, '.git', 'info', 'exclude'), 'utf8')).split('\n').filter(l => l === '.bragi/').length, 1);

    // Non-Git plain folder succeeds with real git on PATH and creates no .git directory.
    const plain = path.join(h, 'plain-notes');
    await mkdir(plain);
    await writeFile(path.join(plain, 'note.md'), '# Note\n\nBody.\n');
    const plainDone = await applyLocation({ configFile, folder: plain, scope: { kind: 'folder', folders: [''] }, env: withGit(env), home: h });
    assert.equal(plainDone.root, await realpath(plain));
    await assert.rejects(readFile(path.join(plain, '.git', 'info', 'exclude')), { code: 'ENOENT' });
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('the sample goes to ~/Documents/Bragi, and an existing folder there is never emptied or overwritten', async () => {
  const { tmp, env, home: h, configFile } = await home();
  try {
    const dir = path.join(h, 'Documents', 'Bragi');
    const first = await applySetup({ configFile, sample: true, agent: 'claude', lang: 'ja', env, home: h });
    assert.equal(first.root, dir);
    assert.equal(first.sample, 'Bragi へようこそ.md');
    assert.deepEqual(first.scope, { kind: 'sample', folders: [''] });
    assert.deepEqual((await readdir(dir)).sort(), ['.bragi', ...SAMPLE.ja.map(a => a.name)].sort());
    await writeFile(path.join(dir, 'Bragi へようこそ.md'), '# 書き換えた\n');
    await writeFile(path.join(dir, '終電の設計.md'), '# 終電の設計\n');
    await mkdir(path.join(dir, 'Nested')); await writeFile(path.join(dir, 'Nested', 'x.md'), '# x\n');
    const again = await applySetup({ configFile, sample: true, agent: 'claude', lang: 'ja', env, home: h });
    assert.equal(again.sample, null, 'the existing sample is left as the writer changed it');
    assert.equal(await readFile(path.join(dir, 'Bragi へようこそ.md'), 'utf8'), '# 書き換えた\n');
    assert.equal(await readFile(path.join(dir, '終電の設計.md'), 'utf8'), '# 終電の設計\n');
    assert.equal(await readFile(path.join(dir, 'Nested', 'x.md'), 'utf8'), '# x\n');
    const en = path.join(tmp, 'en-home');
    await mkdir(en);
    assert.equal((await applySetup({ configFile, sample: true, agent: 'claude', lang: 'en', env, home: en })).sample, 'Welcome to Bragi.md');
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('the sample is refused, not forced, when ~/Documents/Bragi is a file', async () => {
  const { tmp, env, home: h, configFile } = await home();
  try {
    await mkdir(path.join(h, 'Documents'));
    await writeFile(path.join(h, 'Documents', 'Bragi'), 'not a folder');
    await assert.rejects(applySetup({ configFile, sample: true, agent: 'claude', env, home: h }), { code: 'notFolder' });
    assert.equal(await readFile(path.join(h, 'Documents', 'Bragi'), 'utf8'), 'not a folder');
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('changing the range later rewrites only the scope in the settings', async () => {
  const { tmp, env, home: h, vault, configFile } = await home();
  try {
    await makeVault(vault, { files: { ...VAULT_FILES, 'Drafts/改札の前.md': '---\nstatus: draft\n---\n# 改札の前\n' } });
    await applySetup({ configFile, folder: vault, agent: 'claude', scope: { kind: 'obsidian', folders: ['Drafts'] }, env, home: h });
    const before = JSON.parse(await readFile(configFile, 'utf8'));
    const { scope } = await applyScope({ configFile, root: vault, scope: { kind: 'obsidian', folders: ['Drafts', 'Notes/Books'], frontmatter: { key: 'status', value: 'draft' } }, env });
    const after = JSON.parse(await readFile(configFile, 'utf8'));
    const { recentWorkspaces: had, ...kept } = before, { recentWorkspaces: has, ...rest } = after;
    assert.deepEqual(rest, { ...kept, scope });
    assert.deepEqual(has.map(w => [w.id, w.scope]), [[had[0].id, scope]], 'the remembered place takes the new range');
    assert.deepEqual(scope.frontmatter, { key: 'status', value: 'draft' });
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

async function serveSetup(extra = {}) {
  const made = await home();
  const oldPath = process.env.PATH;
  process.env.PATH = made.env.PATH;
  const server = await createEditorServer({ port: 0, github: null, taskNotesDir: null, distill: null, setup: { configFile: made.configFile, home: made.home }, ...extra });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, body) => fetch(origin + url, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) });
  const close = async () => { process.env.PATH = oldPath; delete process.env.BRAGI_AGENT; delete process.env.BRAGI_CLAUDE_BIN; await new Promise(r => server.close(r)); await rm(made.tmp, { recursive: true, force: true }); };
  return { ...made, api, close };
}

test('first launch through the API: inspect, preview, set up with a range, and the list holds only that range', async () => {
  const s = await serveSetup();
  try {
    await makeVault(s.vault);
    const inspect = await (await s.api(`/api/setup/inspect?folder=${encodeURIComponent(s.vault)}`)).json();
    assert.deepEqual(inspect.suggested.obsidian, ['Drafts', 'Notes/Books']);
    assert.equal(await exists(path.join(s.vault, '.bragi')), false, 'inspecting created nothing');
    const preview = await (await s.api('/api/setup/preview', { folder: s.vault, scope: { kind: 'obsidian', folders: ['Drafts', 'Notes/Books'] } })).json();
    assert.equal(preview.count, 5);
    assert.equal((await s.api('/api/setup/preview', { folder: s.vault, scope: { kind: 'obsidian', folders: ['../..'] } })).status, 400);
    assert.equal((await s.api('/api/setup/scope', { scope: { kind: 'obsidian', folders: ['Drafts'] } })).status, 409, 'nothing to re-scope before a folder is chosen');
    const done = await s.api('/api/setup', { folder: s.vault, agent: 'claude', scope: { kind: 'obsidian', folders: ['Drafts', 'Notes/Books'] } });
    assert.equal(done.status, 200);
    const list = await (await s.api('/api/dashboard')).json();
    assert.equal(list.drafts.length, 5);
    assert.deepEqual(list.scope, { kind: 'obsidian', folders: ['Drafts', 'Notes/Books'], root: 'vault', count: 5, limits: { files: false, deeper: false }, git: null });
    assert.equal((await (await s.api('/api/mode')).json()).rescope, true);
    // after setup, the range can be changed, and only for the folder already chosen
    const other = path.join(s.home, 'other');
    await mkdir(other); await writeFile(path.join(other, 'x.md'), '# x\n');
    assert.equal((await (await s.api(`/api/setup/inspect?folder=${encodeURIComponent(other)}`)).json()).root, s.vault, 'a folder argument is ignored once set up');
    const changed = await s.api('/api/setup/scope', { scope: { kind: 'obsidian', folders: ['Drafts'] } });
    assert.equal(changed.status, 200);
    assert.equal((await (await s.api('/api/dashboard')).json()).drafts.length, 2);
    assert.deepEqual(JSON.parse(await readFile(s.configFile, 'utf8')).scope, { kind: 'obsidian', folders: ['Drafts'] });
    assert.equal((await s.api('/api/setup/scope', { scope: { kind: 'obsidian', folders: ['../../etc'] } })).status, 400);
    assert.equal((await s.api('/api/setup/scope', { scope: { kind: 'obsidian', folders: [] } })).status, 400);
  } finally { await s.close(); }
});

test('first launch with the sample goes straight to a list of the two sample articles', async () => {
  const s = await serveSetup();
  try {
    const done = await s.api('/api/setup', { sample: true, agent: 'claude', lang: 'en' });
    assert.equal(done.status, 200);
    assert.equal((await done.json()).sample, 'Welcome to Bragi.md');
    const list = await (await s.api('/api/dashboard')).json();
    assert.deepEqual(list.drafts.map(d => d.title).sort(), ['Welcome to Bragi', 'Your next draft: using suggestions']);
    assert.equal(list.scope.kind, 'sample');
  } finally { await s.close(); }
});

test('the setup routes answer 404 when the server was not started for first launch (cms mode)', async () => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-cms-')));
  try {
    const server = await createEditorServer({ draftsRoot: path.join(tmp, 'drafts'), ledgerDir: null, port: 0, github: null, taskNotesDir: null, distill: null });
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
      assert.equal((await fetch(`${origin}/api/setup/inspect?folder=${encodeURIComponent(tmp)}`)).status, 404);
      assert.equal((await fetch(`${origin}/api/setup/scope`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: '{}' })).status, 404);
      assert.equal('rescope' in (await (await fetch(`${origin}/api/mode`)).json()), false);
    } finally { await new Promise(r => server.close(r)); }
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('two concurrent /api/setup/scope requests serialize so config and in-memory state stay in sync', async () => {
  const made = await home();
  const oldPath = process.env.PATH;
  process.env.PATH = made.env.PATH;
  await makeVault(made.vault);
  let calls = 0, active = 0, maxActive = 0;
  let req1Wrote, req2Done;
  const req1AfterWrite = new Promise(resolve => { req1Wrote = resolve; });
  const req2Finished = new Promise(resolve => { req2Done = resolve; });
  const wrappedApplyScope = async args => {
    const n = ++calls;
    active += 1;
    maxActive = Math.max(maxActive, active);
    try {
      const done = await applyScope(args);
      if (n === 1) {
        req1Wrote();
        await Promise.race([req2Finished, new Promise(resolve => setTimeout(resolve, 150))]);
      }
      return done;
    } finally { active -= 1; }
  };
  const server = await createEditorServer({
    port: 0, github: null, taskNotesDir: null, distill: null,
    setup: { configFile: made.configFile, home: made.home, applyScope: wrappedApplyScope },
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, body) => fetch(origin + url, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) });
  try {
    const init = await api('/api/setup', { folder: made.vault, agent: 'claude', scope: { kind: 'obsidian', folders: ['Drafts', 'Notes/Books'] } });
    assert.equal(init.status, 200);
    const first = api('/api/setup/scope', { scope: { kind: 'obsidian', folders: ['Drafts'] } });
    await req1AfterWrite;
    const second = api('/api/setup/scope', { scope: { kind: 'obsidian', folders: ['Notes/Books'] } }).then(r => { req2Done(); return r; });
    const [r1, r2] = await Promise.all([first, second]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    const saved = JSON.parse(await readFile(made.configFile, 'utf8'));
    const list = await (await api('/api/dashboard')).json();
    assert.deepEqual(saved.scope, { kind: 'obsidian', folders: ['Notes/Books'] });
    assert.deepEqual(list.scope.folders, saved.scope.folders, 'in-memory scope must match saved config');
    assert.equal(list.drafts.length, 3);
    assert.equal(maxActive, 1, 'concurrent scope updates must not overlap');
  } finally {
    process.env.PATH = oldPath; delete process.env.BRAGI_AGENT; delete process.env.BRAGI_CLAUDE_BIN;
    await new Promise(r => server.close(r));
    await rm(made.tmp, { recursive: true, force: true });
  }
});

test('the sample is two articles: the first teaches finishing and adopting, the second is an unfinished draft the judgment applies to', async () => {
  for (const [lang, dict, quote] of [['ja', ja, x => `「${x}」`], ['en', en, x => `"${x}"`]]) {
    const articles = SAMPLE[lang];
    assert.equal(articles.length, 2, lang);
    assert.equal(new Set(articles.map(a => a.name)).size, 2, `${lang}: two different files`);
    const [first, second] = articles;
    assert.ok(first.text.includes(quote(dict['review.start'])), `${lang}: article 1 names the review-section button as the screen does`);
    assert.ok(first.text.includes(quote(dict['finish.button'])), `${lang}: article 1 names the finish button as the screen does`);
    assert.ok(!first.text.includes(quote('確定')) && !second.text.includes(quote('確定')), `${lang}: never the old button name`);
    assert.ok(first.text.includes(quote(dict['completion.next.try'].replace(/\s*→$/, ''))), `${lang}: article 1 names the next-article action`);
    assert.ok(second.text.includes(quote(dict['action.accept'])), `${lang}: article 2 names the accept button as the review card does`);
    assert.ok(second.text.includes(quote(dict['review.skip'])), `${lang}: article 2 names the skip button as the review card does`);
    assert.ok(second.text.includes(quote(dict['finish.button'])), `${lang}: article 2 can be finished the same way`);
    const [a, b] = [first, second].map(x => x.text.match(/^# (.+)$/m)[1]);
    assert.notEqual(a, b);
    // The list sorts by title, and the first row is where the invitation to open the sample sits.
    assert.ok(a.localeCompare(b, lang) < 0, `${lang}: "${a}" sorts before "${b}"`);
    for (const x of articles) assert.ok(x.text.split(/\n## /).length >= 4, `${lang}: ${x.name} has sections to review one by one`);
  }
  const enAll = SAMPLE.en.map(a => a.text).join('\n');
  for (const stale of ['"Ask for a review of this section"', '"Adopt"', '"Reject"', 'At the bottom of the screen']) {
    assert.ok(!enAll.includes(stale), `en sample must not contain stale UI wording: ${stale}`);
  }
});

test('sample setup writes both articles, keeps the first as `sample`, and leaves an article the writer already changed alone', async () => {
  const { tmp, env } = await scratch();
  try {
    const home = path.join(tmp, 'home');
    await mkdir(home);
    const configFile = path.join(tmp, 'bragi.config.json');
    const first = await applySetup({ configFile, sample: true, agent: 'claude', lang: 'ja', env, home });
    assert.equal(first.sample, SAMPLE.ja[0].name);
    assert.deepEqual(first.samples, SAMPLE.ja.map(a => a.name));
    assert.deepEqual((await readdir(first.root)).sort(), ['.bragi', ...SAMPLE.ja.map(a => a.name)].sort());
    await writeFile(path.join(first.root, SAMPLE.ja[1].name), '# 書き換えた\n');
    const again = await applySetup({ configFile, sample: true, agent: 'claude', lang: 'ja', env, home });
    assert.deepEqual(again.samples, [], 'both files exist, so nothing is rewritten');
    assert.equal(await readFile(path.join(first.root, SAMPLE.ja[1].name), 'utf8'), '# 書き換えた\n');
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('an empty folder gets both sample articles, a folder with writing gets none', async () => {
  const { tmp, env } = await scratch();
  try {
    const empty = path.join(tmp, 'empty');
    await mkdir(empty);
    const done = await applySetup({ configFile: path.join(tmp, 'c.json'), folder: empty, agent: 'claude', lang: 'en', env });
    assert.deepEqual(done.samples, SAMPLE.en.map(a => a.name));
    assert.deepEqual((await readdir(empty)).filter(n => n.endsWith('.md')).sort(), SAMPLE.en.map(a => a.name).sort());
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('setup without an agent creates the sample workspace with no CLI or API key and clears inherited agent env', async () => {
  const { tmp } = await scratch();
  try {
    const h = path.join(tmp, 'home');
    await mkdir(h);
    const configFile = path.join(tmp, 'bragi.config.json');
    const env = { PATH: '', BRAGI_AGENT: 'claude', BRAGI_CLAUDE_BIN: '/old/claude' };
    let probed = false;
    const done = await applySetup({
      configFile,
      sample: true,
      agent: 'none',
      lang: 'ja',
      env,
      home: h,
      lookup: { home: h, systemDirs: [] },
      probe: async () => { probed = true; },
    });
    assert.equal(probed, false);
    assert.equal(done.sample, SAMPLE.ja[0].name);
    assert.deepEqual(done.samples, SAMPLE.ja.map(a => a.name));
    assert.equal(env.BRAGI_AGENT, undefined);
    assert.equal(env.BRAGI_CLAUDE_BIN, undefined);
    const saved = JSON.parse(await readFile(configFile, 'utf8'));
    assert.equal('agent' in saved, false);
    assert.equal('claudeBin' in saved, false);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('server.mjs exits 1 with a clean human-readable message and no stack trace when unconfigured', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };
  const entry = path.resolve(import.meta.dirname, '../server.mjs');
  await assert.rejects(
    run(process.execPath, [entry, '--port', '0'], { env }),
    err => {
      assert.equal(err.code, 1);
      assert.match(err.stderr, /Bragi is not configured/);
      assert.match(err.stderr, /BRAGI_VAULT/);
      assert.match(err.stderr, /--desktop/);
      assert.doesNotMatch(err.stderr, /\n\s+at\s+/);
      return true;
    },
  );
});

test('POST /api/setup/check-agent validates read-only without writing settings, and POST /api/setup saves optional initialRule and sampleUrl', async () => {
  const { tmp, env } = await scratch();
  const h = path.join(tmp, 'home');
  const notes = path.join(h, 'notes');
  await mkdir(notes, { recursive: true });
  await writeFile(path.join(notes, 'hello.md'), '# Hello\n\nBody.\n');
  const configFile = path.join(tmp, 'cfg', 'bragi.config.json');
  const server = await createEditorServer({
    port: 0,
    github: null,
    taskNotesDir: null,
    distill: null,
    setup: { configFile, home: h, env, lookup: { home: h, systemDirs: [] } },
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = (url, body) =>
    fetch(`${origin}${url}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify(body),
    });
  try {
    // Bad API key is rejected read-only without touching configFile.
    const bad = await post('/api/setup/check-agent', { agent: 'anthropic', apiKey: 'not-a-key' });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).code, 'badKey');
    await assert.rejects(readFile(configFile), { code: 'ENOENT' });

    // Detected CLI and NO_AGENT both pass check-agent without writing configFile.
    assert.equal((await post('/api/setup/check-agent', { agent: 'claude' })).status, 200);
    assert.equal((await post('/api/setup/check-agent', { agent: 'none' })).status, 200);
    await assert.rejects(readFile(configFile), { code: 'ENOENT' });

    // Completing setup with initialRule persists the opted-in style rule in .bragi/ledger.
    const res = await post('/api/setup', {
      folder: notes,
      agent: 'claude',
      lang: 'ja',
      initialRule: { scope: 'global', kind: 'phrasing', body: '「開始いたします」は「始めます」にする' },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.initialRuleSaved, true);
    const ledgerFiles = (await readdir(path.join(notes, '.bragi', 'ledger'))).filter(n => n.endsWith('.md'));
    assert.equal(ledgerFiles.length, 1);
    const ruleFile = await readFile(path.join(notes, '.bragi', 'ledger', ledgerFiles[0]), 'utf8');
    assert.match(ruleFile, /「開始いたします」は「始めます」にする/);
    assert.match(ruleFile, /source: onboarding/);
  } finally {
    await new Promise(r => server.close(r));
    await rm(tmp, { recursive: true, force: true });
  }
});

test('POST /api/setup with sample=true and no initialRule returns sampleUrl and writes zero ledger rules', async () => {
  const { tmp, env } = await scratch();
  const h = path.join(tmp, 'home');
  await mkdir(h, { recursive: true });
  const configFile = path.join(tmp, 'cfg', 'bragi.config.json');
  const server = await createEditorServer({
    port: 0,
    github: null,
    taskNotesDir: null,
    distill: null,
    setup: { configFile, home: h, env, lookup: { home: h, systemDirs: [] } },
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${origin}/api/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ sample: true, agent: 'none', lang: 'ja' }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.sample, SAMPLE.ja[0].name);
    assert.equal('initialRuleSaved' in body, false);
    assert.match(body.sampleUrl, /^\/r\/[^/]+\/$/);
    const ledgerFiles = (await readdir(path.join(body.folder, '.bragi', 'ledger'))).filter(n => n.endsWith('.md'));
    assert.deepEqual(ledgerFiles, []);
  } finally {
    await new Promise(r => server.close(r));
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Skip payload ({ sample: true, agent: "none" }) bypasses failing CLI probe even when claude is detected on PATH', async () => {
  const { tmp, env } = await scratch();
  const h = path.join(tmp, 'home');
  await mkdir(h, { recursive: true });
  const configFile = path.join(tmp, 'cfg', 'bragi.config.json');
  let probeCalls = 0;
  const server = await createEditorServer({
    port: 0,
    github: null,
    taskNotesDir: null,
    distill: null,
    setup: {
      configFile,
      home: h,
      env,
      lookup: { home: h, systemDirs: [] },
      probe: async () => {
        probeCalls += 1;
        throw Object.assign(new Error('not logged in'), { errorCode: 'not_logged_in', provider: 'claude-cli' });
      },
    },
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const facts = await (await fetch(`${origin}/api/setup`)).json();
    assert.equal(facts.agents.some(a => a.agent === 'claude' && a.detected), true);
    const res = await fetch(`${origin}/api/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ sample: true, agent: 'none', lang: 'ja' }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(probeCalls, 0);
    assert.match(body.sampleUrl, /^\/r\/[^/]+\/$/);
    const saved = JSON.parse(await readFile(configFile, 'utf8'));
    assert.equal(saved.agent, undefined);
  } finally {
    await new Promise(r => server.close(r));
    await rm(tmp, { recursive: true, force: true });
  }
});

test('POST /api/setup finishes cleanly with initialRuleSaved=false when ledger write fails with non-EEXIST or repeated EEXIST', async () => {
  for (const [label, errorCode] of [['non-EEXIST', 'EACCES'], ['exhausted-EEXIST', 'EEXIST']]) {
    const { tmp, env } = await scratch();
    const h = path.join(tmp, 'home');
    const notes = path.join(h, 'notes');
    await mkdir(notes, { recursive: true });
    await writeFile(path.join(notes, 'hello.md'), '# Hello\n\nBody.\n');
    const configFile = path.join(tmp, 'cfg', 'bragi.config.json');
    let attempts = 0;
    const server = await createEditorServer({
      port: 0,
      github: null,
      taskNotesDir: null,
      distill: null,
      setup: {
        configFile,
        home: h,
        env,
        lookup: { home: h, systemDirs: [] },
        createDecision: async () => {
          attempts += 1;
          throw Object.assign(new Error(`${label} failure`), { code: errorCode });
        },
      },
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
      const res = await fetch(`${origin}/api/setup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({
          folder: notes,
          agent: 'claude',
          lang: 'en',
          initialRule: { scope: 'global', kind: 'phrasing', body: 'Use "start" instead of "commence".' },
        }),
      });
      assert.equal(res.status, 200, `${label}: setup must not fail with 500 after settings are saved`);
      const body = await res.json();
      assert.equal(body.initialRuleSaved, false, `${label}: reports rule was not saved`);
      assert.equal(attempts, errorCode === 'EEXIST' ? 3 : 1, `${label}: retries only EEXIST collisions`);
      const saved = JSON.parse(await readFile(configFile, 'utf8'));
      assert.equal(saved.vault, notes);
      const dashboard = await fetch(`${origin}/api/dashboard`);
      assert.equal(dashboard.status, 200, `${label}: dashboard is active after setup`);
    } finally {
      await new Promise(r => server.close(r));
      await rm(tmp, { recursive: true, force: true });
    }
  }
});
