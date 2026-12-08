// SecretStore (§4.6): where an API key lives. macOS keeps the Keychain item it always had (I5); the desktop app on
// Windows and Linux asks its main process to encrypt with safeStorage; a server started from the command line only reads
// the environment. A key is never written back into the process environment (I2). The Keychain is faked at `security`'s
// argv and stdin, the desktop broker is the real one over a stand-in safeStorage: no test touches a real keystore.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { ACCOUNTS, brokerBackend, createSecretStore, customAccount, environmentBackend, keychainBackend, KEY_SHAPE, resolveKey, useSecrets } from '../secrets.mjs';
import { applyAgent, applySetup, agentStatus } from '../setup.mjs';
import { resolveAgent } from '../providers/registry.mjs';
import { fakeSafeStorage } from '../../desktop/test/fake-safe-storage.mjs';
import { brokerSecrets } from './fixtures/secret-store.mjs';

const { createSecretBroker, attachSecretBroker } = createRequire(import.meta.url)('../../desktop/secret-broker.cjs');
const CANARY = 'bragi-canary-5ecret5tore0123456789';
const NEXT = 'bragi-canary-n3xtk3y0123456789abcd';
// The desktop app starts its server with a token (server-process.cjs); only then is the IPC parent its key broker.
const TOKEN = 'desktop-token-for-this-test';
const tick = () => new Promise(resolve => setTimeout(resolve, 10));

/** `security` as execFile sees it: argv, what went to stdin, and the items it holds. */
function fakeSecurity(items = new Map()) {
  const calls = [];
  const run = (command, argv, options, done) => {
    const call = { command, argv, stdin: '' };
    calls.push(call);
    const stdin = Object.assign(new EventEmitter(), { end: text => { call.stdin = text; setImmediate(() => answer()); } });
    const account = argv[argv.indexOf('-a') + 1];
    const answer = () => {
      if (argv[0] === '-i') {
        const [, a, value] = /^add-generic-password -U -s bragi -a (\S+) -w (\S+)\n$/.exec(call.stdin) ?? [];
        if (!a) return done(Object.assign(new Error('bad'), { code: 1 }));
        items.set(a, value); return done(null, '');
      }
      if (argv[0] === 'find-generic-password') return items.has(account) ? done(null, `${items.get(account)}\n`) : done(Object.assign(new Error('not found'), { code: 44 }));
      if (argv[0] === 'delete-generic-password') return items.delete(account) ? done(null, '') : done(Object.assign(new Error('not found'), { code: 44 }));
      done(new Error('unexpected'));
    };
    if (argv[0] !== '-i') setImmediate(answer);
    return { stdin };
  };
  const runSync = (command, argv) => {
    calls.push({ command, argv, sync: true });
    const account = argv[argv.indexOf('-a') + 1];
    if (!items.has(account)) throw Object.assign(new Error('not found'), { status: 44 });
    return `${items.get(account)}\n`;
  };
  return { items, calls, backend: keychainBackend({ run, runSync }) };
}

async function withDir(body) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-secret-store-')));
  try { await body(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

const filesContaining = async (dir, text) => {
  const out = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => [])) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath ?? entry.path, entry.name);
    if ((await readFile(file)).includes(text)) out.push(path.relative(dir, file));
  }
  return out;
};

test('account names: the Anthropic one is the existing Keychain account, the others follow it, a custom one is its URL\'s hash', () => {
  assert.deepEqual(ACCOUNTS, { anthropic: 'anthropic-api-key', openai: 'openai-api-key', gemini: 'gemini-api-key', xai: 'xai-api-key' });
  const a = customAccount('https://gateway.example/v1');
  assert.match(a, /^custom-[0-9a-f]{8}-api-key$/);
  assert.equal(customAccount('https://gateway.example/v1'), a, 'the same address is the same account');
  assert.notEqual(customAccount('http://127.0.0.1:11434/v1'), a, 'another address never shares a key');
  assert.ok(!a.includes('gateway'), 'the account name says nothing of the address');
});

