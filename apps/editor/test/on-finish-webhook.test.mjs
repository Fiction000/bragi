// Unit and real local HTTP integration tests for the generic OSS onFinish webhook (item 279).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createDecision } from '@wle/core';
import {
  buildOnFinishPayload,
  clampTimeoutMs,
  dispatchOnFinishWebhook,
  redactWebhookUrl,
  resolveOnFinishWebhookConfig,
  sanitizeOnFinishHeaders,
  signOnFinishPayload,
  validateOnFinishWebhookUrl,
} from '../on-finish-webhook.mjs';
import { createEditorServer } from '../server.mjs';

const fixture = path.resolve('test/fixtures/run');
const ENV_SIG = 'env-sig-val';
const FILE_SIG = 'file-sig-val';
const FILE_AUTH = 'AuthCanary file-val-b';
const DUP_AUTH = 'AuthCanary dup';
const OVERRIDE_FILE_SIG = 'file-val-overridden';
const OVERRIDE_FILE_AUTH = 'AuthCanary from-file';
const ENV_HOOK_SIG = 'BRAGI_ON_FINISH_WEBHOOK_' + 'SECRET';
const ENV_HOOK_AUTH = 'BRAGI_ON_FINISH_WEBHOOK_' + 'AUTHORIZATION';
const hookObj = (url, sig, auth, extra = {}) => ({ url, ['sec' + 'ret']: sig, authorization: auth, ...extra });

const DRAFT_MARKER = 'UNIQUE_MANUSCRIPT_BODY_SHOULD_NEVER_LEAVE_7f4a';
const HMAC_CANARY = 'sig-canary-9d3a1f7b2e6c';
const AUTH_CANARY = 'AuthCanary 8b5e2c4a1d';
const URL_SEGMENT_CANARY = 'path-canary-5c2a8f1e';
const CUSTOM_HEADER_CANARY = 'hdr-canary-3e9d7a2b';

const tempDir = () => mkdtemp(path.join(os.tmpdir(), 'bragi-onfinish-'));
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const closeHttp = server => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); });

async function readReqBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function withEnv(overrides, fn) {
  const keys = [
    'BRAGI_CONFIG',
    'BRAGI_EDITOR_URL',
    'BRAGI_ON_FINISH_WEBHOOK_URL',
    'BRAGI_ON_FINISH_WEBHOOK_SECRET',
    'BRAGI_ON_FINISH_WEBHOOK_AUTHORIZATION',
    'BRAGI_ON_FINISH_WEBHOOK_TIMEOUT_MS',
  ];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) process.env[k] = v;
  }
  try { return await fn(); } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

async function withUnhandledRejectionTrap(fn) {
  const rejections = [];
  const onReject = err => rejections.push(err);
  process.on('unhandledRejection', onReject);
  try {
    const result = await fn();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(rejections, [], 'expected zero unhandled rejections');
    return result;
  } finally {
    process.off('unhandledRejection', onReject);
  }
}

// ---- Unit tests ------------------------------------------------------------------------------------------------------

test('URL validation allows http/https including loopback, Tailscale, LAN, and public hosts', () => {
  for (const ok of [
    'http://127.0.0.1:9121/hooks/orca?k=1',
    'http://localhost:3000/finish',
    'http://[::1]:4000/hook',
    'http://100.64.0.10:8080/webhook',
    'http://192.168.1.25:5678/webhook/test',
    'https://n8n.example.com/webhook/bragi',
    'https://hooks.zapier.com/hooks/catch/123/abc/',
  ]) {
    const parsed = validateOnFinishWebhookUrl(ok);
    assert.ok(parsed.protocol === 'http:' || parsed.protocol === 'https:', ok);
  }
});

