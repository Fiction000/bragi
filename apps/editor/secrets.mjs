// Where API keys live (I2): the system's secure storage and this process's memory. Never a file of Bragi's, the process
// environment (a child process would inherit it), a log or an answer. macOS keeps the Keychain items it always had (I5);
// the desktop app on Windows and Linux asks its main process to encrypt with Electron's safeStorage
// (apps/desktop/secret-broker.cjs); a server started from the command line only reads the environment.
import { createHash, randomUUID } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';

export const SERVICE = 'bragi';
/** One account per provider. The Anthropic one is the Keychain account Bragi has always used. */
export const ACCOUNTS = Object.freeze({ anthropic: 'anthropic-api-key', openai: 'openai-api-key', gemini: 'gemini-api-key', xai: 'xai-api-key' });
/** A self-hosted endpoint's key, named by its address's hash: two addresses never share a key, and the name says nothing of either. */
export const customAccount = baseUrl => `custom-${createHash('sha256').update(String(baseUrl)).digest('hex').slice(0, 8)}-api-key`;

// A key reaches `security -i` as one line of its command language, so a space, quote or newline would add a command.
// Every provider's keys fit this shape.
export const KEY_SHAPE = /^[A-Za-z0-9_-]{20,300}$/;
// An account becomes a Keychain account or a file name: lowercase words joined by single hyphens, nothing else.
const ACCOUNT_SHAPE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const fail = (message, status, code) => Object.assign(new Error(message), { status, code });
const NO_SECURE_STORAGE = 'This system has no secure storage for the key. Set it in the environment (BRAGI_ANTHROPIC_API_KEY) instead.';
const checkAccount = account => {
  if (typeof account !== 'string' || account.length > 64 || !ACCOUNT_SHAPE.test(account)) throw fail('That is not a key Bragi keeps', 400, 'badAccount');
};

/** macOS: the login Keychain through `security`. The key goes on its stdin, never in an argv another process can read. */
export function keychainBackend({ run = execFile, runSync = execFileSync } = {}) {
  const find = account => ['find-generic-password', '-s', SERVICE, '-a', account, '-w'];
  return {
    canPersist: async () => true,
    // The registry resolves an agent synchronously; this is the read it has always made.
    peek(account) {
      try { return String(runSync('security', find(account), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 })).trim() || null; } catch { return null; }
    },
    get: account => new Promise(resolve => {
      run('security', find(account), { encoding: 'utf8', timeout: 5000 }, (error, stdout) => resolve(error ? null : String(stdout).trim() || null));
    }),
    set: (account, value) => new Promise((resolve, reject) => {
      const child = run('security', ['-i'], { timeout: 10_000 }, error => (error ? reject(fail('Could not save the key to Keychain', 500, 'keychain')) : resolve()));
      // If security exits early, the write fails with EPIPE; the exit callback already reports it.
      child.stdin.on('error', () => {});
      child.stdin.end(`add-generic-password -U -s ${SERVICE} -a ${account} -w ${value}\n`);
    }),
    // 44: no such item, which is what removing wants.
    remove: account => new Promise((resolve, reject) => {
      run('security', ['delete-generic-password', '-s', SERVICE, '-a', account], { timeout: 5000 }, error => (!error || error.code === 44 ? resolve() : reject(fail('Could not remove the key from Keychain', 500, 'keychain'))));
    }),
  };
}

const REQUEST = 'bragi:secret-request';
const REPLY = 'bragi:secret-reply';

/**
 * The desktop app on Windows and Linux: each operation is a message to the main process, which owns safeStorage.
 * `channel` is `{ send(message), listen(fn) }`; `desktopChannel()` makes one from this process's parent port.
 */