test('macOS: the Keychain item an older Bragi saved is read as it is, with nothing entered again (I5)', async () => {
  const keychain = fakeSecurity(new Map([['anthropic-api-key', CANARY]]));
  const store = createSecretStore({ backend: keychain.backend });
  assert.equal(await store.get(ACCOUNTS.anthropic), CANARY);
  assert.deepEqual(keychain.calls[0].argv, ['find-generic-password', '-s', 'bragi', '-a', 'anthropic-api-key', '-w']);
  assert.equal(await store.get(ACCOUNTS.openai), null);
  // The registry reads synchronously; it gets the same item.
  assert.equal(createSecretStore({ backend: keychain.backend }).peek(ACCOUNTS.anthropic), CANARY);
});

test('macOS: a key goes to the Keychain on security\'s stdin, never in its argv, and is removed again', async () => {
  const keychain = fakeSecurity();
  const store = createSecretStore({ backend: keychain.backend });
  await store.set(ACCOUNTS.openai, CANARY);
  const add = keychain.calls.find(c => c.argv[0] === '-i');
  assert.deepEqual(add.argv, ['-i']);
  assert.equal(add.stdin, `add-generic-password -U -s bragi -a openai-api-key -w ${CANARY}\n`);
  assert.ok(keychain.calls.every(c => !c.argv.join(' ').includes(CANARY)), 'the key is in no argv');
  assert.equal(keychain.items.get('openai-api-key'), CANARY);
  await store.remove(ACCOUNTS.openai);
  assert.equal(keychain.items.has('openai-api-key'), false);
  await store.remove(ACCOUNTS.openai); // not there: still fine
  assert.equal(await createSecretStore({ backend: keychain.backend }).get(ACCOUNTS.openai), null);
});

test('a value that could break out of `security -i` (space, quote, newline, control character) is refused before any store sees it', async () => {
  const keychain = fakeSecurity();
  const store = createSecretStore({ backend: keychain.backend });
  for (const value of [`${CANARY}\nadd-generic-password -s x`, `${CANARY} -w other`, `"${CANARY}"`, `'${CANARY}'`, `${CANARY}\t`, `${CANARY}\u0000`, `${CANARY}\u001b`, 'short', 'x'.repeat(301), 42, null]) {
    await assert.rejects(store.set(ACCOUNTS.anthropic, value), { code: 'badKey', status: 400 });
  }
  assert.deepEqual(keychain.calls, []);
  assert.ok(KEY_SHAPE.test(CANARY));
});

test('an account outside the allow-list is refused by every operation, before any store sees it', async () => {
  const keychain = fakeSecurity();
  const store = createSecretStore({ backend: keychain.backend });
  for (const account of ['../anthropic-api-key', 'a/b', 'a\\b', '.x', 'Anthropic-API-Key', 'a b', '-a', 'a-', 'x'.repeat(65), '', null, 7]) {
    await assert.rejects(store.get(account), { code: 'badAccount' });
    await assert.rejects(store.set(account, CANARY), { code: 'badAccount' });
    await assert.rejects(store.remove(account), { code: 'badAccount' });
    assert.throws(() => store.peek(account), { code: 'badAccount' });
  }
  assert.deepEqual(keychain.calls, []);
});