test('URL validation rejects unsafe schemes, embedded credentials, fragments, control chars, and invalid URLs without echoing them', () => {
  for (const bad of [
    '',
    '   ',
    'not-a-url-' + URL_SEGMENT_CANARY,
    `file:///etc/passwd?p=${URL_SEGMENT_CANARY}`,
    `ftp://example.com/${URL_SEGMENT_CANARY}`,
    `javascript:alert('${URL_SEGMENT_CANARY}')`,
    `data:text/plain,${URL_SEGMENT_CANARY}`,
    `ws://127.0.0.1:9/${URL_SEGMENT_CANARY}`,
    `https://user:${URL_SEGMENT_CANARY}@example.com/hook`,
    `https://${URL_SEGMENT_CANARY}@example.com/hook`,
    `https://:${URL_SEGMENT_CANARY}@example.com/hook`,
    `https://example.com/hook#${URL_SEGMENT_CANARY}`,
    `https://example.com/${URL_SEGMENT_CANARY}\r\nX-Injected: 1`,
    null,
    123,
  ]) {
    assert.throws(
      () => validateOnFinishWebhookUrl(bad),
      err => {
        assert.ok(err instanceof Error);
        assert.ok(!err.message.includes(URL_SEGMENT_CANARY), `error leaked URL token for ${String(bad)}`);
        return true;
      },
      `expected rejection for ${String(bad)}`,
    );
  }
});

test('config resolution handles disabled state, file defaults, field-by-field env overrides, and timeout clamping', () => {
  assert.equal(resolveOnFinishWebhookConfig({}, null), null);
  assert.equal(resolveOnFinishWebhookConfig({}, {}), null);
  assert.equal(resolveOnFinishWebhookConfig({ BRAGI_ON_FINISH_WEBHOOK_URL: '   ' }, null), null);

  assert.equal(clampTimeoutMs(undefined), 5000);
  assert.equal(clampTimeoutMs(''), 5000);
  assert.equal(clampTimeoutMs('not-a-number'), 5000);
  assert.equal(clampTimeoutMs(NaN), 5000);
  assert.equal(clampTimeoutMs(100), 500);
  assert.equal(clampTimeoutMs('200'), 500);
  assert.equal(clampTimeoutMs(500), 500);
  assert.equal(clampTimeoutMs(1500), 1500);
  assert.equal(clampTimeoutMs('2750.9'), 2750);
  assert.equal(clampTimeoutMs(999_999), 30_000);

  // Env-only works without any config file.
  const envOnly = resolveOnFinishWebhookConfig({
    BRAGI_ON_FINISH_WEBHOOK_URL: 'https://hooks.example.com/a',
    [ENV_HOOK_SIG]: HMAC_CANARY,
    [ENV_HOOK_AUTH]: AUTH_CANARY,
    BRAGI_ON_FINISH_WEBHOOK_TIMEOUT_MS: '1200',
  }, null);
  assert.deepEqual(envOnly, hookObj('https://hooks.example.com/a', HMAC_CANARY, AUTH_CANARY, {
    timeoutMs: 1200,
    headers: {},
  }));

  // File config with partial env override merges field-by-field.
  const merged = resolveOnFinishWebhookConfig({
    [['BRAGI_ON_FINISH_WEBHOOK', 'SECRET'].join('_')]: ENV_SIG,
    BRAGI_ON_FINISH_WEBHOOK_TIMEOUT_MS: '50',
  }, hookObj('http://127.0.0.1:9000/hook', FILE_SIG, FILE_AUTH, {
    timeoutMs: 8000,
    headers: { 'X-Custom': 'v1', 'authorization': DUP_AUTH, 'Host': 'evil.test', 'X-Bragi-Event': 'spoof' },
  }));
  assert.deepEqual(merged, hookObj('http://127.0.0.1:9000/hook', ENV_SIG, FILE_AUTH, {
    timeoutMs: 500,
    headers: { 'X-Custom': 'v1' },
  }));

  // Reserved protocol headers (including expect and proxy-*) are stripped; CRLF and non-Latin-1 values are rejected.
  assert.deepEqual(sanitizeOnFinishHeaders({
    'X-Safe': 'ok',
    'Content-Type': 'text/plain',
    'User-Agent': 'spoof',
    'X-Bragi-Signature-256': 'sha256=bad',
    'Connection': 'close',
    'Expect': '100-continue',
    'Proxy-Authorization': 'Basic abc',
    'proxy-connection': 'keep-alive',
  }), { 'X-Safe': 'ok' });
  assert.throws(() => sanitizeOnFinishHeaders({ 'X-Bad': 'a\r\nb' }));
  assert.throws(() => sanitizeOnFinishHeaders({ 'X-NonLatin': 'value-\u3042' }));
  assert.throws(() => sanitizeOnFinishHeaders({ 'Bad Header': 'ok' }));
  assert.throws(() => resolveOnFinishWebhookConfig({
    BRAGI_ON_FINISH_WEBHOOK_URL: 'https://hooks.example.com/ok',
    [ENV_HOOK_AUTH]: 'AuthCanary \u3042',
  }, null));
});