export function brokerBackend(channel, { timeoutMs = 10_000 } = {}) {
  const waiting = new Map();
  channel.listen(message => {
    if (message?.type !== REPLY || !waiting.has(message.id)) return;
    const { resolve, timer } = waiting.get(message.id);
    waiting.delete(message.id);
    clearTimeout(timer);
    resolve(message);
  });
  const ask = (op, account, value) => new Promise((resolve, reject) => {
    const id = randomUUID();
    const timer = setTimeout(() => { waiting.delete(id); reject(fail('The app did not answer about the key', 500, 'secretStore')); }, timeoutMs);
    waiting.set(id, { resolve, timer });
    // A closed channel throws here: fail now, not when the timer runs out.
    try { channel.send({ type: REQUEST, id, op, ...(account === undefined ? {} : { account }), ...(value === undefined ? {} : { value }) }); }
    catch { clearTimeout(timer); waiting.delete(id); reject(fail('The app did not answer about the key', 500, 'secretStore')); }
  }).then(reply => {
    if (reply.ok) return reply.value ?? null;
    if (reply.code === 'noSecureStorage') throw fail(NO_SECURE_STORAGE, 400, 'noSecureStorage');
    throw fail('Could not keep the key', 500, 'secretStore');
  });
  return {
    canPersist: () => ask('status').then(Boolean, () => false),
    get: account => ask('get', account),
    set: (account, value) => ask('set', account, value).then(() => {}),
    remove: account => ask('remove', account).then(() => {}),
  };
}

/** A server started from the command line: keys come from the environment, and there is nowhere to save one. */
export const environmentBackend = Object.freeze({
  canPersist: async () => false,
  get: async () => null,
  set: async () => { throw fail(NO_SECURE_STORAGE, 400, 'noSecureStorage'); },
  remove: async () => {},
});

/**
 * The parent port of a desktop server: Electron's utility-process port, or Node's IPC channel when the server was forked
 * the way the app starts it (with BRAGI_DESKTOP_TOKEN, apps/desktop/server-process.cjs). Any other parent on an IPC
 * channel has no broker, and asking it would only wait for the time limit. null when nobody on the other end keeps keys.
 */
export function desktopChannel(proc = process, env = process.env) {
  // @ts-ignore: parentPort exists only inside an Electron utility process.
  const port = proc.parentPort;
  if (port) return { send: message => port.postMessage(message), listen: fn => port.on('message', event => fn(event.data)) };
  if (typeof proc.send === 'function' && env.BRAGI_DESKTOP_TOKEN) return { send: message => proc.send(message), listen: fn => proc.on('message', fn) };
  return null;
}

/**
 * `get`, `set` and `remove` over one backend, with what this process has read or been given held in memory. `peek` is
 * the synchronous read the registry makes; `chosen` is a key set in this process, which wins over the environment's.
 */
export function createSecretStore({ backend }) {
  const memory = new Map();
  // Bumped by every set and remove, so a read that was already waiting on the backend cannot put back what they replaced.
  const changes = new Map();
  const changed = account => changes.set(account, (changes.get(account) ?? 0) + 1);
  return {
    canPersist: () => backend.canPersist(),
    async get(account) {
      checkAccount(account);
      if (memory.has(account)) return memory.get(account).value;
      const seen = changes.get(account);
      let value = null;
      try { value = await backend.get(account); } catch { /* unreadable counts as none */ }
      if (changes.get(account) !== seen) return memory.get(account)?.value ?? null;
      if (value) memory.set(account, { value, chosen: false });
      return value || null;
    },
    async set(account, value) {
      checkAccount(account);
      if (typeof value !== 'string' || !KEY_SHAPE.test(value)) throw fail('That does not look like an API key', 400, 'badKey');
      await backend.set(account, value);
      memory.set(account, { value, chosen: true });
      changed(account);
    },
    async remove(account) {
      checkAccount(account);
      await backend.remove(account);
      memory.delete(account);
      changed(account);
    },
    peek(account) {
      checkAccount(account);
      if (memory.has(account)) return memory.get(account).value;
      const value = backend.peek?.(account) ?? null;
      if (value) memory.set(account, { value, chosen: false });
      return value;
    },
    chosen: account => (memory.get(account)?.chosen ? memory.get(account).value : null),
  };
}

/** The key a provider runs with: one chosen in this process, else the environment's, else the stored one. */
export const resolveKey = (store, account, envVar, env) => store.chosen(account) || env[envVar] || store.peek(account) || null;

const platformStore = () => createSecretStore({ backend: process.platform === 'darwin' ? keychainBackend() : environmentBackend });
let current = platformStore();
/** This process's store. */
export const defaultSecrets = () => current;
/** Desktop startup puts the broker's store here; null goes back to this platform's own. */
export const useSecrets = store => { current = store ?? platformStore(); };
