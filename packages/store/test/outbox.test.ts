import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  BragiToolError, claimDueOutboxEvents, deliverOutboxBatch, enqueueWebhookEvent, listOutboxEvents, listWebhookEndpoints, openStore, replayDeadOutboxEvents,
  setWebhookEndpointEnabled, signBragiWebhook, upsertWebhookEndpoint, validateOutboxUrl, verifyBragiWebhookSignature, webhookIdempotencyKey,
  type EnqueueInput, type OutboxRow, type Store, type WebhookEvent,
} from '../src/index.ts';
import { tmpdir } from './helpers.ts';

const T0 = Date.parse('2026-12-11T00:00:00.000Z');
const URL_SECRET = 'http://127.0.0.1:9/hook?key=url-secret-zzz';
const SIGNING = 'signing-secret-value';
const SECRETS: Record<string, string> = { 'keychain:hook-url': URL_SECRET, 'keychain:hook-sign': SIGNING, 'keychain:orca-url': 'https://hooks.orca.example/bragi' };

async function fresh(t: { after: (fn: () => void) => void }): Promise<Store> {
  const store = openStore({ stateDir: path.join(await tmpdir('wle-outbox-'), 'state'), workspaceKey: 'f'.repeat(32) });
  t.after(() => store.close());
  return store;
}

const base = (over: Partial<EnqueueInput> = {}): EnqueueInput => ({
  event: 'review.requested', doc_id: 'doc_01', workspace: { id: 'ws_1', name: 'Notes' }, actor: 'author', data: { note: 'x' }, occurred_at: new Date(T0).toISOString(),
  idempotency_key: webhookIdempotencyKey({ event: 'review.requested', doc_id: 'doc_01', base_hash: 'h1', request_id: 'rq_1' }), ...over,
});

const rejectsCode = (fn: () => unknown, code: string) => assert.throws(fn, (e: unknown) => e instanceof BragiToolError && e.code === code);
const row = (store: Store, id: string) => ({ ...(store.db.prepare('SELECT * FROM state.webhook_outbox WHERE event_id = ?').get(id) as unknown as OutboxRow) });

test('idempotency keys: one shape per event', () => {
  assert.deepEqual([
    webhookIdempotencyKey({ event: 'review.requested', doc_id: 'd', base_hash: 'h', request_id: 'r' }),
    webhookIdempotencyKey({ event: 'doc.finalized', doc_id: 'd', final_hash: 'f' }),
    webhookIdempotencyKey({ event: 'proposal.accepted', proposal_id: 'p' }),
    webhookIdempotencyKey({ event: 'proposal.rejected', proposal_id: 'p' }),
    webhookIdempotencyKey({ event: 'comment.added', doc_id: 'd', comment_id: 'c' }),
  ], ['review:d:h:r', 'finalized:d:f', 'proposal:p:accepted', 'proposal:p:rejected', 'comment:d:c']);
});