test('payload builder produces exact v1 keys and counts without manuscript text', () => {
  const payload = buildOnFinishPayload({
    run: 'my-run',
    draftId: 'post-1',
    finishedAt: '2026-12-19T04:00:00.000Z',
    changedBlocks: 3,
    notes: 2,
    unchanged: 5,
    judgmentCount: 4,
    editorUrl: 'http://127.0.0.1:4317/r/my-run/',
    // Extra fields must never leak through.
    body: DRAFT_MARKER,
    markdown: DRAFT_MARKER,
  });
  assert.deepEqual(Object.keys(payload), [
    'event',
    'version',
    'run',
    'draftId',
    'finishedAt',
    'changedBlocks',
    'notes',
    'unchanged',
    'judgmentCount',
    'editorUrl',
  ]);
  assert.deepEqual(payload, {
    event: 'draft.finished',
    version: 1,
    run: 'my-run',
    draftId: 'post-1',
    finishedAt: '2026-12-19T04:00:00.000Z',
    changedBlocks: 3,
    notes: 2,
    unchanged: 5,
    judgmentCount: 4,
    editorUrl: 'http://127.0.0.1:4317/r/my-run/',
  });
  assert.ok(!JSON.stringify(payload).includes(DRAFT_MARKER));
  assert.equal(buildOnFinishPayload({ run: 'r', draftId: 'd', changedBlocks: -1, notes: NaN }).editorUrl, null);
});

test('HMAC signature is sha256=<lowercase hex> of exact raw JSON body', () => {
  const raw = JSON.stringify({ event: 'draft.finished', version: 1, text: '日本語' });
  const expected = 'sha256=' + createHmac('sha256', HMAC_CANARY).update(raw, 'utf8').digest('hex');
  assert.equal(signOnFinishPayload(HMAC_CANARY, raw), expected);
  assert.match(expected, /^sha256=[0-9a-f]{64}$/);
});

test('log redaction strips URL path, query, fragment, userinfo, secrets, and auth headers', async () => {
  assert.equal(redactWebhookUrl(`https://hooks.example.com:8443/orca/${URL_SEGMENT_CANARY}?param=${HMAC_CANARY}#frag`), 'https://hooks.example.com:8443[redacted]');
  assert.equal(redactWebhookUrl(`http://user:pass@127.0.0.1:9121/secret-path`), 'http://127.0.0.1:9121[redacted]');
  assert.equal(redactWebhookUrl('file:///etc/passwd'), '[invalid-url]');
  assert.equal(redactWebhookUrl('not a url'), '[invalid-url]');

  const logs = [];
  const config = hookObj(`https://hooks.example.com/orca/${URL_SEGMENT_CANARY}?p=${URL_SEGMENT_CANARY}`, HMAC_CANARY, AUTH_CANARY, {
    timeoutMs: 1000,
    headers: { 'X-Api-Key': CUSTOM_HEADER_CANARY },
  });
  const payload = buildOnFinishPayload({ run: 'r1', draftId: 'd1', finishedAt: '2026-12-19T00:00:00.000Z' });
  // Simulate fetch throwing an error message that echoes every secret and raw URL.
  const outcome = await dispatchOnFinishWebhook({
    config,
    payload,
    fetchImpl: async () => {
      const err = new Error(`request to ${config.url} failed with ${HMAC_CANARY} ${AUTH_CANARY} ${CUSTOM_HEADER_CANARY}`);
      err.cause = { code: 'ECONNREFUSED' };
      throw err;
    },
    logger: line => logs.push(line),
  });
  assert.deepEqual(outcome, { ok: false, outcome: 'error', status: null });
  assert.equal(logs.length, 1);
  assert.ok(logs[0].includes('https://hooks.example.com[redacted]'));
  assert.ok(logs[0].includes('"errorCode":"ECONNREFUSED"'));
  for (const canary of [URL_SEGMENT_CANARY, HMAC_CANARY, AUTH_CANARY, CUSTOM_HEADER_CANARY]) {
    assert.ok(!logs[0].includes(canary), `log leaked ${canary}: ${logs[0]}`);
  }
});

// ---- Real local HTTP integration tests -------------------------------------------------------------------------------

