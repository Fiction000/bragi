// A SecretStore for tests: it keeps nothing outside memory and records each key it is given, so no test touches the
// Keychain or the desktop app's encrypted files. `fail` makes every save throw that error instead.
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { brokerBackend, createSecretStore } from '../../secrets.mjs';
import { fakeSafeStorage } from '../../../desktop/test/fake-safe-storage.mjs';

const { createSecretBroker, attachSecretBroker } = createRequire(import.meta.url)('../../../desktop/secret-broker.cjs');

export function testSecrets({ stored = [], fail = null } = {}) {
  return createSecretStore({
    backend: {
      canPersist: async () => true,
      get: async () => null,
      set: async (_account, value) => { if (fail) throw fail; stored.push(value); },
      remove: async () => {},
    },
  });
}

/**
 * The desktop store on Windows and Linux, end to end in memory: the server's store, a channel as parentPort gives it, and
 * the app's real broker over a stand-in safeStorage. The same `storage` and `dir` again is the app started again.
 */
export function brokerSecrets({ dir, storage = fakeSafeStorage(), platform = 'win32' }) {
  const server = new EventEmitter(), main = new EventEmitter();
  main.postMessage = message => queueMicrotask(() => server.emit('message', message));
  attachSecretBroker(main, createSecretBroker({ safeStorage: storage, dir, platform }));
  const channel = { send: message => queueMicrotask(() => main.emit('message', message)), listen: fn => server.on('message', fn) };
  return { store: createSecretStore({ backend: brokerBackend(channel) }), storage };
}
