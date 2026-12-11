// The editor's outbox v2: webhook endpoints whose URL and signing secret live only in the secret store, review.requested
// from the editor, doc.finalized on finish, the old finished-event.json files taken in at startup, and replay of dead
// events. Deliveries go to a stand-in fetch; nothing leaves this process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../server.mjs';
import { slugFor } from '../plain.mjs';
import { verifyWebhookSignature } from '../webhook-outbox.mjs';
import { createStoreBridge } from '../store-bridge.mjs';
import { testSecrets } from './fixtures/secret-store.mjs';

const runKey = rel => Buffer.from(rel, 'utf8').toString('base64url');
const ARTICLE = '# Title\n\nThe quick brown fox jumps.\n';
const HOOK_TOKEN = 'HOOKTOKEN7f3a9c2e5d1b8';
const SIGNING = 'signing-SECRET-4b8e1f6a9c';

async function until(check, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

/** Every byte under `dir`, as one string per file (SQLite, its WAL and journal included). */
async function filesUnder(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) out.push((await readFile(path.join(entry.parentPath ?? entry.path, entry.name))).toString('latin1'));
  }
  return out;
}

async function setup(t, { store = true, server: extra = {} } = {}) {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-pr4b-')));
  const root = path.join(tmp, 'vault'), storeDir = path.join(tmp, 'state');
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, 'post.md'), ARTICLE);
  const sent = [];
  const receiver = { status: 200 };
  const webhookFetch = async (url, init) => {
    sent.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body), raw: init.body });
    return new Response(null, { status: receiver.status });
  };
  const stored = [];
  const server = await createEditorServer({
    draftsRoot: path.join(root, '.bragi', 'runs'), ledgerDir: path.join(root, '.bragi', 'ledger'), plainRoot: root, scope: null,
    storeDir: store ? storeDir : null, port: 0, github: null, taskNotesDir: null, distill: null, desktopToken: null, webhookUrl: undefined,
    webhookFetch, secretStore: testSecrets({ stored }), ...extra,
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body !== undefined ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  const post = (url, body) => api(url, { method: 'POST', body: JSON.stringify(body) });
  const close = () => new Promise(resolve => server.close(resolve));
  let closed = false;
  t.after(async () => { if (!closed) await close(); await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  await server.outboxStartup;
  await api('/api/dashboard');
  const base = `/r/${runKey(`${slugFor('post.md')}/v1`)}`;
  const draft = async () => (await api(`${base}/api/drafts/text`)).json();
  return { tmp, root, storeDir, api, post, base, draft, sent, receiver, stored, close: async () => { closed = true; await close(); } };
}

const hooks = async api => (await api('/api/webhooks')).json();

test('a registered URL and signing secret reach neither state.sqlite nor any answer: only that they are kept', async t => {
  const { api, post, storeDir, stored, close } = await setup(t);
  const url = `http://127.0.0.1:9/hooks/${HOOK_TOKEN}`;
  const saved = await post('/api/webhooks', { name: 'orca', url, signingSecret: SIGNING, eventTypes: ['review.requested'] });
  const savedText = await saved.text();
  assert.equal(saved.status, 200, savedText);
  const listed = await api('/api/webhooks');
  const listedText = await listed.text();
  for (const text of [savedText, listedText]) {
    assert.ok(!text.includes(HOOK_TOKEN) && !text.includes(SIGNING) && !text.includes('127.0.0.1:9'), 'no answer repeats the URL or the secret');
  }
  const { endpoints, outbox } = JSON.parse(listedText);
  assert.equal(endpoints.length, 1);
  assert.deepEqual({ ...endpoints[0], endpoint_id: 'x' }, { endpoint_id: 'x', name: 'orca', event_types: ['review.requested'], enabled: true, legacy_v1: false, has_url: true, has_signing_secret: true });
  assert.deepEqual(outbox, { pending: 0, sending: 0, retry: 0, sent: 0, dead: 0 });
  assert.equal(stored.length, 2, 'both went to the secret store');
  await close();
  const files = await filesUnder(storeDir);
  assert.ok(files.length > 0);
  for (const bytes of files) assert.ok(!bytes.includes(HOOK_TOKEN) && !bytes.includes(SIGNING), 'the store files never hold the URL or the secret');
  assert.ok(files.some(bytes => bytes.includes('secret:webhook-')), 'the row names where they are kept');
});

test('a host other than this computer needs https and the explicit allowance; then it is delivered to', async t => {
  const { api, post, base, draft, sent } = await setup(t);
  const remote = `https://hooks.example.test/h/${HOOK_TOKEN}`;
  const refused = await post('/api/webhooks', { name: 'remote', url: remote, eventTypes: ['review.requested'] });
  assert.equal(refused.status, 400);
  assert.ok(!(await refused.text()).includes(HOOK_TOKEN));
  assert.equal((await post('/api/webhooks', { name: 'remote', url: remote.replace('https:', 'http:'), allowHttpsHost: true, eventTypes: ['review.requested'] })).status, 400);
  assert.deepEqual((await hooks(api)).endpoints, [], 'nothing was registered by a refusal');
  assert.equal((await post('/api/webhooks', { name: 'remote', url: remote, allowHttpsHost: true, eventTypes: ['review.requested'] })).status, 200);
  assert.equal((await hooks(api)).endpoints[0].allowed_host, 'hooks.example.test');
  const d = await draft();
  assert.equal((await post(`${base}/api/drafts/text/request-review`, { baseRevision: d.revision })).status, 200);
  await until(() => sent.length === 1);
  assert.equal(sent[0].url, remote);
});

test('request-review: a stale revision queues nothing (409); the current one is delivered as review.requested with the MCP address', async t => {
  const { api, post, base, draft, sent } = await setup(t);
  assert.equal((await post('/api/webhooks', { name: 'orca', url: `http://127.0.0.1:9/hooks/${HOOK_TOKEN}`, signingSecret: SIGNING, eventTypes: ['review.requested'] })).status, 200);
  const d = await draft();
  const stale = await post(`${base}/api/drafts/text/request-review`, { baseRevision: 'not-the-revision' });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).revision, d.revision);
  assert.deepEqual((await hooks(api)).outbox, { pending: 0, sending: 0, retry: 0, sent: 0, dead: 0 });
  assert.equal((await post(`${base}/api/drafts/text/request-review`, { baseRevision: d.revision, kind: 'nope' })).status, 400);

  const ok = await post(`${base}/api/drafts/text/request-review`, { baseRevision: d.revision, instructions: '見出しを見て' });
  assert.equal(ok.status, 200);
  const answer = await ok.json();
  assert.match(answer.requestId, /^rq_[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.deepEqual({ queued: answer.queued, skipped: answer.skipped, activeEndpoints: answer.activeEndpoints }, { queued: 1, skipped: 0, activeEndpoints: 1 });
  await until(() => sent.length === 1);
  const [{ headers, body, raw }] = sent;
  assert.equal(headers['X-Bragi-Event'], 'review.requested');
  assert.match(headers['Idempotency-Key'], new RegExp(`^review:doc_[0-9A-HJKMNP-TV-Z]{26}:[0-9a-f]{64}:${answer.requestId}$`));
  assert.match(headers['X-Bragi-Signature-256'], /^sha256=[0-9a-f]{64}$/);
  assert.equal(body.event, 'review.requested');
  assert.deepEqual(body.mcp, { http_url: 'http://127.0.0.1:4328/mcp', server_name: 'writing-local-editor' });
  assert.equal(body.data.request_id, answer.requestId);
  assert.equal(body.data.base_revision, d.revision);
  assert.equal(body.data.kind, 'copy-review');
  assert.equal(body.data.instructions, '見出しを見て');
  assert.ok(!raw.includes(path.sep + 'vault'), 'no path of this machine in the event');
  await until(async () => (await hooks(api)).outbox.sent === 1);
});

test('request-review without the sidecar store answers 503 and queues nothing', async t => {
  const { post, base, draft } = await setup(t, { store: false });
  const d = await draft();
  assert.equal((await post(`${base}/api/drafts/text/request-review`, { baseRevision: d.revision })).status, 503);
});

test('finishing queues doc.finalized with the final hash and delivers it', async t => {
  const { post, base, draft, sent } = await setup(t);
  assert.equal((await post('/api/webhooks', { name: 'orca', url: `http://127.0.0.1:9/hooks/${HOOK_TOKEN}`, eventTypes: ['doc.finalized'] })).status, 200);
  const d = await draft();
  const finished = await post(`${base}/api/drafts/text/finish`, { baseRevision: d.revision });
  assert.equal(finished.status, 200);
  const record = await finished.json();
  await until(() => sent.length === 1);
  assert.equal(sent[0].body.event, 'doc.finalized');
  assert.equal(sent[0].body.data.final_hash, record.finalSha256);
  assert.equal(sent[0].body.data.source_hash, record.sourceSha256);
  assert.equal(sent[0].body.data.write_back, 'written');
  assert.equal(sent[0].headers['Idempotency-Key'], `finalized:${sent[0].body.doc_id}:${record.finalSha256}`);
});

test('at startup a pending finished-event.json is taken into the outbox once, for BRAGI_WEBHOOK_URL as a legacy_v1 endpoint', async t => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-pr4b-legacy-')));
  t.after(() => rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const drafts = path.join(tmp, 'drafts'), storeDir = path.join(tmp, 'state');
  const file = path.join(drafts, 'kiji', 'v1', '05_final', 'editor', 'text', 'finished-event.json');
  await mkdir(path.dirname(file), { recursive: true });
  const event = { schema_version: 1, event_id: '6f1c1b1e-0000-4000-8000-000000000001', event_type: 'bragi.editor.finished', occurred_at: '2026-12-10T00:00:00.000Z', source: 'bragi',
    article: { slug: 'kiji', medium: 'note' }, editor_run: { key: 'v1', target_id: 'text', version: 'v1' }, revision: { sha256: 'a'.repeat(64), source_sha256: 'b'.repeat(64), finished_at: '2026-12-10T00:00:00.000Z' }, artifact_ref: 'kiji/v1/05_final/editor/text/nat-final.md', actor: 'author' };
  await writeFile(file, JSON.stringify({ event, status: 'pending', attempts: 0 }));
  const sent = [];
  const start = () => createEditorServer({ draftsRoot: drafts, storeDir, port: 0, github: null, taskNotesDir: null, distill: null, desktopToken: null,
    webhookUrl: 'http://127.0.0.1:9121/webhooks/bragi', webhookSecret: 'secret', webhookFetch: async (url, init) => { sent.push({ url: String(url), init }); return new Response(null, { status: 202 }); } });
  let server = await start();
  await server.outboxStartup;
  await until(() => sent.length === 1);
  const { init } = sent[0];
  const body = JSON.parse(init.body);
  assert.equal(body.event, 'doc.finalized');
  assert.equal(body.data.final_hash, 'a'.repeat(64));
  assert.equal(body.data.legacy.event_id, event.event_id);
  assert.ok(verifyWebhookSignature(Buffer.from(init.body), 'secret', { 'x-webhook-timestamp': init.headers['X-Webhook-Timestamp'], 'x-webhook-signature-v2': init.headers['X-Webhook-Signature-V2'] }), 'the old receivers\' signature checks');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).status, 'imported');
  await new Promise(resolve => server.close(resolve));
  // Started again with the same file set back to pending: the same final hash is not queued twice.
  await writeFile(file, JSON.stringify({ event, status: 'pending', attempts: 0 }));
  server = await start();
  await server.outboxStartup;
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(sent.length, 1);
  await new Promise(resolve => server.close(resolve));
});

test('replay puts dead events back and they are sent', async t => {
  const { api, post, base, draft, sent, receiver } = await setup(t);
  assert.equal((await post('/api/webhooks', { name: 'orca', url: `http://127.0.0.1:9/hooks/${HOOK_TOKEN}`, eventTypes: ['review.requested'] })).status, 200);
  receiver.status = 404;
  const d = await draft();
  assert.equal((await post(`${base}/api/drafts/text/request-review`, { baseRevision: d.revision })).status, 200);
  await until(async () => (await hooks(api)).outbox.dead === 1);
  receiver.status = 200;
  assert.equal((await post('/api/webhooks/replay', {})).status, 400);
  const replay = await post('/api/webhooks/replay', { allDead: true });
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).replayed, 1);
  await until(async () => { const { outbox } = await hooks(api); return outbox.sent === 1 && outbox.dead === 0; });
  assert.equal(sent.length, 2);
});