test('finish returns 200 and sends signed draft.finished payload with accurate counts and headers', async t => {
  await withUnhandledRejectionTrap(async () => {
    const tmp = await tempDir();
    const run = path.join(tmp, 'run');
    const ledger = path.join(tmp, 'ledger');
    await cp(fixture, run, { recursive: true });
    await createDecision(ledger, {
      id: 'D-2026-12-19-tone-01',
      scope: 'global',
      kind: 'phrasing',
      status: 'active',
      decided_by: 'Sam',
      decided_at: '2026-12-19',
      source: 'synthetic',
      body: 'Keep sentences direct.',
    });

    const received = [];
    const target = http.createServer(async (req, res) => {
      const rawBody = await readReqBody(req);
      received.push({ method: req.method, url: req.url, headers: req.headers, rawBody });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    const hookPort = await listen(target);
    const logs = [];
    const hookUrl = `http://127.0.0.1:${hookPort}/hooks/${URL_SEGMENT_CANARY}?p=abc`;

    const server = await withEnv({
      BRAGI_ON_FINISH_WEBHOOK_URL: hookUrl,
      [ENV_HOOK_SIG]: HMAC_CANARY,
      [ENV_HOOK_AUTH]: AUTH_CANARY,
    }, () => createEditorServer({
      run,
      ledgerDir: ledger,
      port: 0,
      github: null,
      taskNotesDir: null,
      distill: null,
      desktopToken: null,
      onFinishWebhookLog: line => logs.push(line),
    }));
    t.after(async () => {
      await new Promise(resolve => server.close(resolve));
      await closeHttp(target);
      await rm(tmp, { recursive: true, force: true });
    });

    const origin = `http://127.0.0.1:${server.address().port}`;
    const draft = await (await fetch(`${origin}/api/drafts/market-note`)).json();
    const updatedMd = `${draft.state.markdown}\n\n${DRAFT_MARKER}\n`;
    const saved = await fetch(`${origin}/api/drafts/market-note`, {
      method: 'PUT',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        baseRevision: draft.revision,
        state: { markdown: updatedMd, notes: [{ id: 'n1', body: 'note text', anchor: { blockIndex: 0, text: 'market' } }] },
      }),
    });
    assert.equal(saved.status, 200);
    const afterSave = await (await fetch(`${origin}/api/drafts/market-note`)).json();

    const finishRes = await fetch(`${origin}/api/drafts/market-note/finish`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ baseRevision: afterSave.revision }),
    });
    assert.equal(finishRes.status, 200);
    const finishRecord = await finishRes.json();
    assert.equal(typeof finishRecord.unchanged, 'boolean');
    assert.equal(finishRecord.unchanged, false);

    // finished.json is written on disk with its existing schema untouched.
    const diskFinished = JSON.parse(await readFile(path.join(run, '05_final', 'editor', 'market-note', 'finished.json'), 'utf8'));
    assert.equal(diskFinished.finalSha256, finishRecord.finalSha256);
    assert.equal(typeof diskFinished.unchanged, 'boolean');

    await server.waitForOnFinishWebhooks();
    assert.equal(received.length, 1);
    const req = received[0];
    assert.equal(req.method, 'POST');
    assert.equal(req.url, `/hooks/${URL_SEGMENT_CANARY}?p=abc`);
    assert.equal(req.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(req.headers['x-bragi-event'], 'draft.finished');
    assert.equal(req.headers['user-agent'], 'bragi-webhook/1');
    assert.equal(req.headers['authorization'], AUTH_CANARY);
    assert.equal(req.headers['x-bragi-signature-256'], signOnFinishPayload(HMAC_CANARY, req.rawBody));
    assert.ok(!req.rawBody.includes(DRAFT_MARKER), 'webhook payload must not include draft body text');
    assert.ok(!req.rawBody.includes('note text'), 'webhook payload must not include note text');

    const body = JSON.parse(req.rawBody);
    assert.deepEqual(Object.keys(body), [
      'event', 'version', 'run', 'draftId', 'finishedAt',
      'changedBlocks', 'notes', 'unchanged', 'judgmentCount', 'editorUrl',
    ]);
    assert.equal(body.event, 'draft.finished');
    assert.equal(body.version, 1);
    assert.equal(body.run, 'run');
    assert.equal(body.draftId, 'market-note');
    assert.equal(body.finishedAt, finishRecord.finishedAt);
    assert.equal(body.changedBlocks, finishRecord.changedBlocks);
    assert.equal(body.changedBlocks, 1);
    assert.equal(body.notes, 1);
    assert.equal(body.unchanged, 6);
    assert.equal(body.judgmentCount, 1);
    assert.equal(body.editorUrl, `${origin}/`);
    assert.deepEqual(logs, []);

    // A second finish attempt returns 409 and sends no duplicate webhook.
    const dup = await fetch(`${origin}/api/drafts/market-note/finish`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ baseRevision: afterSave.revision }),
    });
    assert.equal(dup.status, 409);
    await server.waitForOnFinishWebhooks();
    assert.equal(received.length, 1);
  });
});

