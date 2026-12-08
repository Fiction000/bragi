// The main process's side of the key store on Windows and Linux: what it writes under userData/secrets, and what it refuses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fakeSafeStorage } from './fake-safe-storage.mjs';

const { createSecretBroker, attachSecretBroker, REQUEST, REPLY } = createRequire(import.meta.url)('../secret-broker.cjs');
const CANARY = 'bragi-canary-0123456789abcdef0123';

async function withDir(body) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bragi-secrets-'));
  try { await body(path.join(dir, 'secrets'), dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

const contains = async (dir, text) => {
  const found = [];
  for (const name of await readdir(dir).catch(() => [])) if ((await readFile(path.join(dir, name))).includes(text)) found.push(name);
  return found;
};

test('a key is encrypted to <account>.bin, read back by the app started again, and removed', async () => {
  await withDir(async dir => {
    const storage = fakeSafeStorage();
    const first = createSecretBroker({ safeStorage: storage, dir, platform: 'win32' });
    assert.deepEqual(await first.handle({ op: 'set', account: 'anthropic-api-key', value: CANARY }), { ok: true });
    assert.deepEqual(await readdir(dir), ['anthropic-api-key.bin']);
    assert.deepEqual(await contains(dir, CANARY), [], 'only ciphertext is on the disk');
    if (process.platform !== 'win32') {
      assert.equal((await stat(path.join(dir, 'anthropic-api-key.bin'))).mode & 0o777, 0o600);
      assert.equal((await stat(dir)).mode & 0o777, 0o700);
    }
    const again = createSecretBroker({ safeStorage: storage, dir, platform: 'win32' });
    assert.deepEqual(await again.handle({ op: 'get', account: 'anthropic-api-key' }), { ok: true, value: CANARY });
    assert.deepEqual(await again.handle({ op: 'get', account: 'openai-api-key' }), { ok: true, value: null });
    assert.deepEqual(await again.handle({ op: 'remove', account: 'anthropic-api-key' }), { ok: true });
    assert.deepEqual(await again.handle({ op: 'get', account: 'anthropic-api-key' }), { ok: true, value: null });
    assert.deepEqual(await again.handle({ op: 'remove', account: 'anthropic-api-key' }), { ok: true }, 'removing twice is fine');
  });
});

test('a replaced key leaves one file and no temporary one behind', async () => {
  await withDir(async dir => {
    const broker = createSecretBroker({ safeStorage: fakeSafeStorage(), dir, platform: 'linux' });
    await broker.handle({ op: 'set', account: 'anthropic-api-key', value: CANARY });
    await broker.handle({ op: 'set', account: 'anthropic-api-key', value: 'second-key-0123456789abcdef' });
    assert.deepEqual(await readdir(dir), ['anthropic-api-key.bin']);
    assert.equal((await broker.handle({ op: 'get', account: 'anthropic-api-key' })).value, 'second-key-0123456789abcdef');
  });
});

test('without real encryption (Linux basic_text, or none at all) nothing is written and the refusal says why', async () => {
  for (const [platform, storage] of [['linux', fakeSafeStorage({ backend: 'basic_text' })], ['linux', fakeSafeStorage({ available: false })], ['win32', fakeSafeStorage({ available: false })]]) {
    await withDir(async (dir, parent) => {
      const broker = createSecretBroker({ safeStorage: storage, dir, platform });
      assert.deepEqual(await broker.handle({ op: 'status' }), { ok: true, value: false });
      assert.deepEqual(await broker.handle({ op: 'set', account: 'anthropic-api-key', value: CANARY }), { ok: false, code: 'noSecureStorage' });
      assert.deepEqual(await broker.handle({ op: 'get', account: 'anthropic-api-key' }), { ok: true, value: null });
      assert.ok(!storage.calls.includes('encrypt'), 'safeStorage was never asked to encrypt');
      assert.deepEqual(await readdir(parent), [], 'no secrets folder, no file, plain or not');
    });
  }
  await withDir(async dir => {
    assert.deepEqual(await createSecretBroker({ safeStorage: fakeSafeStorage(), dir, platform: 'linux' }).handle({ op: 'status' }), { ok: true, value: true });
  });
});

test('account names are a strict allow-list: no path, separator, dot or odd character reaches the file system', async () => {
  await withDir(async (dir, parent) => {
    const outside = path.join(parent, 'outside.bin');
    await writeFile(outside, 'keep');
    const broker = createSecretBroker({ safeStorage: fakeSafeStorage(), dir, platform: 'win32' });
    const bad = ['../outside', '..\\outside', 'a/b', 'a\\b', '.hidden', 'Anthropic-API-Key', 'a..b', 'C:evil', 'key\0', 'a-', '-a', '', 'x'.repeat(65), 42, null, undefined, { toString: () => 'anthropic-api-key' }];
    for (const account of bad) {
      for (const op of ['get', 'set', 'remove']) {
        assert.deepEqual(await broker.handle({ op, account, value: CANARY }), { ok: false, code: 'badAccount' }, `${op} ${String(account)}`);
      }
    }
    assert.equal(await readFile(outside, 'utf8'), 'keep');
    assert.deepEqual(await readdir(parent), ['outside.bin']);
    assert.deepEqual(await broker.handle({ op: 'list', account: 'anthropic-api-key' }), { ok: false, code: 'badRequest' });
  });
});

test('a value that is not key-shaped is refused before it is encrypted', async () => {
  await withDir(async (dir, parent) => {
    const storage = fakeSafeStorage();
    const broker = createSecretBroker({ safeStorage: storage, dir, platform: 'win32' });
    for (const value of ['short', `${CANARY}\n`, `${CANARY} -w x`, `"${CANARY}"`, 'x'.repeat(301), 123, null]) {
      assert.deepEqual(await broker.handle({ op: 'set', account: 'anthropic-api-key', value }), { ok: false, code: 'badKey' });
    }
    assert.ok(!storage.calls.includes('encrypt'));
    assert.deepEqual(await readdir(parent), []);
  });
});

test('a ciphertext that does not decrypt reads as no key, with nothing of it in the reply', async () => {
  await withDir(async dir => {
    const broker = createSecretBroker({ safeStorage: fakeSafeStorage(), dir, platform: 'win32' });
    await broker.handle({ op: 'set', account: 'anthropic-api-key', value: CANARY });
    // Another user's keystore cannot open it.
    const other = createSecretBroker({ safeStorage: fakeSafeStorage(), dir, platform: 'win32' });
    assert.deepEqual(await other.handle({ op: 'get', account: 'anthropic-api-key' }), { ok: false, code: 'secretStore' });
  });
});

test('the server process talks to the broker by message: requests are answered by id, other messages are ignored', async () => {
  await withDir(async dir => {
    const child = Object.assign(new EventEmitter(), { sent: [], postMessage(message) { this.sent.push(message); } });
    attachSecretBroker(child, createSecretBroker({ safeStorage: fakeSafeStorage(), dir, platform: 'win32' }));
    child.emit('message', { type: 'something-else', id: 'x' });
    child.emit('message', { type: REQUEST, id: 'a', op: 'set', account: 'anthropic-api-key', value: CANARY });
    child.emit('message', { type: REQUEST, op: 'get', account: 'anthropic-api-key' });
    await new Promise(resolve => setTimeout(resolve, 50));
    child.emit('message', { type: REQUEST, id: 'b', op: 'get', account: 'anthropic-api-key' });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(child.sent, [{ type: REPLY, id: 'a', ok: true }, { type: REPLY, id: 'b', ok: true, value: CANARY }]);
  });
});