test('listReviewResults files each recorded review under the slug its document was opened as, parsed for scanDrafts', async t => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-pr4b-rr-')));
  const bridge = createStoreBridge({ vaultRoot: tmp, storeDir: path.join(tmp, '..', `${path.basename(tmp)}-state`), onWarning: () => {} });
  t.after(async () => { await bridge.close(); await rm(tmp, { recursive: true, force: true }); await rm(path.join(tmp, '..', `${path.basename(tmp)}-state`), { recursive: true, force: true }); });
  // A queued event files the document under its slug, as opening it in the editor does.
  const { doc_id } = bridge.enqueueDocEvent({ relativePath: 'kiji.md', slug: 'kiji', event: 'review.requested', idempotency: id => ({ event: 'review.requested', doc_id: id, base_hash: 'c'.repeat(64), request_id: 'rq_1' }), data: {} });
  bridge.store().db.prepare(`INSERT INTO state.review_results (review_result_id, doc_id, base_hash, status, author_agent, summary, findings_json, questions_json, idempotency_key, request_hash, created_at)
    VALUES ('rr_1', ?, ?, 'needs_input', 'copy-review', 's', ?, ?, 'k-00000001', 'h', '2026-12-11T00:00:00.000Z')`).run(doc_id, 'c'.repeat(64), JSON.stringify([{ id: 'E01', category: 'decision', message: 'm', decision_ref: 'D-2026-12-11-x' }]), JSON.stringify([{ id: 'Q01', question: 'q' }]));
  const map = bridge.listReviewResults({ slugForPath: slugFor });
  assert.deepEqual([...map.keys()], ['kiji']);
  assert.deepEqual(map.get('kiji'), [{ review_result_id: 'rr_1', status: 'needs_input', created_at: '2026-12-11T00:00:00.000Z', findings: [{ id: 'E01', category: 'decision', message: 'm', decision_ref: 'D-2026-12-11-x' }], questions: [{ id: 'Q01', question: 'q' }] }]);
});

test('toggle turns an endpoint off: nothing is queued for it', async t => {
  const { api, post, base, draft } = await setup(t);
  assert.equal((await post('/api/webhooks', { name: 'orca', url: `http://127.0.0.1:9/hooks/${HOOK_TOKEN}`, eventTypes: ['review.requested'] })).status, 200);
  const [{ endpoint_id }] = (await hooks(api)).endpoints;
  assert.equal((await post(`/api/webhooks/${endpoint_id}/toggle`, { enabled: false })).status, 200);
  assert.equal((await post('/api/webhooks/we_00000000000000000000000000/toggle', { enabled: false })).status, 404);
  const d = await draft();
  const answer = await (await post(`${base}/api/drafts/text/request-review`, { baseRevision: d.revision })).json();
  assert.deepEqual({ queued: answer.queued, activeEndpoints: answer.activeEndpoints }, { queued: 0, activeEndpoints: 0 });
});