test('endpoints keep only secret references; enqueue writes one frozen payload per subscribed, enabled endpoint, once per key', async t => {
  const store = await fresh(t);
  rejectsCode(() => upsertWebhookEndpoint(store, { name: 'bad', url_secret_ref: 'https://example.com/x', event_types: ['doc.finalized'] }), 'SCHEMA_INVALID');
  rejectsCode(() => upsertWebhookEndpoint(store, { name: 'bad', url_secret_ref: 'ref', event_types: [] }), 'SCHEMA_INVALID');
  const all = upsertWebhookEndpoint(store, { name: 'all', url_secret_ref: 'keychain:hook-url', signing_secret_ref: 'keychain:hook-sign', event_types: ['review.requested', 'doc.finalized', 'proposal.rejected', 'proposal.accepted', 'comment.added'] });
  const reviews = upsertWebhookEndpoint(store, { name: 'reviews', url_secret_ref: 'keychain:hook-url', event_types: ['review.requested'] });
  const off = upsertWebhookEndpoint(store, { name: 'off', url_secret_ref: 'keychain:hook-url', event_types: ['review.requested'], enabled: false });
  assert.match(all.endpoint_id, /^we_[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.equal(upsertWebhookEndpoint(store, { name: 'all', url_secret_ref: 'keychain:hook-url', event_types: ['doc.finalized'] }).endpoint_id, all.endpoint_id, 'the same name updates');
  upsertWebhookEndpoint(store, { name: 'all', url_secret_ref: 'keychain:hook-url', signing_secret_ref: 'keychain:hook-sign', event_types: ['review.requested', 'doc.finalized', 'proposal.rejected', 'proposal.accepted', 'comment.added'] });
  assert.deepEqual(listWebhookEndpoints(store).map(e => [e.name, e.enabled]).sort(), [['all', true], ['off', false], ['reviews', true]]);
  assert.doesNotMatch(JSON.stringify(store.db.prepare('SELECT * FROM state.webhook_endpoints').all()), /http|secret-value/);

  const first = enqueueWebhookEvent(store, base({ doc: { title: '記事' }, mcp: { http_url: 'http://127.0.0.1:4328/mcp', server_name: 'bragi' } }));
  assert.deepEqual(first.enqueued.map(e => e.endpoint_id).sort(), [all.endpoint_id, reviews.endpoint_id].sort());
  const again = enqueueWebhookEvent(store, base());
  assert.deepEqual([again.enqueued, again.skipped.sort()], [[], [all.endpoint_id, reviews.endpoint_id].sort()], 'a retried caller adds nothing');
  const stored = row(store, first.enqueued[0].event_id);
  const payload = JSON.parse(stored.payload_json);
  assert.deepEqual(Object.keys(payload), ['schema_version', 'event', 'event_id', 'occurred_at', 'doc_id', 'workspace', 'doc', 'actor', 'mcp', 'data']);
  assert.deepEqual([payload.schema_version, payload.event_id, stored.status, stored.attempts], [2, stored.event_id, 'pending', 0]);
  assert.match(payload.event_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

  const events: Array<[WebhookEvent, string]> = [
    ['doc.finalized', webhookIdempotencyKey({ event: 'doc.finalized', doc_id: 'doc_01', final_hash: 'f' })],
    ['proposal.accepted', webhookIdempotencyKey({ event: 'proposal.accepted', proposal_id: 'pt_1' })],
    ['proposal.rejected', webhookIdempotencyKey({ event: 'proposal.rejected', proposal_id: 'pt_1' })],
    ['comment.added', webhookIdempotencyKey({ event: 'comment.added', doc_id: 'doc_01', comment_id: 'c1' })],
  ];
  for (const [event, idempotency_key] of events) assert.equal(enqueueWebhookEvent(store, base({ event, idempotency_key })).enqueued.length, 1, event);
  assert.deepEqual(listOutboxEvents(store).map(r => r.event_type).sort(), ['comment.added', 'doc.finalized', 'proposal.accepted', 'proposal.rejected', 'review.requested', 'review.requested']);

  setWebhookEndpointEnabled(store, all.endpoint_id, false);
  assert.equal(enqueueWebhookEvent(store, base({ event: 'doc.finalized', idempotency_key: 'finalized:doc_01:g' })).enqueued.length, 0, 'a disabled endpoint gets nothing');
  rejectsCode(() => setWebhookEndpointEnabled(store, 'we_none', true), 'NOT_FOUND');
  assert.ok(off);
});

test('enqueue refuses a workspace that would reveal a path, and an MCP URL off this computer', async t => {
  const store = await fresh(t);
  upsertWebhookEndpoint(store, { name: 'a', url_secret_ref: 'ref', event_types: ['review.requested'] });
  for (const name of ['/srv/sam/notes', 'C:\\notes', 'notes/sub', '~', '..', 'D:notes', '']) {
    rejectsCode(() => enqueueWebhookEvent(store, base({ workspace: { id: 'ws_1', name } })), 'SCHEMA_INVALID');
  }
  rejectsCode(() => enqueueWebhookEvent(store, base({ workspace: { id: '/tmp/x', name: 'Notes' } })), 'SCHEMA_INVALID');
  rejectsCode(() => enqueueWebhookEvent(store, base({ doc: { title: '/srv/sam/a.md' } })), 'SCHEMA_INVALID');
  rejectsCode(() => enqueueWebhookEvent(store, base({ mcp: { http_url: 'https://evil.example/mcp', server_name: 'bragi' } })), 'SCHEMA_INVALID');
  assert.equal(listOutboxEvents(store).length, 0);
});

test('validateOutboxUrl: loopback by default, https only to named hosts, never credentials', () => {
  for (const ok of ['http://127.0.0.1:8080/h', 'http://localhost/h', 'http://[::1]:9/h', 'https://127.0.0.1/h', 'https://localhost/h', 'https://[::1]/h']) {
    assert.equal(validateOutboxUrl(ok).href, new URL(ok).href, ok);
  }
  assert.throws(() => validateOutboxUrl('http://hooks.orca.example/h', { allowedHttpsHosts: ['hooks.orca.example'] }), /https/);
  assert.throws(() => validateOutboxUrl('https://evil.example/h', { allowedHttpsHosts: ['hooks.orca.example'] }), /allowed/);
  assert.throws(() => validateOutboxUrl('https://hooks.orca.example/h'), /allowed/);
  assert.equal(validateOutboxUrl('https://Hooks.Orca.Example/h', { allowedHttpsHosts: ['HOOKS.orca.example'] }).hostname, 'hooks.orca.example');
  for (const creds of ['http://u:p@127.0.0.1/h', 'https://u@hooks.orca.example/h']) assert.throws(() => validateOutboxUrl(creds, { allowedHttpsHosts: ['hooks.orca.example'] }), /credentials/);
  assert.throws(() => validateOutboxUrl('http://127.0.0.2/h'), /https/);
  assert.throws(() => validateOutboxUrl('file:///etc/passwd'), /only http/);
  assert.throws(() => validateOutboxUrl('http://127.0.0.1/h#x'), /fragment/);
  assert.doesNotMatch((() => { try { validateOutboxUrl('http://evil.example/?token=abc'); } catch (e) { return (e as Error).message; } return ''; })(), /evil|abc/);
});

test('signatures: sha256= HMAC over "timestamp.body", constant-time, inside a 300 s window; legacy_v1 matches the editor\'s verifier', async () => {
  const body = '{"a":1}', ts = 1_800_000_000;
  const sig = signBragiWebhook('s3cret', ts, body);
  assert.match(sig, /^sha256=[0-9a-f]{64}$/);
  const verify = (over: object = {}) => verifyBragiWebhookSignature({ secret: 's3cret', timestampSec: ts, rawBody: body, signature: sig, nowSec: ts, ...over });
  assert.equal(verify(), true);
  assert.equal(verify({ rawBody: '{"a":2}' }), false, 'a changed body');
  assert.equal(verify({ secret: 'other' }), false, 'another secret');
  assert.equal(verify({ signature: sig.replace(/.$/, c => (c === '0' ? '1' : '0')) }), false, 'a changed signature');
  assert.equal(verify({ signature: sig.slice('sha256='.length) }), false, 'the prefix is required');
  assert.equal(verify({ nowSec: ts + 300 }), true);
  assert.equal(verify({ nowSec: ts + 301 }), false, 'too old');
  assert.equal(verify({ nowSec: ts - 301 }), false, 'too far ahead');
  assert.equal(verify({ timestampSec: String(ts) }), true);
  assert.equal(verify({ timestampSec: `${ts}x` }), false);

  // The legacy headers are checked by the editor's own verifier, unchanged.
  const legacyPath = path.resolve(import.meta.dirname, '../../../apps/editor/webhook-outbox.mjs');
  const legacy = await import(pathToFileURL(legacyPath).href) as { verifyWebhookSignature: (b: Buffer, s: string, h: Record<string, string>, now: number) => boolean };
  const store = openStore({ stateDir: path.join(await tmpdir('wle-outbox-'), 'state'), workspaceKey: 'f'.repeat(32) });
  try {
    upsertWebhookEndpoint(store, { name: 'legacy', url_secret_ref: 'keychain:hook-url', signing_secret_ref: 'keychain:hook-sign', event_types: ['doc.finalized'], legacy_v1: true });
    upsertWebhookEndpoint(store, { name: 'modern', url_secret_ref: 'keychain:hook-url', signing_secret_ref: 'keychain:hook-sign', event_types: ['doc.finalized'] });
    enqueueWebhookEvent(store, base({ event: 'doc.finalized', idempotency_key: 'finalized:d:f' }));
    const seen: Array<{ headers: Record<string, string>; body: string }> = [];
    await deliverOutboxBatch(store, {
      resolveSecret: ref => SECRETS[ref], now: () => T0,
      fetchImpl: (async (_url: URL, init: RequestInit) => { seen.push({ headers: init.headers as Record<string, string>, body: init.body as string }); return new Response(null, { status: 204 }); }) as typeof fetch,
    });
    assert.equal(seen.length, 2);
    for (const { headers, body: sent } of seen) {
      assert.equal(verifyBragiWebhookSignature({ secret: SIGNING, timestampSec: headers['X-Bragi-Timestamp'], rawBody: sent, signature: headers['X-Bragi-Signature-256'], nowSec: T0 / 1000 }), true);
    }
    const [withLegacy, without] = [seen.find(s => 'X-Webhook-Signature-V2' in s.headers)!, seen.find(s => !('X-Webhook-Signature-V2' in s.headers))!];
    assert.ok(withLegacy && without, 'only the legacy_v1 endpoint gets the old headers');
    const lower = Object.fromEntries(Object.entries(withLegacy.headers).map(([k, v]) => [k.toLowerCase(), v]));
    assert.match(lower['x-webhook-signature-v2'], /^[0-9a-f]{64}$/, 'raw hex, no prefix');
    assert.equal(legacy.verifyWebhookSignature(Buffer.from(withLegacy.body), SIGNING, lower, T0), true);
    assert.equal(legacy.verifyWebhookSignature(Buffer.from(withLegacy.body + ' '), SIGNING, lower, T0), false);
  } finally { store.close(); }
});

/** One endpoint, one queued event, and a fetch that answers from `answers` in order. */
async function delivery(t: { after: (fn: () => void) => void }, answers: Array<Response | Error>) {
  const store = await fresh(t);
  upsertWebhookEndpoint(store, { name: 'hook', url_secret_ref: 'keychain:hook-url', signing_secret_ref: 'keychain:hook-sign', event_types: ['review.requested'] });
  const { enqueued: [{ event_id }] } = enqueueWebhookEvent(store, base());
  const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  let clock = T0;
  const fetchImpl = (async (url: URL, init: RequestInit) => {
    calls.push({ url: String(url), headers: init.headers as Record<string, string>, body: init.body as string });
    const next = answers.shift() ?? new Response(null, { status: 200 });
    if (next instanceof Error) throw next;
    return next;
  }) as typeof fetch;
  const run = () => deliverOutboxBatch(store, { resolveSecret: ref => SECRETS[ref], fetchImpl, now: () => clock, random: () => 0.5 });
  return { store, event_id, calls, run, get: () => row(store, event_id), advance: (ms: number) => { clock += ms; }, at: () => clock };
}

test('delivery: 2xx is sent once with the documented headers and the payload stored at enqueue', async t => {
  const d = await delivery(t, [new Response('ok', { status: 202 })]);
  const payload = d.get().payload_json;
  assert.deepEqual(await d.run(), [{ event_id: d.event_id, status: 'sent', last_status: 202 }]);
  const [{ url, headers, body }] = d.calls;
  assert.equal(url, URL_SECRET);
  assert.equal(body, payload);
  assert.deepEqual(Object.keys(headers).sort(), ['Content-Type', 'Idempotency-Key', 'X-Bragi-Delivery-Id', 'X-Bragi-Event', 'X-Bragi-Signature-256', 'X-Bragi-Timestamp']);
  assert.deepEqual([headers['Idempotency-Key'], headers['X-Bragi-Delivery-Id'], headers['X-Bragi-Event'], headers['X-Bragi-Timestamp']], [base().idempotency_key, d.event_id, 'review.requested', String(T0 / 1000)]);
  assert.deepEqual([d.get().status, d.get().sent_at, d.get().attempts], ['sent', new Date(T0).toISOString(), 1]);
  assert.deepEqual(await d.run(), [], 'a sent event is not sent again');
});

test('delivery: 5xx and network failures back off and retry, 429 waits its Retry-After, the eighth failed attempt is dead', async t => {
  const d = await delivery(t, [new Response(null, { status: 503 }), new Response(null, { status: 429, headers: { 'retry-after': '120' } }), new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })]);
  await d.run();
  assert.deepEqual([d.get().status, d.get().attempts, d.get().last_status, d.get().last_error, d.get().next_retry_at], ['retry', 1, 503, 'HTTP 503', new Date(T0 + 60_000).toISOString()]);
  assert.deepEqual(await d.run(), [], 'not due yet');
  d.advance(60_000);
  await d.run();
  assert.deepEqual([d.get().status, d.get().last_status, d.get().next_retry_at], ['retry', 429, new Date(d.at() + 120_000).toISOString()]);
  d.advance(120_000);
  await d.run();
  assert.deepEqual([d.get().status, d.get().attempts, d.get().last_status, d.get().last_error], ['retry', 3, null, 'network error ECONNREFUSED']);
  assert.equal(d.get().next_retry_at, new Date(d.at() + 240_000).toISOString(), '60 s · 2^(3−1), jitter 1.0 at random 0.5');
  for (let attempt = 4; attempt <= 8; attempt++) {
    d.advance(3_600_000);
    d.calls.length = 0;
    const answers = [new Response(null, { status: 500 })];
    await deliverOutboxBatch(d.store, { resolveSecret: ref => SECRETS[ref], now: d.at, random: () => 0.5, fetchImpl: (async () => answers.shift()!) as unknown as typeof fetch });
    assert.deepEqual([d.get().attempts, d.get().status], [attempt, attempt === 8 ? 'dead' : 'retry'], `attempt ${attempt}`);
  }
});

test('delivery: 400, 401, 403, 404, 409, 410 and 413 are dead at once', async t => {
  for (const status of [400, 401, 403, 404, 409, 410, 413]) {
    const d = await delivery(t, [new Response(null, { status })]);
    await d.run();
    assert.deepEqual([d.get().status, d.get().attempts, d.get().last_status], ['dead', 1, status], String(status));
  }
});

test('delivery: a sender that died leaves a sending row that the claim after five minutes puts back; replay revives dead rows', async t => {
  const d = await delivery(t, [new Response(null, { status: 404 })]);
  assert.equal(claimDueOutboxEvents(d.store, { now: T0 }).length, 1, 'claimed, then the process dies');
  assert.equal(d.get().status, 'sending');
  assert.equal(claimDueOutboxEvents(d.store, { now: T0 + 299_999 }).length, 0, 'still within its lease');
  assert.equal(d.get().status, 'sending');
  const reclaimed = claimDueOutboxEvents(d.store, { now: T0 + 300_000 });
  assert.deepEqual([reclaimed.length, reclaimed[0]?.attempts], [1, 2], 'back to retry, then claimed again as the second attempt');
  d.store.db.prepare(`UPDATE state.webhook_outbox SET next_retry_at = ? WHERE event_id = ?`).run(new Date(T0).toISOString(), d.event_id);
  d.advance(600_000);
  await d.run();
  assert.equal(d.get().status, 'dead');

  assert.throws(() => replayDeadOutboxEvents(d.store, {}), /eventId/);
  assert.equal(replayDeadOutboxEvents(d.store, { eventId: 'nope', now: d.at() }), 0);
  assert.equal(replayDeadOutboxEvents(d.store, { eventId: d.event_id, now: d.at() }), 1);
  assert.deepEqual([d.get().status, d.get().attempts, d.get().last_error], ['pending', 0, null]);
  await d.run();
  assert.equal(d.get().status, 'sent');
  assert.equal(replayDeadOutboxEvents(d.store, { allDead: true }), 0, 'only dead rows are replayed');
  assert.deepEqual(listOutboxEvents(d.store, { status: 'sent' }).map(r => r.event_id), [d.event_id]);
});

test('delivery: last_error never holds the URL, its token or a secret, and is at most 300 characters', async t => {
  const leaky = new TypeError(`fetch to ${URL_SECRET} failed with ${SIGNING} Bearer abc.def`, { cause: { code: 'ENOTFOUND' } });
  const d = await delivery(t, [leaky]);
  await d.run();
  assert.equal(d.get().last_error, 'network error ENOTFOUND');

  const store = await fresh(t);
  upsertWebhookEndpoint(store, { name: 'far', url_secret_ref: 'keychain:far', event_types: ['review.requested'] });
  upsertWebhookEndpoint(store, { name: 'gone', url_secret_ref: 'keychain:missing', event_types: ['review.requested'] });
  enqueueWebhookEvent(store, base());
  const far = 'http://evil.example/hook?token=zzz-secret';
  const outcomes = await deliverOutboxBatch(store, { resolveSecret: ref => (ref === 'keychain:far' ? far : null), fetchImpl: (() => assert.fail('nothing may be sent')) as never, now: () => T0 });
  assert.deepEqual(outcomes.map(o => o.status), ['dead', 'dead'], 'an unsafe or missing URL is dead without a request');
  for (const r of listOutboxEvents(store)) {
    assert.ok(r.last_error && r.last_error.length <= 300);
    assert.doesNotMatch(r.last_error!, /evil|zzz|token|:\/\//);
  }
});

test('delivery: a worker that outlived its lease cannot overwrite the attempt that reclaimed its row', async t => {
  const d = await delivery(t, []);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const late = deliverOutboxBatch(d.store, {
    resolveSecret: ref => SECRETS[ref], now: d.at, random: () => 0.5,
    fetchImpl: (async () => { await held; return new Response(null, { status: 200 }); }) as unknown as typeof fetch,
  });
  for (let i = 0; i < 50 && d.get().status !== 'sending'; i++) await new Promise(r => setImmediate(r));
  assert.deepEqual([d.get().status, d.get().attempts], ['sending', 1]);
  d.advance(300_000);
  assert.deepEqual(claimDueOutboxEvents(d.store, { now: d.at() }).map(r => r.attempts), [2], 'another worker takes the row as attempt 2');
  release();
  await late;
  assert.deepEqual([d.get().status, d.get().attempts, d.get().sent_at], ['sending', 2, null], 'the late answer of attempt 1 changes nothing');
});

test('listOutboxEvents: a limit that is not a number falls back to the default', async t => {
  const d = await delivery(t, []);
  assert.deepEqual(listOutboxEvents(d.store, { limit: Number.NaN }).map(r => r.event_id), [d.event_id]);
  assert.deepEqual(listOutboxEvents(d.store, { limit: Number.POSITIVE_INFINITY }).map(r => r.event_id), [d.event_id]);
});

test('enqueue refuses an event over 256 KiB even when no endpoint subscribes, and endpoint_id queues for that endpoint only', async t => {
  const store = await fresh(t);
  const big = base({ data: { text: 'x'.repeat(256 * 1024) } });
  rejectsCode(() => enqueueWebhookEvent(store, big), 'SCHEMA_INVALID');
  const a = upsertWebhookEndpoint(store, { name: 'a', url_secret_ref: 'ref', event_types: ['review.requested'] });
  upsertWebhookEndpoint(store, { name: 'b', url_secret_ref: 'ref', event_types: ['review.requested'] });
  rejectsCode(() => enqueueWebhookEvent(store, big), 'SCHEMA_INVALID');
  assert.deepEqual(enqueueWebhookEvent(store, base({ endpoint_id: a.endpoint_id })).enqueued.map(e => e.endpoint_id), [a.endpoint_id]);
  assert.equal(listOutboxEvents(store).length, 1);
});

test('claimDueOutboxEvents: a negative or NaN limit never reaches SQLite (where -1 means no limit)', async t => {
  const store = await fresh(t);
  upsertWebhookEndpoint(store, { name: 'a', url_secret_ref: 'ref', event_types: ['review.requested'] });
  for (const k of ['k1', 'k2', 'k3']) enqueueWebhookEvent(store, base({ idempotency_key: k }));
  const later = T0 + 1000;
  assert.equal(claimDueOutboxEvents(store, { now: later, limit: -1 }).length, 1, '-1 is clamped to 1');
  assert.equal(claimDueOutboxEvents(store, { now: later, limit: Number.NaN }).length, 2, 'NaN is the default of 20');
});

test('enqueue: an event is due and dated at its occurred_at, whatever the wall clock says', async t => {
  const store = await fresh(t);
  upsertWebhookEndpoint(store, { name: 'a', url_secret_ref: 'ref', event_types: ['review.requested'] });
  // The offset form must be stored as UTC: due times compare as text.
  for (const occurred_at of ['2001-01-01T00:00:00.000Z', '2027-12-11T09:00:00+09:00', '2099-01-01T00:00:00.000Z']) {
    const at = Date.parse(occurred_at);
    const [{ event_id }] = enqueueWebhookEvent(store, base({ occurred_at, idempotency_key: occurred_at })).enqueued;
    assert.deepEqual([row(store, event_id).next_retry_at, row(store, event_id).created_at], Array(2).fill(new Date(at).toISOString()));
    assert.equal(claimDueOutboxEvents(store, { now: at - 1 }).length, 0, occurred_at);
    assert.deepEqual(claimDueOutboxEvents(store, { now: at }).map(r => r.event_id), [event_id], occurred_at);
    store.db.exec('DELETE FROM state.webhook_outbox');
  }
});