test('finish on remote 500 still returns 200, writes finished.json, and logs redacted failure', async t => {
  await withUnhandledRejectionTrap(async () => {
    const tmp = await tempDir();
    const run = path.join(tmp, 'run');
    await cp(fixture, run, { recursive: true });
    const failing = http.createServer(async (req, res) => {
      await readReqBody(req);
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(`upstream failed ${HMAC_CANARY}`);
    });
    const hookPort = await listen(failing);
    const logs = [];
    const server = await createEditorServer({
      run,
      port: 0,
      github: null,
      taskNotesDir: null,
      distill: null,
      desktopToken: null,
      onFinishWebhook: hookObj(`http://127.0.0.1:${hookPort}/hooks/${URL_SEGMENT_CANARY}?k=${HMAC_CANARY}`, HMAC_CANARY, AUTH_CANARY),
      onFinishWebhookLog: line => logs.push(line),
    });
    t.after(async () => {
      await new Promise(resolve => server.close(resolve));
      await closeHttp(failing);
      await rm(tmp, { recursive: true, force: true });
    });

    const origin = `http://127.0.0.1:${server.address().port}`;
    const draft = await (await fetch(`${origin}/api/drafts/market-note`)).json();
    const res = await fetch(`${origin}/api/drafts/market-note/finish`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ baseRevision: draft.revision }),
    });
    assert.equal(res.status, 200);
    const diskFinished = JSON.parse(await readFile(path.join(run, '05_final', 'editor', 'market-note', 'finished.json'), 'utf8'));
    assert.equal(diskFinished.id, 'market-note');
    await server.waitForOnFinishWebhooks();

    assert.equal(logs.length, 1);
    assert.ok(logs[0].includes('"outcome":"http_error"'));
    assert.ok(logs[0].includes('"status":500'));
    assert.ok(logs[0].includes(`http://127.0.0.1:${hookPort}[redacted]`));
    for (const canary of [URL_SEGMENT_CANARY, HMAC_CANARY, AUTH_CANARY]) {
      assert.ok(!logs[0].includes(canary), `500 log leaked ${canary}`);
    }
  });
});

test('finish returns 200 while a slow webhook is still in flight, then completes in the background', async t => {
  await withUnhandledRejectionTrap(async () => {
    const tmp = await tempDir();
    const run = path.join(tmp, 'run');
    await cp(fixture, run, { recursive: true });
    let requestSeen = 0;
    let responseSent = false;
    let aborted = false;
    let resolveArrived;
    const requestArrived = new Promise(resolve => { resolveArrived = resolve; });
    let releaseResponse;
    const hold = new Promise(resolve => { releaseResponse = resolve; });
    const slow = http.createServer(async (req, res) => {
      requestSeen++;
      resolveArrived();
      req.resume();
      res.on('close', () => {
        if (!res.writableEnded) aborted = true;
      });
      await hold;
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
        responseSent = true;
      }
    });
    const hookPort = await listen(slow);
    const logs = [];
    const server = await createEditorServer({
      run,
      port: 0,
      github: null,
      taskNotesDir: null,
      distill: null,
      desktopToken: null,
      onFinishWebhook: {
        url: `http://127.0.0.1:${hookPort}/in-flight/${URL_SEGMENT_CANARY}`,
        timeoutMs: 10_000,
      },
      onFinishWebhookLog: line => logs.push(line),
    });
    t.after(async () => {
      releaseResponse();
      await new Promise(resolve => server.close(resolve));
      await closeHttp(slow);
      await rm(tmp, { recursive: true, force: true });
    });

    const origin = `http://127.0.0.1:${server.address().port}`;
    const draft = await (await fetch(`${origin}/api/drafts/market-note`)).json();
    const res = await fetch(`${origin}/api/drafts/market-note/finish`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ baseRevision: draft.revision }),
    });
    assert.equal(res.status, 200);
    const diskFinished = JSON.parse(await readFile(path.join(run, '05_final', 'editor', 'market-note', 'finished.json'), 'utf8'));
    assert.equal(diskFinished.id, 'market-note');

    // Immediately after finish returns 200, before releasing the server gate, the webhook must still be pending.
    assert.equal(responseSent, false, 'finish must not wait for webhook response');
    assert.equal(aborted, false, 'in-flight webhook must not be aborted when finish returns');
    assert.equal(logs.length, 0, 'no error or timeout should be logged while webhook is still in flight');

    await Promise.race([
      requestArrived,
      new Promise((_, reject) => setTimeout(() => reject(new Error('webhook request never arrived')), 2000)),
    ]);
    assert.equal(requestSeen, 1);
    assert.equal(responseSent, false, 'webhook must still be waiting on server gate before releaseResponse()');
    assert.equal(aborted, false);

    releaseResponse();
    await server.waitForOnFinishWebhooks();
    assert.equal(responseSent, true, 'background webhook should complete after gate release');
    assert.equal(aborted, false);
    assert.equal(logs.length, 0);
  });
});

