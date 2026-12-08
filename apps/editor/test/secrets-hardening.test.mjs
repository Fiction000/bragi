// The A3-5 gate review's four non-blocking findings, each as the ordering that broke it: a stored key read while another
// is set or removed, a broker channel that throws on send, a removed or replaced store whose old key the registry kept,
// and a process forked with IPC by something other than the desktop app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { brokerBackend, createSecretStore, desktopChannel, useSecrets } from '../secrets.mjs';
import { resolveAgent } from '../providers/registry.mjs';

const OLD = 'bragi-canary-o1dk3y0123456789abcdef';
const NEW = 'bragi-canary-n3wk3y0123456789abcdef';

/** A backend whose reads wait until the test lets them go, so a set or remove can land in between. */
function heldBackend(initial) {
  let value = initial;
  const held = [];
  return {
    held,
    canPersist: async () => true,
    get: () => { const read = value; return new Promise(resolve => held.push(() => resolve(read))); },
    set: async (_account, next) => { value = next; },
    remove: async () => { value = null; },
    peek: () => value,
  };
}

test('a stored key read while a new one is set does not bring the old one back', async () => {
  const backend = heldBackend(OLD);
  const store = createSecretStore({ backend });
  const reading = store.get('anthropic-api-key');
  await store.set('anthropic-api-key', NEW);
  backend.held.shift()();
  assert.equal(await reading, NEW);
  assert.equal(await store.get('anthropic-api-key'), NEW);
  assert.equal(store.chosen('anthropic-api-key'), NEW, 'the key chosen on screen stays chosen');
});

test('a stored key read while it is removed does not come back', async () => {
  const backend = heldBackend(OLD);
  const store = createSecretStore({ backend });
  const reading = store.get('anthropic-api-key');
  await store.remove('anthropic-api-key');
  backend.held.shift()();
  assert.equal(await reading, null);
  // The next read asks the backend again instead of answering from memory.
  const again = store.get('anthropic-api-key');
  backend.held.shift()();
  assert.equal(await again, null);
  assert.equal(store.peek('anthropic-api-key'), null);
});

test('a broker channel that throws on send fails at once, with a code, and leaves no timer behind', async () => {
  const backend = brokerBackend({ send: () => { throw new Error('channel closed'); }, listen: () => {} }, { timeoutMs: 60_000 });
  const started = Date.now();
  await assert.rejects(backend.get('anthropic-api-key'), error => error.code === 'secretStore' && !/channel closed/.test(error.message));
  assert.ok(Date.now() - started < 1000, 'not after the time limit');
  // A pending timer of 60 s would keep this test process alive; node:test would report it as still running.
});

test('the registry reads the key through the store each time: a removed key and a replaced store are seen at once', async () => {
  const env = { BRAGI_AGENT: 'anthropic' };
  try {
    const first = createSecretStore({ backend: { ...heldBackend(OLD) } });
    useSecrets(first);
    assert.ok(resolveAgent(env), 'the stored key runs the agent');
    await first.remove('anthropic-api-key');
    assert.throws(() => resolveAgent(env), error => error.status === 503, 'no key once it is removed');

    useSecrets(createSecretStore({ backend: { ...heldBackend(OLD) } }));
    assert.ok(resolveAgent(env));
    useSecrets(createSecretStore({ backend: { ...heldBackend(null) } }));
    assert.throws(() => resolveAgent(env), error => error.status === 503, 'a store without a key has none, whatever the last one had');
  } finally { useSecrets(null); }
});

test('only the desktop app\'s server takes its IPC channel as the key broker', () => {
  const forked = { send: () => true, on: () => {} };
  assert.equal(desktopChannel(forked, {}), null, 'a process forked with IPC by anything else asks nobody');
  assert.equal(desktopChannel(forked, { BRAGI_DESKTOP_TOKEN: '' }), null);
  assert.ok(desktopChannel(forked, { BRAGI_DESKTOP_TOKEN: 'from-the-app' }), 'the app starts its server with the token');
  assert.ok(desktopChannel({ parentPort: { postMessage: () => {}, on: () => {} } }, {}), 'an Electron utility process has only the app on its port');
  assert.equal(desktopChannel({}, { BRAGI_DESKTOP_TOKEN: 'x' }), null, 'no channel at all');
});
