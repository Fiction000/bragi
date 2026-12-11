// PR #139 gate: interrupt() and aborted signals, packed secret-store limits, broken legacy files, close() at startup.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../server.mjs';
import { createStoreBridge } from '../store-bridge.mjs';
import { createOutboxWorker, createSecretResolver, ensureLegacyEnvEndpoint, importLegacyOutboxes, saveWebhookEndpoint } from '../webhook-outbox.mjs';

async function until(check, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function bridgeIn(t) {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-gate-')));
  const drafts = path.join(tmp, 'drafts');
  await mkdir(drafts, { recursive: true });
  const bridge = createStoreBridge({ vaultRoot: drafts, storeDir: path.join(tmp, 'state'), onWarning: () => {} });
  t.after(async () => { await bridge.close(); await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  ensureLegacyEnvEndpoint(bridge.store());
  return { tmp, drafts, bridge };
}

const finalized = (bridge, slug, hash) => bridge.enqueueDocEvent({
  slug, event: 'doc.finalized', docMeta: { slug },
  idempotency: doc_id => ({ event: 'doc.finalized', doc_id, final_hash: hash }),
  data: { final_hash: hash, source_hash: 'b'.repeat(64), finished_at: '2026-12-11T00:00:00.000Z', write_back: 'not_applicable' },
});

const pendingFile = async (drafts, slug, hash) => {
  const file = path.join(drafts, slug, 'v1', '05_final', 'editor', 'text', 'finished-event.json');
  await mkdir(path.dirname(file), { recursive: true });
  const event = { event_id: `e-${hash.slice(0, 12)}`, event_type: 'bragi.editor.finished', article: { slug }, revision: { sha256: hash, source_sha256: 'b'.repeat(64), finished_at: '2026-12-10T00:00:00.000Z' } };
  await writeFile(file, JSON.stringify({ event, status: 'pending', attempts: 0 }));
  return file;
};

test('interrupt() mid-batch with kicks waiting: nothing is sent with the aborted signal; the next kick uses a fresh one', async t => {
  const { bridge } = await bridgeIn(t);
  const base = createSecretResolver({ secrets: { get: async () => null }, envUrl: 'http://127.0.0.1:9/hooks', envSigning: 'signing-for-the-test-1' });
  // The hosts lookup takes a while. One made after interrupt() began kicks again inside that wait (the gate's window).
  let reads = 0, interrupted = false, worker;
  const resolver = { resolveSecret: base.resolveSecret, read: async ref => {
    reads++;
    if (interrupted) { interrupted = false; void worker.kick(); }
    await new Promise(resolve => setTimeout(resolve, 20));
    return base.read(ref);
  } };
  const calls = [];
  const fetchImpl = (url, init) => {
    calls.push({ aborted: init.signal.aborted, body: JSON.parse(init.body) });
    if (calls.length > 1) return Promise.resolve(new Response(null, { status: 204 }));
    // The first hangs until aborted.
    return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
  };
  worker = createOutboxWorker({ storeNow: () => bridge.store(), resolver, fetchImpl, intervalMs: 3_600_000, onWarning: () => {} });
  t.after(() => worker.close());
  finalized(bridge, 'first', 'a'.repeat(64));
  void worker.kick();
  await until(() => calls.length === 1);
  // A second event is kicked while the first is in flight, then the store is let go.
  finalized(bridge, 'second', 'c'.repeat(64));
  void worker.kick();
  const stopping = worker.interrupt();
  interrupted = true;
  // And a kick while interrupt() waits (the 15 s timer, say).
  void worker.kick();
  await stopping;
  // Long enough for a batch begun in the window to have sent (on 4d89747 it sends to the store being closed).
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.deepEqual(calls.map(c => c.aborted), [false], 'nothing is sent with the aborted signal or after interrupt()');
  assert.equal(reads, 1, 'no batch starts while interrupting');
  const statuses = () => Object.fromEntries(bridge.store().db.prepare('SELECT status, COUNT(*) AS n FROM state.webhook_outbox GROUP BY status').all().map(r => [r.status, Number(r.n)]));
  assert.deepEqual(statuses(), { pending: 1, retry: 1 }, 'the second event is still waiting, not failed');
  await worker.kick();
  assert.deepEqual(calls.map(c => c.aborted), [false, false]);
  assert.equal(calls[1].body.data.final_hash, 'c'.repeat(64));
  assert.deepEqual(statuses(), { retry: 1, sent: 1 });
  // An interrupt while a batch is still looking up its hosts: that batch sends nothing.
  finalized(bridge, 'third', 'd'.repeat(64));
  void worker.kick();
  await worker.interrupt();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(calls.length, 2);
  assert.deepEqual(statuses(), { pending: 1, retry: 1, sent: 1 });
});

test('a URL or signing secret that grows past 300 characters once packed is refused (400) and nothing is written', async t => {
  const { bridge } = await bridgeIn(t);
  const written = [];
  const secrets = { set: async (account, value) => { written.push([account, value]); } };
  const save = body => saveWebhookEndpoint(bridge.store(), { secrets, workspaceKey: 'ws' }, { name: 'orca', eventTypes: ['review.requested'], ...body });
  // 70 characters as typed, about 600 once percent-encoded.
  const wide = `http://127.0.0.1:9/${'あ'.repeat(60)}`;
  assert.ok(wide.length <= 190);
  await assert.rejects(save({ url: wide }), error => error.status === 400 && error.code === 'badUrl');
  // 200 quotes are 400 characters once escaped as JSON.
  await assert.rejects(save({ url: 'http://127.0.0.1:9/h', signingSecret: '"'.repeat(200) }), error => error.status === 400 && error.code === 'badSecret');
  assert.deepEqual(written, []);
  // Within the limit both are kept, each a valid secret-store entry.
  await save({ url: 'http://127.0.0.1:9/h', signingSecret: 's'.repeat(200) });
  assert.equal(written.length, 2);
  for (const [, value] of written) assert.match(value, /^[A-Za-z0-9_-]{20,300}$/);
});

for (const bad of ['{broken', 'null']) test(`a finished-event.json that no longer reads (${bad}) is left as it is; the rest are taken`, async t => {
  const { drafts, bridge } = await bridgeIn(t);
  const files = { a: await pendingFile(drafts, 'kiji-a', 'a'.repeat(64)), b: await pendingFile(drafts, 'kiji-b', 'b'.repeat(64)), c: await pendingFile(drafts, 'kiji-c', 'c'.repeat(64)) };
  // Listed while whole; taking the first breaks another before it is read.
  let broken = null;
  const wrapped = {
    store: () => bridge.store(),
    enqueueDocEvent: args => {
      if (!broken) { broken = Object.keys(files).find(k => `kiji-${k}` !== args.slug); writeFileSync(files[broken], bad); }
      return bridge.enqueueDocEvent(args);
    },
  };
  const taken = await importLegacyOutboxes({ root: drafts, bridge: wrapped });
  assert.equal(taken, 2);
  assert.equal(await readFile(files[broken], 'utf8'), bad);
  for (const [key, file] of Object.entries(files)) if (key !== broken) assert.equal(JSON.parse(await readFile(file, 'utf8')).status, 'imported');
});

test('close() right after start waits for the startup import: every pending file is taken, nothing fails', async t => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-gate-close-')));
  t.after(() => rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const drafts = path.join(tmp, 'drafts');
  const files = [];
  for (let i = 0; i < 20; i++) files.push(await pendingFile(drafts, `kiji-${i}`, i.toString(16).padStart(2, '0').repeat(32)));
  const warnings = [];
  const warn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  try {
    const server = await createEditorServer({ draftsRoot: drafts, storeDir: path.join(tmp, 'state'), port: 0, github: null, taskNotesDir: null, distill: null, desktopToken: null,
      webhookUrl: 'http://127.0.0.1:9/hooks', webhookSecret: 'secret', webhookFetch: async () => new Response(null, { status: 204 }) });
    await new Promise(resolve => server.close(resolve));
  } finally { console.warn = warn; }
  assert.deepEqual(warnings.filter(w => w.startsWith('outbox:')), []);
  for (const file of files) assert.equal(JSON.parse(await readFile(file, 'utf8')).status, 'imported');
});