test('desktop on Windows and Linux: saved through the broker, read by the app started again, then removed; only ciphertext on disk', async () => {
  await withDir(async root => {
    const dir = path.join(root, 'userData', 'secrets');
    const storage = fakeSafeStorage();
    const first = brokerSecrets({ dir, storage });
    await first.store.set(ACCOUNTS.anthropic, CANARY);
    assert.equal(first.store.peek(ACCOUNTS.anthropic), CANARY, 'this process holds it in memory at once');
    assert.deepEqual(await readdir(dir), ['anthropic-api-key.bin']);
    assert.deepEqual(await filesContaining(root, CANARY), []);
    // Started again: a new store and a new broker, the same folder and the same OS keystore.
    const second = brokerSecrets({ dir, storage });
    assert.equal(second.store.peek(ACCOUNTS.anthropic), null, 'nothing is held before it is read');
    assert.equal(await second.store.get(ACCOUNTS.anthropic), CANARY);
    assert.equal(second.store.peek(ACCOUNTS.anthropic), CANARY);
    await second.store.remove(ACCOUNTS.anthropic);
    assert.equal(second.store.peek(ACCOUNTS.anthropic), null);
    assert.deepEqual(await readdir(dir), []);
    assert.equal(await brokerSecrets({ dir, storage }).store.get(ACCOUNTS.anthropic), null);
    assert.equal(await second.store.canPersist(), true);
  });
});

test('Linux basic_text, or no encryption at all: the key is refused with a code the screen explains, and no file is written', async () => {
  for (const storage of [fakeSafeStorage({ backend: 'basic_text' }), fakeSafeStorage({ available: false })]) {
    await withDir(async root => {
      const dir = path.join(root, 'secrets');
      const { store } = brokerSecrets({ dir, storage, platform: 'linux' });
      assert.equal(await store.canPersist(), false);
      await assert.rejects(store.set(ACCOUNTS.anthropic, CANARY), error => error.code === 'noSecureStorage' && !error.message.includes(CANARY));
      assert.equal(store.peek(ACCOUNTS.anthropic), null, 'not held either: the writer is told, not half-served');
      assert.deepEqual(await readdir(root), []);
    });
  }
});

test('a broker that never answers is a failure with a code, not a wait forever', async () => {
  const store = createSecretStore({ backend: brokerBackend({ send: () => {}, listen: () => {} }, { timeoutMs: 50 }) });
  await assert.rejects(store.set(ACCOUNTS.anthropic, CANARY), error => error.code === 'secretStore' && !error.message.includes(CANARY));
  assert.equal(await store.get(ACCOUNTS.anthropic), null);
});

test('server mode (no desktop app, not macOS): the environment is read and nothing can be saved', async () => {
  const store = createSecretStore({ backend: environmentBackend });
  assert.equal(await store.canPersist(), false);
  await assert.rejects(store.set(ACCOUNTS.anthropic, CANARY), { code: 'noSecureStorage' });
  assert.equal(await store.get(ACCOUNTS.anthropic), null);
  assert.equal(resolveKey(store, ACCOUNTS.anthropic, 'BRAGI_ANTHROPIC_API_KEY', { BRAGI_ANTHROPIC_API_KEY: CANARY }), CANARY);
});

test('a key chosen on screen wins over the environment\'s; a stored one does not', async () => {
  await withDir(async root => {
    const env = { BRAGI_ANTHROPIC_API_KEY: NEXT };
    const storage = fakeSafeStorage();
    await brokerSecrets({ dir: path.join(root, 's'), storage }).store.set(ACCOUNTS.anthropic, CANARY);
    const { store } = brokerSecrets({ dir: path.join(root, 's'), storage });
    await store.get(ACCOUNTS.anthropic);
    assert.equal(resolveKey(store, ACCOUNTS.anthropic, 'BRAGI_ANTHROPIC_API_KEY', env), NEXT, 'the environment beats a stored key, as it beat the Keychain');
    assert.equal(resolveKey(store, ACCOUNTS.anthropic, 'BRAGI_ANTHROPIC_API_KEY', {}), CANARY);
    await store.set(ACCOUNTS.anthropic, CANARY);
    assert.equal(resolveKey(store, ACCOUNTS.anthropic, 'BRAGI_ANTHROPIC_API_KEY', env), CANARY, 'the writer\'s new choice beats the environment');
  });
});

