// A saved settings file can outlive its folder: the writer moves, renames or deletes it, or unmounts the drive. The desktop
// server must still start, show the welcome screen with a notice that names only the folder, and let the writer choose again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const entry = path.resolve(import.meta.dirname, '../server.mjs');
const posixOnly = process.platform === 'win32' || process.getuid?.() === 0;
// The exact settings file from the crash report, with the folder moved somewhere that does not exist.
const REPORTED = { layout: 'plain', vault: '/nonexistent/t5r/notes', drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', agent: 'claude', lang: 'ja' };

async function boot(t, config) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-missing-'));
  // One hook, in this order: the server may still be copying the notes into tmp, and a hook that fails skips the rest.
  let stop = async () => {};
  t.after(async () => { await stop(); await rm(tmp, { recursive: true, force: true }); });
  const home = path.join(tmp, 'home');
  const configFile = path.join(home, 'Library', 'Bragi', 'bragi.config.json');
  await mkdir(path.dirname(configFile), { recursive: true });
  const write = typeof config === 'function' ? await config(home) : config;
  await writeFile(configFile, typeof write === 'string' ? write : JSON.stringify(write));
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('BRAGI_'))), HOME: home, USERPROFILE: home, BRAGI_CONFIG: configFile, BRAGI_ANTHROPIC_API_KEY: 'stand-in' };
  const child = spawn(process.execPath, [entry, '--desktop', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  stop = () => new Promise(resolve => { if (child.exitCode !== null) return resolve(); child.once('exit', resolve); child.kill(); });
  let errors = '';
  child.stderr.on('data', d => { errors += d; });
  const origin = await new Promise((resolve, reject) => {
    child.stdout.on('data', d => { const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(String(d)); if (m) resolve(m[1]); });
    child.on('exit', code => reject(new Error(`server exited ${code}: ${errors}`)));
  });
  const send = async (method, url, body) => {
    const response = await fetch(origin + url, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) }) });
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text || 'null') };
  };
  return { tmp, home, configFile, child, errors: () => errors, get: url => send('GET', url), post: (url, body) => send('POST', url, body) };
}

const noticeOf = async api => {
  const setup = await api.get('/api/setup');
  assert.equal(setup.status, 200, setup.text);
  assert.equal(setup.body.needed, true);
  return setup;
};

test('the reported settings file starts the welcome screen with a notice naming only the folder', async t => {
  const api = await boot(t, REPORTED);
  assert.deepEqual((await api.get('/api/mode')).body.setup, true);
  const setup = await noticeOf(api);
  assert.deepEqual(setup.body.missingFolder, { name: 'notes', reason: 'not_found' });
  assert.ok(!setup.text.includes('nonexistent'), 'the saved path is never sent to the page');
  assert.equal(setup.body.agent, 'claude', 'the saved agent is offered again');
  assert.deepEqual(JSON.parse(await readFile(api.configFile, 'utf8')), REPORTED, 'the settings file is left as it was');
  assert.equal((await api.get('/api/dashboard')).body.error, 'Setup needed');
});

test('a folder that became a file is told apart', async t => {
  const api = await boot(t, async home => { await mkdir(home, { recursive: true }); await writeFile(path.join(home, 'notes'), 'x'); return { ...REPORTED, vault: path.join(home, 'notes') }; });
  assert.deepEqual((await noticeOf(api)).body.missingFolder, { name: 'notes', reason: 'not_directory' });
});

test('a link to a folder that is gone reads as not found', { skip: posixOnly }, async t => {
  const api = await boot(t, async home => { await mkdir(home, { recursive: true }); await symlink(path.join(home, 'gone'), path.join(home, 'notes')); return { ...REPORTED, vault: path.join(home, 'notes') }; });
  assert.deepEqual((await noticeOf(api)).body.missingFolder, { name: 'notes', reason: 'not_found' });
});

test('a folder Bragi may not read is told apart', { skip: posixOnly }, async t => {
  let locked;
  const api = await boot(t, async home => { locked = path.join(home, 'notes'); await mkdir(locked, { recursive: true }); await chmod(locked, 0); return { ...REPORTED, vault: locked }; });
  t.after(() => chmod(locked, 0o755).catch(() => {}));
  assert.deepEqual((await noticeOf(api)).body.missingFolder, { name: 'notes', reason: 'unreadable' });
});

