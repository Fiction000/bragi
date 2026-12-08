// "Open another place" (Settings → Where you write): the writer moves Bragi to another folder (Obsidian, a GitHub clone,
// a plain folder, or the sample) without the first-launch screen. What must hold:
//   - only where-you-write keys change in the settings file; the agent, its program, the language and anything else stay,
//   - a choice that cannot be used changes nothing at all (the settings file keeps every byte, the server keeps the old place),
//   - looking at another folder before choosing it writes nothing anywhere,
//   - once switched, every list, the ledger, the examples and each article come from the new place only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyLocation, applySetup } from '../setup.mjs';
import { createEditorServer } from '../server.mjs';
import { makeVault } from './fixtures/vault.mjs';
import { testSecrets } from './fixtures/secret-store.mjs';

const CLAUDE = process.platform === 'win32' ? 'claude.cmd' : 'claude';
const posixOnly = process.platform === 'win32' || process.getuid?.() === 0;
const exists = file => stat(file).then(() => true, () => false);
const withGit = env => ({ ...env, PATH: `${env.PATH}${path.delimiter}${process.env.PATH}` });
const gitEnv = home => ({ ...process.env, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' });
const SAME_NAME = '同じ名前.md';
// A key in the shape the agent route accepts; the Keychain is a stand-in that only says it was stored.
const STAND_IN = 'stand-in-'.padEnd(32, 'x');
const decision = (id, text) => `---\nid: ${id}\nscope: global\nkind: fact-policy\nstatus: active\ndecided_by: Sam\ndecided_at: 2026-12-05\nsource: written by hand\n---\n\n${text}\n`;

async function place() {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-switch-')));
  const bin = path.join(tmp, 'bin');
  await mkdir(bin);
  await writeFile(path.join(bin, CLAUDE), '#!/bin/sh\n');
  await chmod(path.join(bin, CLAUDE), 0o755);
  const home = path.join(tmp, 'home');
  await mkdir(home);
  return { tmp, env: { PATH: bin }, home, configFile: path.join(tmp, 'config', 'bragi.config.json') };
}

// Two places that share an article name, so a leak of the old one into the new one would show.
async function twoPlaces(home) {
  const a = path.join(home, 'vault-a');
  await makeVault(a, { files: { [`Drafts/${SAME_NAME}`]: '# A の記事\n\nA の本文。\n', 'Drafts/A だけ.md': '# A だけ\n\n本文。\n' } });
  await mkdir(path.join(a, '.bragi', 'ledger'), { recursive: true });
  await writeFile(path.join(a, '.bragi', 'ledger', 'D-2026-12-05-only-a.md'), decision('D-2026-12-05-only-a', 'A-DECISION: only in A.'));
  const b = path.join(home, 'folder-b');
  await mkdir(path.join(b, 'Drafts'), { recursive: true });
  await writeFile(path.join(b, 'Drafts', SAME_NAME), '# B の記事\n\nB の本文。\n');
  await writeFile(path.join(b, 'B だけ.md'), '# B だけ\n\n本文。\n');
  await mkdir(path.join(b, '.bragi', 'ledger'), { recursive: true });
  await writeFile(path.join(b, '.bragi', 'ledger', 'D-2026-12-05-only-b.md'), decision('D-2026-12-05-only-b', 'B-DECISION: only in B.'));
  return { a, b };
}

// Every saved key that is not about where the writer writes. They must come through any switch unchanged.
const LOCATION = ['layout', 'vault', 'drafts', 'ledger', 'proposals', 'taskNotes', 'scope', 'git', 'recentWorkspaces'];
const unrelated = settings => Object.fromEntries(Object.entries(settings).filter(([key]) => !LOCATION.includes(key)));
const EXTRA = { author: 'Sam', lang: 'en', labels: { draft: '下書き' }, model: 'claude-opus-5-5', theme: 'dark' };

async function withExtras(configFile) {
  const saved = JSON.parse(await readFile(configFile, 'utf8'));
  await writeFile(configFile, JSON.stringify({ ...saved, ...EXTRA, agent: 'anthropic' }, null, 2) + '\n');
}

test('switching Obsidian → GitHub → folder rewrites only where-you-write; the agent, language and other settings stay', async () => {
  const { tmp, env, home, configFile } = await place();
  try {
    const { a, b } = await twoPlaces(home);
    const repo = path.join(home, 'repo');
    await mkdir(path.join(repo, 'posts'), { recursive: true });
    await writeFile(path.join(repo, 'posts', 'one.md'), '# one\n');
    execFileSync('git', ['init', '-q', repo], { env: gitEnv(tmp) });
    await applySetup({ configFile, folder: a, agent: 'claude', scope: { kind: 'obsidian', folders: ['Drafts'] }, env, home });
    await withExtras(configFile);
    const kept = unrelated(JSON.parse(await readFile(configFile, 'utf8')));
    assert.equal(kept.agent, 'anthropic');
    assert.ok(kept.claudeBin, 'the Claude Code program found at setup is in the settings');
    const envBefore = { ...env };

    const toGithub = await applyLocation({ configFile, folder: repo, scope: { kind: 'github', folders: ['posts'] }, env: withGit(env), home });
    let saved = JSON.parse(await readFile(configFile, 'utf8'));
    assert.equal(saved.vault, repo);
    assert.deepEqual(saved.scope, { kind: 'github', folders: ['posts'] });
    assert.deepEqual(saved.git, { commit: true });
    assert.deepEqual(unrelated(saved), kept);
    assert.equal(toGithub.root, repo);
    assert.match(await readFile(path.join(repo, '.git', 'info', 'exclude'), 'utf8'), /^\.bragi\/$/m);

    await applyLocation({ configFile, folder: b, scope: { kind: 'folder', folders: [''] }, env, home });
    saved = JSON.parse(await readFile(configFile, 'utf8'));
    assert.equal(saved.vault, b);
    assert.deepEqual(saved.scope, { kind: 'folder', folders: [''] });
    assert.equal('git' in saved, false, 'a plain folder does not commit');
    assert.deepEqual(unrelated(saved), kept);
    for (const dir of ['runs', 'ledger', 'proposals']) assert.ok(await exists(path.join(b, '.bragi', dir)), `${dir} is ready in the new place`);
    assert.deepEqual((await readdir(b)).filter(n => n.endsWith('.md')), ['B だけ.md'], 'a folder with writing gets no sample');

    await applyLocation({ configFile, folder: a, scope: { kind: 'obsidian', folders: ['Drafts'] }, env, home });
    saved = JSON.parse(await readFile(configFile, 'utf8'));
    assert.equal(saved.vault, a);
    assert.deepEqual(unrelated(saved), kept);
    assert.deepEqual({ ...env, PATH: envBefore.PATH }, envBefore, 'the agent in use (this process\'s environment) is not touched');
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('switching to the sample keeps the agent and the language, and writes the articles in the language asked', async () => {
  const { tmp, env, home, configFile } = await place();
  try {
    const { a } = await twoPlaces(home);
    await applySetup({ configFile, folder: a, agent: 'claude', scope: { kind: 'obsidian', folders: ['Drafts'] }, env, home });
    await withExtras(configFile);
    const kept = unrelated(JSON.parse(await readFile(configFile, 'utf8')));
    const done = await applyLocation({ configFile, sample: true, lang: 'ja', env, home });
    const saved = JSON.parse(await readFile(configFile, 'utf8'));
    assert.equal(saved.vault, path.join(home, 'Documents', 'Bragi'));
    assert.deepEqual(saved.scope, { kind: 'sample', folders: [''] });
    assert.deepEqual(unrelated(saved), kept, 'lang stays en even though the sample articles are Japanese');
    assert.equal(done.sample, 'Bragi へようこそ.md');
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('a place that cannot be used is refused before anything is written: the settings keep every byte, the folder gets no .bragi', async () => {
  const { tmp, env, home, configFile } = await place();
  try {
    const { a, b } = await twoPlaces(home);
    await applySetup({ configFile, folder: a, agent: 'claude', scope: { kind: 'obsidian', folders: ['Drafts'] }, env, home });
    await withExtras(configFile);
    const before = await readFile(configFile);
    const fresh = path.join(home, 'fresh');
    await mkdir(fresh);
    await writeFile(path.join(fresh, 'x.md'), '# x\n');
    const cases = [
      [{ folder: path.join(home, 'nope') }, 'missing'],
      [{ folder: home }, 'tooBroad'],
      [{ folder: 'relative/path' }, 'folder'],
      [{ folder: path.join(fresh, 'x.md') }, 'notFolder'],
      [{ folder: fresh, scope: { kind: 'obsidian', folders: ['../..'] } }, undefined],
      [{ folder: fresh, scope: { kind: 'github', folders: [''] } }, 'notRepo'],
      [{ folder: fresh, scope: { kind: 'notion', folders: [''] } }, undefined],
    ];
    for (const [choice, code] of cases) {
      await assert.rejects(applyLocation({ configFile, ...choice, env: withGit(env), home }), error => (code ? error.code === code : error.status === 400), JSON.stringify(choice));
      assert.deepEqual(await readFile(configFile), before, `settings unchanged after ${JSON.stringify(choice)}`);
    }
    assert.equal(await exists(path.join(fresh, '.bragi')), false, 'a refused folder gets nothing');
    if (!posixOnly) {
      await chmod(b, 0o555);
      try { await assert.rejects(applyLocation({ configFile, folder: b, scope: { kind: 'folder', folders: [''] }, env, home }), { code: 'readOnly' }); }
      finally { await chmod(b, 0o755); }
      assert.deepEqual(await readFile(configFile), before);
    }
    // A failure while the new place is being prepared also leaves the settings as they were.
    await assert.rejects(applyLocation({ configFile, folder: fresh, scope: { kind: 'folder', folders: [''] }, env, home, beforeSave: async () => { throw new Error('disk full'); } }), /disk full/);
    assert.deepEqual(await readFile(configFile), before);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

// The server as the desktop app runs it: a folder already chosen, then Settings → Open another place.
async function serve() {
  const made = await place();
  const { a, b } = await twoPlaces(made.home);
  const oldPath = process.env.PATH;
  process.env.PATH = made.env.PATH;
  const server = await createEditorServer({ port: 0, github: null, taskNotesDir: null, distill: null, setup: { configFile: made.configFile, home: made.home, env: made.env, secrets: testSecrets(), lookup: { home: made.home, systemDirs: [] } } });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const send = async (url, body) => {
    const r = await fetch(origin + url, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) });
    return { status: r.status, headers: r.headers, body: await r.json().catch(() => null) };
  };
  const close = async () => { process.env.PATH = oldPath; delete process.env.BRAGI_AGENT; delete process.env.BRAGI_CLAUDE_BIN; await new Promise(r => server.close(r)); await rm(made.tmp, { recursive: true, force: true }); };
  return { ...made, a, b, send, close };
}

// Every .md and every file under .bragi, with its bytes: what a place holds.
async function snapshot(root) {
  const out = {};
  const walk = async dir => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(file);
      else out[path.relative(root, file)] = createHash('sha256').update(await readFile(file)).digest('hex');
    }
  };
  await walk(root);
  return out;
}

const articleOf = async (s, name) => {
  const list = (await s.send('/api/dashboard')).body;
  const draft = list.drafts.find(d => d.title === name);
  assert.ok(draft, `${name} is listed: ${list.drafts.map(d => d.title).join(', ')}`);
  const { key } = draft.editorRuns[0];
  const targets = await s.send(`/r/${key}/api/targets`);
  const opened = await s.send(`/r/${key}/api/drafts/${encodeURIComponent(targets.body[0].id)}`);
  return { key, workspace: targets.headers.get('x-editor-workspace'), markdown: opened.body.state.markdown, openedWorkspace: opened.headers.get('x-editor-workspace') };
};

test('Settings → open another place: looking writes nothing, going back changes nothing, and opening switches every list to the new place only', async () => {
  const s = await serve();
  try {
    assert.equal((await s.send('/api/setup', { folder: s.a, agent: 'claude', scope: { kind: 'obsidian', folders: ['Drafts'] } })).status, 200);
    const agentBefore = (await s.send('/api/settings')).body;
    const a = await articleOf(s, 'A の記事');
    assert.match(a.markdown, /A の本文/);
    assert.ok(a.workspace, 'each article says which place it belongs to');
    assert.equal(a.openedWorkspace, a.workspace);
    assert.equal((await s.send('/api/examples', { scope: 'global', before: 'A の前', after: 'A の後' })).status, 201);
    const configBefore = await readFile(s.configFile);
    const bBefore = await snapshot(s.b);

    // Looking at the other place: allowed only when asked for by name, and it writes nothing.
    assert.equal((await s.send(`/api/setup/inspect?folder=${encodeURIComponent(s.b)}`)).body.root, s.a, 'without the flag a named folder is still ignored');
    const looked = await s.send(`/api/setup/inspect?folder=${encodeURIComponent(s.b)}&location=1`);
    assert.equal(looked.status, 200);
    assert.equal(looked.body.root, s.b);
    const previewed = await s.send('/api/setup/preview', { location: true, folder: s.b, scope: { kind: 'folder', folders: ['', 'Drafts'] } });
    assert.equal(previewed.status, 200);
    assert.equal(previewed.body.count, 2);
    // Backing out of the flow is not a request: nothing moved, nothing was written.
    assert.deepEqual(await readFile(s.configFile), configBefore);
    assert.deepEqual(await snapshot(s.b), bBefore);
    assert.equal((await articleOf(s, 'A の記事')).key, a.key);

    // A place that cannot be used: refused, and the app stays where it was.
    const refused = await s.send('/api/setup/location', { folder: path.join(s.home, 'gone'), scope: { kind: 'folder', folders: [''] } });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.code, 'missing');
    assert.deepEqual(await readFile(s.configFile), configBefore);
    assert.deepEqual((await s.send('/api/dashboard')).body.drafts.map(d => d.title).sort(), ['A だけ', 'A の記事'].sort());

    const opened = await s.send('/api/setup/location', { folder: s.b, scope: { kind: 'folder', folders: ['', 'Drafts'] } });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    assert.equal(opened.body.previous, a.workspace, 'the answer names the place left, so the page can file away what it kept for it');

    const list = (await s.send('/api/dashboard')).body;
    assert.deepEqual(list.drafts.map(d => d.title).sort(), ['B だけ', 'B の記事'].sort());
    assert.equal(list.scope.kind, 'folder');
    const ledger = (await s.send('/api/ledger')).body;
    assert.deepEqual(ledger.decisions.map(d => d.meta.id), ['D-2026-12-05-only-b']);
    assert.deepEqual((await s.send('/api/examples')).body.examples, [], 'the examples of the old place stay there');
    const b = await articleOf(s, 'B の記事');
    assert.equal(b.key, a.key, 'the two places hold an article at the same path, so their addresses are the same');
    assert.match(b.markdown, /B の本文/);
    assert.doesNotMatch(b.markdown, /A の本文/);
    assert.notEqual(b.workspace, a.workspace, 'an article of the new place is filed under another place');
    assert.deepEqual((await s.send('/api/settings')).body, agentBefore, 'the agent is the same');
    const saved = JSON.parse(await readFile(s.configFile, 'utf8'));
    assert.equal(saved.vault, s.b);
    assert.equal(saved.agent, 'claude');
    assert.equal((await s.send('/api/mode')).body.rescope, true);

    // The new place is the one the range screens now look at, and the one a new range is saved for.
    assert.equal((await s.send('/api/setup/inspect')).body.root, s.b);
    // The old place is untouched apart from what it already held.
    assert.match(await readFile(path.join(s.a, 'Drafts', SAME_NAME), 'utf8'), /A の本文/);
    // And back again: the old place opens with its ledger and examples as they were.
    assert.equal((await s.send('/api/setup/location', { folder: s.a, scope: { kind: 'obsidian', folders: ['Drafts'] } })).status, 200);
    assert.deepEqual((await s.send('/api/ledger')).body.decisions.map(d => d.meta.id), ['D-2026-12-05-only-a']);
    assert.equal((await s.send('/api/examples')).body.examples.length, 1);
    assert.equal((await articleOf(s, 'A の記事')).workspace, a.workspace);
  } finally { await s.close(); }
});

test('opening another place is for a server with a place already chosen, and only in the desktop app', async () => {
  const s = await serve();
  try {
    assert.equal((await s.send('/api/setup/location', { folder: s.b, scope: { kind: 'folder', folders: ['', 'Drafts'] } })).status, 409, 'first launch uses the setup screen');
    assert.equal(await exists(path.join(s.b, '.bragi', 'runs')), false);
  } finally { await s.close(); }
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-switch-cms-')));
  try {
    const server = await createEditorServer({ draftsRoot: path.join(tmp, 'drafts'), ledgerDir: null, port: 0, github: null, taskNotesDir: null, distill: null });
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
      const r = await fetch(`${origin}/api/setup/location`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ folder: tmp }) });
      assert.equal(r.status, 404);
    } finally { await new Promise(r => server.close(r)); }
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('a switch and an agent change at the same time both land in the settings file', async () => {
  const s = await serve();
  try {
    assert.equal((await s.send('/api/setup', { folder: s.a, agent: 'claude', scope: { kind: 'obsidian', folders: ['Drafts'] } })).status, 200);
    const [moved, agent] = await Promise.all([
      s.send('/api/setup/location', { folder: s.b, scope: { kind: 'folder', folders: ['', 'Drafts'] } }),
      s.send('/api/settings/agent', { agent: 'anthropic', apiKey: STAND_IN }),
    ]);
    assert.equal(moved.status, 200);
    assert.equal(agent.status, 200, JSON.stringify(agent.body));
    const saved = JSON.parse(await readFile(s.configFile, 'utf8'));
    assert.equal(saved.vault, s.b);
    assert.equal(saved.agent, 'anthropic');
  } finally { await s.close(); }
});