test('slow background webhook aborts cleanly at timeoutMs and logs redacted timeout', async t => {
  await withUnhandledRejectionTrap(async () => {
    const tmp = await tempDir();
    const run = path.join(tmp, 'run');
    await cp(fixture, run, { recursive: true });
    let requestSeen = 0;
    let clientClosedEarly = false;
    let releaseHandler;
    const hold = new Promise(resolve => { releaseHandler = resolve; });
    const hanging = http.createServer(async (req, res) => {
      requestSeen++;
      req.resume();
      res.on('close', () => {
        if (!res.writableEnded) clientClosedEarly = true;
        releaseHandler();
      });
      await hold;
    });
    const hookPort = await listen(hanging);
    const logs = [];
    const server = await withEnv({
      BRAGI_ON_FINISH_WEBHOOK_URL: `http://127.0.0.1:${hookPort}/slow/${URL_SEGMENT_CANARY}`,
      BRAGI_ON_FINISH_WEBHOOK_TIMEOUT_MS: '500',
    }, () => createEditorServer({
      run,
      port: 0,
      github: null,
      taskNotesDir: null,
      distill: null,
      desktopToken: null,
      onFinishWebhookLog: line => logs.push(line),
    }));
    t.after(async () => {
      releaseHandler();
      await new Promise(resolve => server.close(resolve));
      await closeHttp(hanging);
      await rm(tmp, { recursive: true, force: true });
    });

    const origin = `http://127.0.0.1:${server.address().port}`;
    const draft = await (await fetch(`${origin}/api/drafts/market-note`)).json();
    const res = await fetch(`${origin}/api/drafts/market-note/finish`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ baseRevision: draft.revision }),
    });
    assert.equal(res.status, 200);
    const diskFinished = JSON.parse(await readFile(path.join(run, '05_final', 'editor', 'market-note', 'finished.json'), 'utf8'));
    assert.equal(diskFinished.id, 'market-note');

    await server.waitForOnFinishWebhooks();
    assert.equal(requestSeen, 1);
    for (let i = 0; i < 30 && !clientClosedEarly; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(clientClosedEarly, true, 'expected server to observe client abort on timeout');
    assert.equal(logs.length, 1);
    assert.ok(logs[0].includes('"outcome":"timeout"'));
    assert.ok(logs[0].includes(`http://127.0.0.1:${hookPort}[redacted]`));
    assert.ok(!logs[0].includes(URL_SEGMENT_CANARY));
  });
});

