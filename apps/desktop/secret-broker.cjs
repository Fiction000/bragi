'use strict';
// The desktop app's key store on Windows and Linux. safeStorage works only in the main process, so the server (a utility
// process) asks for each read and write by message, and this keeps one encrypted file per key under userData/secrets.
// Nothing here ever writes a key in the clear: without real encryption (Linux's basic_text, or none) a write is refused.
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const REQUEST = 'bragi:secret-request';
const REPLY = 'bragi:secret-reply';
// The account becomes a file name, so only lowercase words joined by single hyphens pass: no dot, separator or drive.
const ACCOUNT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// The same shape the server checks; a value of any other shape is not a key Bragi asked to keep.
const VALUE = /^[A-Za-z0-9_-]{20,300}$/;

const validAccount = account => typeof account === 'string' && account.length <= 64 && ACCOUNT.test(account);

function createSecretBroker({ safeStorage, dir, platform = process.platform }) {
  const encrypts = () => safeStorage.isEncryptionAvailable() && !(platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text');
  const file = account => path.join(dir, `${account}.bin`);

  async function write(account, value) {
    const data = safeStorage.encryptString(value);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    // Written whole beside the old file, then renamed over it: a crash leaves the old key or the new one, never half.
    const temporary = path.join(dir, `.${account}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
      await fs.writeFile(temporary, data, { mode: 0o600, flag: 'wx' });
      await fs.rename(temporary, file(account));
    } catch (error) { await fs.rm(temporary, { force: true }); throw error; }
  }

  async function read(account) {
    let data;
    try { data = await fs.readFile(file(account)); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    return safeStorage.decryptString(data);
  }

  const ops = {
    status: async () => ({ ok: true, value: encrypts() }),
    get: async ({ account }) => ({ ok: true, value: encrypts() ? await read(account) : null }),
    set: async ({ account, value }) => {
      if (typeof value !== 'string' || !VALUE.test(value)) return { ok: false, code: 'badKey' };
      if (!encrypts()) return { ok: false, code: 'noSecureStorage' };
      await write(account, value);
      return { ok: true };
    },
    remove: async ({ account }) => { await fs.rm(file(account), { force: true }); return { ok: true }; },
  };

  return {
    /** One request to its reply. Errors become a code: a file system or decryption message may name a path or worse. */
    async handle(request) {
      const op = Object.hasOwn(ops, request?.op) ? ops[request.op] : null;
      if (!op) return { ok: false, code: 'badRequest' };
      if (request.op !== 'status' && !validAccount(request.account)) return { ok: false, code: 'badAccount' };
      try { return await op(request); } catch { return { ok: false, code: 'secretStore' }; }
    },
  };
}

/** Answers the server's key requests. `child` has the shape of a utility process: on('message') and postMessage. */
function attachSecretBroker(child, broker) {
  child.on('message', async message => {
    if (message?.type !== REQUEST || typeof message.id !== 'string') return;
    const reply = await broker.handle(message);
    try { child.postMessage({ type: REPLY, id: message.id, ...reply }); } catch { /* the server has gone */ }
  });
}

module.exports = { createSecretBroker, attachSecretBroker, REQUEST, REPLY };