test('a settings file that is not JSON is kept aside and the app starts fresh', async t => {
  const broken = '{"layout":"plain","vault":';
  const api = await boot(t, broken);
  const setup = await noticeOf(api);
  assert.equal(setup.body.settingsReset, true);
  assert.equal(setup.body.missingFolder, undefined);
  const dir = path.dirname(api.configFile);
  const kept = (await readdir(dir)).filter(name => name.startsWith('bragi.config.broken-'));
  assert.equal(kept.length, 1, 'one backup of the broken file');
  assert.equal(await readFile(path.join(dir, kept[0]), 'utf8'), broken, 'the backup holds the original bytes');
  assert.deepEqual(JSON.parse(await readFile(api.configFile, 'utf8')), {});
});

test('a chosen subfolder that is gone still opens the list', async t => {
  const api = await boot(t, async home => {
    const notes = path.join(home, 'notes');
    await mkdir(path.join(notes, 'kept'), { recursive: true });
    await writeFile(path.join(notes, 'kept', 'a.md'), '# A\n\nbody\n');
    return { ...REPORTED, vault: notes, scope: { kind: 'folder', folders: ['kept', 'gone'] } };
  });
  const list = await api.get('/api/dashboard');
  assert.equal(list.status, 200, list.text);
  assert.deepEqual(list.body.drafts.map(d => d.title), ['A']);
});

test('the folder disappearing while the app runs returns to the welcome screen, and the sample recovers', async t => {
  let notes;
  const api = await boot(t, async home => {
    notes = path.join(home, 'notes');
    await mkdir(notes, { recursive: true });
    await writeFile(path.join(notes, 'a.md'), '# A\n\nbody\n');
    return { ...REPORTED, vault: notes, author: 'Sam' };
  });
  assert.equal((await api.get('/api/dashboard')).status, 200);
  await rm(notes, { recursive: true, force: true });
  const gone = await api.get('/api/dashboard');
  assert.equal(gone.status, 409, gone.text);
  assert.equal(gone.body.code, 'missingFolder');
  assert.deepEqual(gone.body.missingFolder, { name: 'notes', reason: 'not_found' });
  assert.ok(!gone.text.includes(api.home), 'the path is never sent to the page');
  assert.equal(api.child.exitCode, null, 'the server is still running');
  assert.equal((await api.get('/api/mode')).body.setup, true);
  assert.deepEqual((await noticeOf(api)).body.missingFolder, { name: 'notes', reason: 'not_found' });

  const done = await api.post('/api/setup', { sample: true, agent: 'anthropic', lang: 'ja' });
  assert.equal(done.status, 200, done.text);
  const saved = JSON.parse(await readFile(api.configFile, 'utf8'));
  assert.equal(saved.vault, path.join(await import('node:fs/promises').then(fs => fs.realpath(api.home)), 'Documents', 'Bragi'));
  assert.equal(saved.lang, 'ja');
  assert.equal(saved.author, 'Sam', 'a preference the screen does not ask about is kept');
  assert.equal(saved.agent, 'anthropic');
  const setup = await api.get('/api/setup');
  assert.equal(setup.body.needed, false);
  assert.equal(setup.body.missingFolder, undefined);
  const list = await api.get('/api/dashboard');
  assert.equal(list.status, 200, list.text);
  assert.ok(list.body.drafts.length >= 1);
});

test('the reported settings file recovers by choosing another folder', async t => {
  let other;
  const api = await boot(t, async home => { other = path.join(home, 'writing'); await mkdir(other, { recursive: true }); await writeFile(path.join(other, 'b.md'), '# B\n\nbody\n'); return REPORTED; });
  await noticeOf(api);
  const done = await api.post('/api/setup', { folder: other, scope: { kind: 'folder', folders: [''] }, agent: 'anthropic', lang: 'ja' });
  assert.equal(done.status, 200, done.text);
  assert.equal((await api.get('/api/setup')).body.missingFolder, undefined);
  const list = await api.get('/api/dashboard');
  assert.equal(list.status, 200, list.text);
  assert.deepEqual(list.body.drafts.map(d => d.title), ['B']);
  assert.equal(JSON.parse(await readFile(api.configFile, 'utf8')).lang, 'ja');
});