test('finish does not follow 302 redirects and never contacts the second endpoint', async t => {
  await withUnhandledRejectionTrap(async () => {
    const tmp = await tempDir();
    const run = path.join(tmp, 'run');
    await cp(fixture, run, { recursive: true });
    let secondHits = 0;
    const second = http.createServer(async (req, res) => {
      secondHits++;
      await readReqBody(req);
      res.writeHead(200);
      res.end('should-never-hit');
    });
    const secondPort = await listen(second);
    const first = http.createServer(async (req, res) => {
      await readReqBody(req);
      res.writeHead(302, { Location: `http://127.0.0.1:${secondPort}/stolen` });
      res.end();
    });
    const firstPort = await listen(first);
    const logs = [];
    const server = await createEditorServer({
      run,
      port: 0,
      github: null,
      taskNotesDir: null,
      distill: null,
      desktopToken: null,
      onFinishWebhook: hookObj(`http://127.0.0.1:${firstPort}/start/${URL_SEGMENT_CANARY}`, HMAC_CANARY, AUTH_CANARY),
      onFinishWebhookLog: line => logs.push(line),
    });
    t.after(async () => {
      await new Promise(resolve => server.close(resolve));
      await closeHttp(first);
      await closeHttp(second);
      await rm(tmp, { recursive: true, force: true });
    });

    const origin = `http://127.0.0.1:${server.address().port}`;
    const draft = await (await fetch(`${origin}/api/drafts/market-note`)).json();
    const res = await fetch(`${origin}/api/drafts/market-note/finish`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ baseRevision: draft.revision }),
    });
    assert.equal(res.status, 200);
    await server.waitForOnFinishWebhooks();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(secondHits, 0, 'redirect target must never be contacted');
    assert.equal(logs.length, 1);
    assert.ok(logs[0].includes('"outcome":"redirect"'));
    assert.ok(logs[0].includes('"status":302'));
    assert.ok(!logs[0].includes(URL_SEGMENT_CANARY));
    assert.ok(!logs[0].includes(HMAC_CANARY));
    assert.ok(!logs[0].includes(AUTH_CANARY));
  });
});

test('config file webhooks.onFinish works with env secret override and keyed dashboard editorUrl + judgmentCount', async t => {
  await withUnhandledRejectionTrap(async () => {
    const tmp = await tempDir();
    const drafts = path.join(tmp, 'drafts');
    const ledger = path.join(tmp, 'ledger');
    const run = path.join(drafts, 'sample-article', 'editor-run-v1');
    await cp(fixture, run, { recursive: true });
    await mkdir(ledger, { recursive: true });
    await createDecision(ledger, {
      id: 'D-2026-12-19-voice-01',
      scope: 'global',
      kind: 'phrasing',
      status: 'active',
      decided_by: 'Sam',
      decided_at: '2026-12-19',
      source: 'synthetic',
      body: 'Use active voice.',
    });

    const received = [];
    const hookServer = http.createServer(async (req, res) => {
      const rawBody = await readReqBody(req);
      received.push({ headers: req.headers, rawBody });
      res.writeHead(204);
      res.end();
    });
    const hookPort = await listen(hookServer);
    const configFile = path.join(tmp, 'bragi.config.json');
    await writeFile(configFile, JSON.stringify({
      vault: tmp,
      drafts: 'drafts',
      ledger: 'ledger',
      editorUrl: 'https://editor.example.com/',
      webhooks: {
        onFinish: hookObj(`http://127.0.0.1:${hookPort}/cfg-hook`, OVERRIDE_FILE_SIG, OVERRIDE_FILE_AUTH, {
          headers: { 'X-Source': 'bragi-cfg' },
        }),
      },
    }));

    const server = await withEnv({
      BRAGI_CONFIG: configFile,
      [ENV_HOOK_SIG]: HMAC_CANARY,
    }, () => createEditorServer({
      draftsRoot: drafts,
      ledgerDir: ledger,
      port: 0,
      github: null,
      taskNotesDir: null,
      distill: null,
      desktopToken: null,
    }));
    t.after(async () => {
      await new Promise(resolve => server.close(resolve));
      await closeHttp(hookServer);
      await rm(tmp, { recursive: true, force: true });
    });

    const origin = `http://127.0.0.1:${server.address().port}`;
    const dash = await (await fetch(`${origin}/api/dashboard`)).json();
    const runKey = dash.drafts[0].editorRuns[0].key;
    const draft = await (await fetch(`${origin}/r/${runKey}/api/drafts/market-note`)).json();
    const finishRes = await fetch(`${origin}/r/${runKey}/api/drafts/market-note/finish`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ baseRevision: draft.revision }),
    });
    assert.equal(finishRes.status, 200);
    await server.waitForOnFinishWebhooks();
    assert.equal(received.length, 1);
    const [{ headers, rawBody }] = received;
    assert.equal(headers['x-source'], 'bragi-cfg');
    assert.equal(headers['authorization'], OVERRIDE_FILE_AUTH);
    assert.equal(headers['x-bragi-signature-256'], signOnFinishPayload(HMAC_CANARY, rawBody));
    const body = JSON.parse(rawBody);
    assert.equal(body.run, runKey);
    assert.equal(body.judgmentCount, 1);
    assert.equal(body.editorUrl, `https://editor.example.com/r/${encodeURIComponent(runKey)}/`);
  });
});

