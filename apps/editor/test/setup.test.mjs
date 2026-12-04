import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile, chmod } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applySetup, findClaude } from '../setup.mjs';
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
    const settings = JSON.parse(await readFile(configFile, 'utf8'));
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
    assert.deepEqual((await readdir(folder)).filter(n => n.endsWith('.md')).length, 1);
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