/** A settings file and a folder to set up in, and a Claude-less PATH. */
async function place(root) {
  const vault = path.join(root, 'notes');
  await mkdir(vault, { recursive: true });
  await writeFile(path.join(vault, 'a.md'), '# A\n');
  const configFile = path.join(root, 'data', 'bragi.config.json');
  await mkdir(path.dirname(configFile), { recursive: true });
  await writeFile(configFile, JSON.stringify({ layout: 'plain', vault, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', agent: 'claude' }));
  return { vault, configFile };
}

test('setup and settings keep the key in the store and this process\'s memory, never in the environment (I2)', async () => {
  await withDir(async root => {
    const { vault, configFile } = await place(root);
    const before = { ...process.env };
    const { store } = brokerSecrets({ dir: path.join(root, 'secrets') });
    const env = { PATH: path.join(root, 'nowhere') };
    await applyAgent({ configFile, agent: 'anthropic', apiKey: CANARY, env, secrets: store });
    assert.equal(env.BRAGI_ANTHROPIC_API_KEY, undefined);
    assert.ok(!JSON.stringify(env).includes(CANARY));
    assert.deepEqual((await agentStatus({ env, secrets: store })).agent.keyConfigured, true);
    await applySetup({ configFile, folder: vault, agent: 'anthropic', apiKey: NEXT, env, secrets: store, home: root });
    assert.ok(!JSON.stringify(env).includes(NEXT));
    const changed = [...new Set([...Object.keys(before), ...Object.keys(process.env)])].filter(k => process.env[k] !== before[k]);
    assert.deepEqual(changed, [], 'the process environment is as it was');
    assert.equal(store.peek(ACCOUNTS.anthropic), NEXT);
    assert.deepEqual(await filesContaining(root, CANARY), []);
    assert.deepEqual(await filesContaining(root, NEXT), []);
  });
});

test('a key that cannot be kept is refused, and the agent and settings file stay as they were', async () => {
  await withDir(async root => {
    const { configFile } = await place(root);
    const before = await readFile(configFile, 'utf8');
    const store = createSecretStore({ backend: environmentBackend });
    const env = { PATH: path.join(root, 'nowhere') };
    await assert.rejects(applyAgent({ configFile, agent: 'anthropic', apiKey: CANARY, env, secrets: store }), error => error.code === 'noSecureStorage' && error.status === 400 && !error.message.includes(CANARY));
    assert.equal(await readFile(configFile, 'utf8'), before);
    assert.equal(env.BRAGI_AGENT, undefined);
    assert.equal(env.BRAGI_ANTHROPIC_API_KEY, undefined);
  });
});

test('the agents read the key from the process store: the one chosen on screen reaches the API, with none in the environment', async () => {
  await withDir(async root => {
    const { configFile } = await place(root);
    const seen = [];
    const api = http.createServer((req, res) => { seen.push(req.headers['x-api-key']); req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ content: [{ type: 'text', text: '{}' }] })); });
    await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
    const { store } = brokerSecrets({ dir: path.join(root, 'secrets') });
    useSecrets(store);
    try {
      const env = { PATH: path.join(root, 'nowhere'), BRAGI_ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.address().port}` };
      assert.throws(() => resolveAgent({ ...env, BRAGI_AGENT: 'anthropic' }, { keychain: () => null }), { status: 503 });
      await applyAgent({ configFile, agent: 'anthropic', apiKey: CANARY, env });
      const agent = resolveAgent(env);
      const { runId } = await agent.start({ input: 'x', idempotencyKey: 'k', conversationKey: 'c' });
      for (let i = 0; i < 200 && (await agent.get(runId)).status === 'running'; i++) await tick();
      assert.deepEqual(seen, [CANARY]);
      assert.equal(env.BRAGI_ANTHROPIC_API_KEY, undefined);
    } finally { useSecrets(null); await new Promise(resolve => api.close(resolve)); }
  });
});

// The real server, started as the desktop app starts it, with the broker on the other end of its IPC channel: a key saved
// on the settings screen is there after a restart (§2.6-3: before, it lived in the process environment and was gone).
// macOS keeps the Keychain, which a test must not write, so this runs on Windows and Linux (both in CI).
test('desktop server: a key saved on screen survives a restart, with ciphertext only on disk', { skip: process.platform === 'darwin' && 'macOS uses the Keychain', timeout: 60_000 }, async () => {
  await withDir(async root => {
    const { vault, configFile } = await place(root);
    const dir = path.join(root, 'data', 'secrets');
    const storage = fakeSafeStorage();
    const seen = new Set();
    // The key's connection check (GET /v1/models) passes; every message fails, which is enough to see the key arrive.
    const api = http.createServer((req, res) => { seen.add(req.headers['x-api-key']); req.resume(); const models = req.method === 'GET' && req.url === '/v1/models'; res.writeHead(models ? 200 : 500); res.end(models ? '{"data":[]}' : '{}'); });
    await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('BRAGI_') && !/API_KEY/i.test(name))), HOME: root, USERPROFILE: root, BRAGI_CONFIG: configFile, BRAGI_DESKTOP_TOKEN: TOKEN, BRAGI_ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.address().port}` };
    const start = async () => {
      const child = spawn(process.execPath, [path.resolve(import.meta.dirname, '../server.mjs'), '--desktop', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      attachSecretBroker({ on: (event, fn) => child.on(event, fn), postMessage: message => child.send(message) }, createSecretBroker({ safeStorage: storage, dir }));
      let errors = '';
      child.stderr.on('data', d => { errors += d; });
      const origin = await new Promise((resolve, reject) => {
        child.stdout.on('data', d => { const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(String(d)); if (m) resolve(m[1]); });
        child.on('exit', code => reject(new Error(`server exited ${code}: ${errors}`)));
      });
      const send = async (method, url, body) => {
        const cookie = `bragi_desktop=${TOKEN}`;
        const response = await fetch(origin + url, { method, headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json', origin }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        return { status: response.status, text: await response.text() };
      };
      const stop = () => new Promise(resolve => { if (child.exitCode !== null) return resolve(); child.once('exit', resolve); child.kill(); });
      return { send, stop };
    };
    const ask = async server => {
      const list = JSON.parse((await server.send('GET', '/api/dashboard')).text).drafts;
      const base = `/r/${list[0].editorRuns[0].key}/api`;
      const target = JSON.parse((await server.send('GET', `${base}/targets`)).text)[0].id;
      const draft = JSON.parse((await server.send('GET', `${base}/drafts/${target}`)).text);
      return server.send('POST', `${base}/asks`, { target, revision: draft.revision, scope: { kind: 'article' }, question: 'これは何？' });
    };
    let server = await start();
    try {
      assert.equal(JSON.parse((await server.send('GET', '/api/settings')).text).agent.keyConfigured, false);
      const saved = await server.send('POST', '/api/settings/agent', { agent: 'anthropic', apiKey: CANARY });
      assert.equal(saved.status, 200, saved.text);
      assert.ok(!saved.text.includes(CANARY));
      assert.deepEqual(await readdir(dir), ['anthropic-api-key.bin']);
      await server.stop();

      server = await start();
      assert.equal(JSON.parse((await server.send('GET', '/api/settings')).text).agent.keyConfigured, true);
      const asked = await ask(server);
      assert.equal(asked.status, 202, `the agent runs after a restart, not 503: ${asked.text}`);
      for (let i = 0; i < 300 && !seen.has(CANARY); i++) await tick();
      assert.ok(seen.has(CANARY), 'the restarted server sent the saved key');
      assert.deepEqual(await filesContaining(root, CANARY), [], 'no file under the settings folder, the secrets folder or the writing folder has it');
    } finally { await server.stop(); await new Promise(resolve => api.close(resolve)); }
    assert.ok(vault);
  });
});