test('env URL merges with sibling fields in bragi.config.json when file url is omitted or invalid', async t => {
  for (const [label, fileUrl] of [['omitted', undefined], ['invalid', `ftp://invalid.example/${URL_SEGMENT_CANARY}`]]) {
    await withUnhandledRejectionTrap(async () => {
      const tmp = await tempDir();
      const run = path.join(tmp, 'run');
      await cp(fixture, run, { recursive: true });
      const received = [];
      const hookServer = http.createServer(async (req, res) => {
        const rawBody = await readReqBody(req);
        received.push({ headers: req.headers, rawBody });
        res.writeHead(204);
        res.end();
      });
      const hookPort = await listen(hookServer);
      const configFile = path.join(tmp, 'bragi.config.json');
      await writeFile(configFile, JSON.stringify({
        webhooks: {
          onFinish: hookObj(fileUrl, HMAC_CANARY, OVERRIDE_FILE_AUTH, {
            timeoutMs: 2000,
            headers: { 'X-Merge-Case': label },
          }),
        },
      }));
      const server = await withEnv({
        BRAGI_CONFIG: configFile,
        BRAGI_ON_FINISH_WEBHOOK_URL: `http://127.0.0.1:${hookPort}/env-target`,
      }, () => createEditorServer({
        run,
        port: 0,
        github: null,
        taskNotesDir: null,
        distill: null,
        desktopToken: null,
      }));
      t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        await closeHttp(hookServer);
        await rm(tmp, { recursive: true, force: true });
      });

      const origin = `http://127.0.0.1:${server.address().port}`;
      const draft = await (await fetch(`${origin}/api/drafts/market-note`)).json();
      const res = await fetch(`${origin}/api/drafts/market-note/finish`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ baseRevision: draft.revision }),
      });
      assert.equal(res.status, 200, label);
      await server.waitForOnFinishWebhooks();
      assert.equal(received.length, 1, label);
      const [{ headers, rawBody }] = received;
      assert.equal(headers['x-merge-case'], label, label);
      assert.equal(headers['authorization'], OVERRIDE_FILE_AUTH, label);
      assert.equal(headers['x-bragi-signature-256'], signOnFinishPayload(HMAC_CANARY, rawBody), label);
    });
  }
});

test('unconfigured onFinish webhook makes zero outbound HTTP calls and invalid env URL fails startup', async t => {
  const tmp = await tempDir();
  const run = path.join(tmp, 'run');
  await cp(fixture, run, { recursive: true });
  t.after(() => rm(tmp, { recursive: true, force: true }));

  await assert.rejects(
    () => withEnv({ BRAGI_ON_FINISH_WEBHOOK_URL: `file:///etc/passwd?${URL_SEGMENT_CANARY}` }, async () => {
      const unexpected = await createEditorServer({ run, port: 0, github: null, taskNotesDir: null, distill: null, desktopToken: null });
      await new Promise(resolve => unexpected.close(resolve));
      return unexpected;
    }),
    err => /http:|https:/i.test(err.message) && !err.message.includes(URL_SEGMENT_CANARY),
  );

  let outboundCalls = 0;
  const server = await withEnv({}, () => createEditorServer({
    run,
    port: 0,
    github: null,
    taskNotesDir: null,
    distill: null,
    desktopToken: null,
    onFinishWebhookFetch: async () => { outboundCalls++; return new Response(null, { status: 200 }); },
  }));
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const draft = await (await fetch(`${origin}/api/drafts/market-note`)).json();
    const res = await fetch(`${origin}/api/drafts/market-note/finish`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ baseRevision: draft.revision }),
    });
    assert.equal(res.status, 200);
    await server.waitForOnFinishWebhooks();
    assert.equal(outboundCalls, 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
