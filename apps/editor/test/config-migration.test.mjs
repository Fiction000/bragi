// Settings files of earlier and later versions, through the real server started the way the desktop app starts it: none is
// moved aside or rewritten, and only a file that really is broken starts over.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const entry = path.resolve(import.meta.dirname, '../server.mjs');

async function boot(t, settings, extraEnv = {}, notesCount = 1) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-migrate-'));
  // One hook, in this order: the server may still be copying the notes into tmp, and a hook that fails skips the rest.
  let stop = async () => {};
  t.after(async () => { await stop(); await rm(tmp, { recursive: true, force: true }); });
  const bin = path.join(tmp, 'bin'), notes = path.join(tmp, 'notes'), configFile = path.join(tmp, 'app', 'bragi.config.json');
  await mkdir(bin); await mkdir(notes); await mkdir(path.dirname(configFile));
  for (const name of ['claude', 'claude.cmd']) { await writeFile(path.join(bin, name), '#!/bin/sh\n'); await chmod(path.join(bin, name), 0o755); }
  await writeFile(path.join(notes, 'a.md'), '# A\n\nbody\n');
  for (let i = 1; i < notesCount; i++) await writeFile(path.join(notes, `n${i}.md`), `# N${i}\n\n${'body '.repeat(200)}\n`);
  const bytes = typeof settings === 'string' ? settings : `${JSON.stringify({ layout: 'plain', vault: notes, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', ...settings }, null, 4)}\n`;
  await writeFile(configFile, bytes);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('BRAGI_')));
  const env = { ...clean, HOME: tmp, USERPROFILE: tmp, BRAGI_CONFIG: configFile, BRAGI_ANTHROPIC_API_KEY: 'stand-in', ...extraEnv };
  const child = spawn(process.execPath, [entry, '--desktop', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  stop = () => new Promise(resolve => { if (child.exitCode !== null) return resolve(); child.once('exit', resolve); child.kill(); });
  let out = '', errors = '';
  child.stderr.on('data', d => { errors += d; });
  const origin = await new Promise((resolve, reject) => {
    child.stdout.on('data', d => { out += d; const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(out); if (m) resolve(m[1]); });
    child.on('exit', code => reject(new Error(`server exited ${code}: ${errors}`)));
  });
  const get = async url => (await fetch(origin + url)).json();
  return {
    tmp, get, out: () => out, errors: () => errors,
    // What the page is told is chosen: on the first-launch screen, and by the settings screen about the running process.
    chosen: async () => [(await get('/api/setup')).agent ?? null, (await get('/api/settings')).agent.mode],
    async untouched() {
      assert.deepEqual(await readdir(path.dirname(configFile)).then(names => names.filter(n => n.startsWith('bragi.config'))), ['bragi.config.json']);
      assert.equal(await readFile(configFile, 'utf8'), bytes, 'the settings file is byte for byte what it was');
      assert.equal((await get('/api/setup')).needed, false);
      assert.deepEqual((await get('/api/dashboard')).drafts.map(d => d.title), ['A']);
    },
  };
}

for (const [label, settings, chosen] of [
  ['codex', { agent: 'codex' }, ['codex', 'codex']],
  ['codex with model', { provider: { id: 'codex-cli', model: 'gpt-6.3-astra' } }, ['codex', 'codex']],
  ['no agent', {}, [null, null]],
  ['claude with its program', { agent: 'claude', claudeBin: '/somewhere/claude' }, ['claude', 'claude']],
  ['claude without its program', { agent: 'claude' }, ['claude', 'claude']],
  ['anthropic', { agent: 'anthropic' }, ['anthropic', 'anthropic']],
  // The runs server is not one of the two choices the screens offer.
  ['hermes', { agent: 'hermes' }, [null, null]],
]) {
  test(`an earlier settings file (${label}) opens as before and is not rewritten`, async t => {
    const app = await boot(t, settings);
    assert.deepEqual(await app.chosen(), chosen);
    await app.untouched();
    assert.doesNotMatch(app.out(), /settings:/);
  });
}

test('an unknown top-level key is warned about on stdout and nothing is moved aside', async t => {
  const app = await boot(t, { agent: 'anthropic', futureFeature: { enabled: true } });
  assert.deepEqual(await app.chosen(), ['anthropic', 'anthropic']);
  await app.untouched();
  assert.match(app.out(), /settings: unknown setting "futureFeature" is ignored/);
  // The desktop shell reads anything on stderr during startup as a failure to start.
  assert.equal(app.errors(), '');
});

for (const id of ['future-agent-v9', 'agy-cli']) {
  test(`a provider this version cannot run (${id}) opens with nothing chosen`, async t => {
    const app = await boot(t, { agent: 'claude', provider: { id, model: null, baseUrl: null } });
    assert.deepEqual(await app.chosen(), [null, null]);
    await app.untouched();
    assert.ok(app.out().includes(`settings: provider "${id}" is not supported by this version`), app.out());
    assert.equal(app.errors(), '');
  });
}

test('a provider this version knows is used', async t => {
  const app = await boot(t, { provider: { id: 'anthropic' } });
  assert.deepEqual(await app.chosen(), ['anthropic', 'anthropic']);
  await app.untouched();
});

// The server copies the notes in the background after it starts listening. A test that ends before that copy finishes must
// stop the server before it removes the folder: removing first races the copy (ENOTEMPTY on Windows), and a failed hook
// skips the ones after it, which left the server running and the test file waiting on it.
test('a test server that ends during its startup copy is stopped before its folder is removed', async t => {
  let tmp;
  await t.test('server', async st => { tmp = (await boot(st, {}, {}, 3000)).tmp; });
  await new Promise(resolve => setTimeout(resolve, 300));
  await assert.rejects(stat(tmp), { code: 'ENOENT' }, 'nothing wrote into the folder after it was removed');
});

test('a new id in BRAGI_AGENT is understood by the running app', async t => {
  const app = await boot(t, { agent: 'anthropic' }, { BRAGI_AGENT: 'claude-cli' });
  assert.deepEqual(await app.chosen(), ['anthropic', 'claude']);
});

for (const [label, content] of [['not JSON', '{ nope'], ['workspaces of the wrong shape', '{"scope":{"kind":"folder","folders":"all"}}'], ['a provider of the wrong shape', '{"provider":{"id":7}}']]) {
  test(`a file that is broken (${label}) is still kept aside`, async t => {
    const app = await boot(t, content);
    const setup = await app.get('/api/setup');
    assert.deepEqual([setup.needed, setup.settingsReset], [true, true]);
  });
}

test('a new id in BRAGI_AGENT is understood by a server started with flags too', async t => {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('BRAGI_')));
  const run = path.resolve(import.meta.dirname, 'fixtures/run');
  const child = spawn(process.execPath, [entry, '--run', run, '--port', '0'], { env: { ...clean, BRAGI_AGENT: 'claude-cli' }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => new Promise(resolve => { if (child.exitCode !== null) return resolve(); child.once('exit', resolve); child.kill(); }));
  let out = '', errors = '';
  child.stderr.on('data', d => { errors += d; });
  const origin = await new Promise((resolve, reject) => {
    child.stdout.on('data', d => { out += d; const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(out); if (m) resolve(m[1]); });
    child.on('exit', code => reject(new Error(`server exited ${code}: ${errors}`)));
  });
  assert.deepEqual(await (await fetch(`${origin}/api/edits/enabled`)).json(), { enabled: true, agent: 'claude' });
});
