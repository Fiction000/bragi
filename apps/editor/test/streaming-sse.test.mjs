// Tests for real SSE streaming in anthropic-messages.mjs, /api/edits/:id/stream,
// /api/asks/:id/stream, client awaitAgentRun, cancellation safety, and non-streaming fallback.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { anthropicComplete } from '../providers/adapters/anthropic-messages.mjs';
import { descriptorFor } from '../providers/descriptors.mjs';
import { ProviderError } from '../providers/errors.mjs';
import { extractPartialJsonString } from '../stream-preview.mjs';
import { createEditorServer } from '../server.mjs';
import { awaitAgentRun } from '../src/agent-run.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, 'fixtures/run');
const json = value => JSON.stringify(value);
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const readAll = async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); return Buffer.concat(chunks).toString('utf8'); };
const ENV_KEYS = ['BRAGI_AGENT', 'BRAGI_HERMES_API_URL', 'BRAGI_HERMES_API_KEY', 'BRAGI_ANTHROPIC_API_KEY', 'BRAGI_ANTHROPIC_BASE_URL', 'BRAGI_AGENT_MODEL'];

const sseFrame = (event, data, eol = '\n') => `event: ${event}${eol}data: ${JSON.stringify(data)}${eol}${eol}`;

test('extractPartialJsonString decodes incremental JSON strings cleanly across incomplete escapes and prose', () => {
  assert.equal(extractPartialJsonString('{"ans', 'answer'), '');
  assert.equal(extractPartialJsonString('{"answer":"こんに', 'answer'), 'こんに');
  assert.equal(extractPartialJsonString('{"answer":"行1\\n行2\\', 'answer'), '行1\n行2');
  assert.equal(extractPartialJsonString('{"answer":"星\\u260', 'answer'), '星');
  assert.equal(extractPartialJsonString('{"answer":"星\\u2605"}', 'answer'), '星★');
  assert.equal(extractPartialJsonString('```json\n{"answer":"囲まれた\\"答え\\""}', 'answer'), '囲まれた"答え"');
  assert.equal(extractPartialJsonString('そのままの文章', 'answer', { fallbackProse: true }), 'そのままの文章');
  assert.equal(extractPartialJsonString('そのままの文章', 'replacement', { fallbackProse: false }), '');
  // Must ignore matching key names embedded inside an earlier string value (e.g. "quote").
  assert.equal(extractPartialJsonString('{"quote":"Use \\"replacement\\":\\"trap\\" here","replacement":"実', 'replacement'), '実');
  assert.equal(extractPartialJsonString('{"quote":"Use \\"replacement\\":\\"trap\\" here"}', 'replacement'), '');
});

test('anthropicComplete parses real Anthropic SSE chunks (including split UTF-8 and CRLF), handles errors and aborts', async () => {
  const receivedBodies = [];
  let mode = 'normal';
  const server = http.createServer(async (req, res) => {
    const body = JSON.parse(await readAll(req));
    receivedBodies.push(body);
    if (mode === 'normal') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(sseFrame('message_start', { type: 'message_start', message: { id: 'msg_1', stop_reason: null } }, '\r\n'));
      res.write(sseFrame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, '\r\n'));
      // Split a multibyte Japanese character across raw Buffer writes to verify TextDecoder streaming.
      const frame = Buffer.from(sseFrame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '{"answer":"夕方の' } }, '\r\n'), 'utf8');
      const splitAt = frame.indexOf(Buffer.from('夕', 'utf8')) + 1;
      res.write(frame.subarray(0, splitAt));
      await new Promise(r => setTimeout(r, 15));
      res.write(frame.subarray(splitAt));
      await new Promise(r => setTimeout(r, 15));
      res.write(sseFrame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '川沿い"}' } }, '\r\n'));
      res.write(sseFrame('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, '\r\n'));
      res.end(sseFrame('message_stop', { type: 'message_stop' }, '\r\n'));
      return;
    }
    if (mode === 'overloaded') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sseFrame('message_start', { type: 'message_start', message: { id: 'msg_2' } }));
      res.end(sseFrame('error', { type: 'error', error: { type: 'overloaded_error', message: 'secret-upstream-detail' } }));
      return;
    }
    if (mode === 'truncated') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sseFrame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } }));
      res.write(sseFrame('message_delta', { type: 'message_delta', delta: { stop_reason: 'max_tokens' } }));
      res.end(sseFrame('message_stop', { type: 'message_stop' }));
      return;
    }
    if (mode === 'refused') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sseFrame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'no' } }));
      res.write(sseFrame('message_delta', { type: 'message_delta', delta: { stop_reason: 'refusal' } }));
      res.end(sseFrame('message_stop', { type: 'message_stop' }));
      return;
    }
    if (mode === 'hang') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sseFrame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'first' } }));
      // Leave open until aborted.
    }
  });
  const port = await listen(server);
  const complete = anthropicComplete({ apiKey: 'k', baseUrl: `http://127.0.0.1:${port}` });
  try {
    const chunks = [];
    const out = await complete('hello', { onChunk: delta => chunks.push(delta) });
    assert.equal(receivedBodies[0].stream, true, 'must send stream: true when onChunk is supplied');
    assert.deepEqual(chunks, ['{"answer":"夕方の', '川沿い"}']);
    assert.equal(out, '{"answer":"夕方の川沿い"}');

    mode = 'overloaded';
    await assert.rejects(
      complete('hello', { onChunk: () => {} }),
      err => err instanceof ProviderError && err.kind === 'rate_limit' && !err.message.includes('secret-upstream-detail'),
    );

    mode = 'truncated';
    await assert.rejects(complete('hello', { onChunk: () => {} }), { kind: 'truncated', provider: 'anthropic' });

    mode = 'refused';
    await assert.rejects(complete('hello', { onChunk: () => {} }), { kind: 'refused', provider: 'anthropic' });

    mode = 'hang';
    const ac = new AbortController();
    const seen = [];
    const pending = complete('hello', {
      signal: ac.signal,
      onChunk: delta => { seen.push(delta); ac.abort(); },
    });
    await assert.rejects(pending, { kind: 'cancelled', provider: 'anthropic' });
    assert.deepEqual(seen, ['first']);

    // Streaming timeout maps to kind: 'timeout' (not 'cancelled').
    const fastTimeout = anthropicComplete({ apiKey: 'k', baseUrl: `http://127.0.0.1:${port}`, timeoutMs: 40 });
    await assert.rejects(
      fastTimeout('hello', { onChunk: () => {} }),
      { kind: 'timeout', provider: 'anthropic' },
    );
  } finally {
    await new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); });
  }
});

test('end-to-end SSE streaming for /api/asks and /api/edits eliminates 700ms polling floor and preserves cancellation safety', async () => {
  const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];

  let nextChunks = [];
  let holdStream = false;
  let upstreamClosed = 0;
  const fakeAnthropic = http.createServer(async (req, res) => {
    await readAll(req);
    res.on('close', () => { upstreamClosed++; });
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.write(sseFrame('message_start', { type: 'message_start', message: { id: 'm1' } }));
    for (const piece of nextChunks) {
      if (res.destroyed) return;
      res.write(sseFrame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } }));
      await new Promise(r => setTimeout(r, 20));
    }
    if (holdStream) return; // stays open until cancelled
    res.write(sseFrame('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' } }));
    res.end(sseFrame('message_stop', { type: 'message_stop' }));
  });
  const apiPort = await listen(fakeAnthropic);
  Object.assign(process.env, {
    BRAGI_AGENT: 'anthropic',
    BRAGI_ANTHROPIC_API_KEY: 'fake',
    BRAGI_ANTHROPIC_BASE_URL: `http://127.0.0.1:${apiPort}`,
  });

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-sse-e2e-'));
  const run = path.join(tmp, 'run');
  await cp(fixture, run, { recursive: true });
  const quote = '夕方、買い物の帰りに川沿いの道へ回りました。';
  await writeFile(path.join(run, 'editor-targets.json'), json({ targets: [{ id: 'sample', title: 'Sample', medium: 'Synthetic', version: 'test', source: '05_final/sample.md' }] }));
  await writeFile(path.join(run, '05_final/sample.md'), `# Sample\n\n${quote}\n`);

  const server = await createEditorServer({ run, port: 0, distill: null });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body || init.method === 'DELETE' ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });

  try {
    const draft = await (await api('/api/drafts/sample')).json();

    // 1. Streaming Ask: progressive chunks arrive immediately, final done settles well under the 700ms polling floor.
    nextChunks = ['{"answer":"## 答え\\n\\n', '夕方の描写が', '印象的です。"}'];
    const askStartAt = Date.now();
    const askStart = await api('/api/asks', {
      method: 'POST',
      body: json({ target: 'sample', revision: draft.revision, scope: { kind: 'article' }, question: '印象は？' }),
    });
    assert.equal(askStart.status, 202);
    const askOpened = await askStart.json();
    assert.equal(askOpened.streaming, true);

    const askPreviews = [];
    let firstChunkMs = null;
    const askOutcome = await awaitAgentRun({
      streamUrl: `${origin}/api/asks/${askOpened.id}/stream?target=sample`,
      pollUrl: `${origin}/api/asks/${askOpened.id}?target=sample`,
      streaming: true,
      stillMine: () => true,
      pollMs: 700,
      onChunk: chunk => {
        if (firstChunkMs === null) firstChunkMs = Date.now() - askStartAt;
        if (chunk.preview) askPreviews.push(chunk.preview);
      },
    });
    const askTotalMs = Date.now() - askStartAt;
    assert.equal(askOutcome?.ok, true);
    assert.equal(askOutcome?.result.status, 'completed');
    assert.equal(askOutcome?.result.answer, '## 答え\n\n夕方の描写が印象的です。');
    assert.ok(askPreviews.length >= 2, `expected progressive Ask previews, got ${JSON.stringify(askPreviews)}`);
    assert.ok(firstChunkMs !== null && firstChunkMs < 500, `expected TTFT < 500ms (no 700ms floor), got ${firstChunkMs}ms`);
    assert.ok(askTotalMs < 600, `expected total streamed Ask < 600ms, got ${askTotalMs}ms`);
    // Existing GET JSON contract stays identical.
    const askGet = await (await api(`/api/asks/${askOpened.id}?target=sample`)).json();
    assert.deepEqual(askGet, askOutcome.result);

    // 2. Streaming Edit (⌘K) via Accept: text/event-stream and /stream.
    nextChunks = [`{"quote":${json(quote)},"replacement":"夕方に`, '川沿いへ回りました。","rationale":"簡潔にしました"}'];
    const editStartAt = Date.now();
    const editStart = await api('/api/edits', {
      method: 'POST',
      body: json({ target: 'sample', revision: draft.revision, quote, occurrence: 1, context_before: '', context_after: '', request: '短くして' }),
    });
    assert.equal(editStart.status, 202);
    const editOpened = await editStart.json();
    assert.equal(editOpened.streaming, true);

    const editPreviews = [];
    const editOutcome = await awaitAgentRun({
      streamUrl: `${origin}/api/edits/${editOpened.id}/stream?target=sample`,
      pollUrl: `${origin}/api/edits/${editOpened.id}?target=sample`,
      streaming: true,
      stillMine: () => true,
      pollMs: 700,
      onChunk: chunk => { if (chunk.preview) editPreviews.push(chunk.preview); },
    });
    const editTotalMs = Date.now() - editStartAt;
    assert.equal(editOutcome?.ok, true);
    assert.deepEqual(editOutcome?.result, {
      status: 'completed',
      quote,
      replacement: '夕方に川沿いへ回りました。',
      rationale: '簡潔にしました',
      base_revision: draft.revision,
    });
    assert.ok(editPreviews.some(p => p.includes('夕方に')), 'should stream partial edit preview');
    assert.ok(editTotalMs < 600, `expected streamed edit < 600ms, got ${editTotalMs}ms`);

    // 3. Cancellation mid-stream aborts upstream request, closes SSE with cancelled status, never returns completed edit.
    nextChunks = [`{"quote":${json(quote)},"replacement":"途中まで`];
    holdStream = true;
    const cancelStart = await (await api('/api/edits', {
      method: 'POST',
      body: json({ target: 'sample', revision: draft.revision, quote, occurrence: 1, context_before: '', context_after: '', request: '短くして' }),
    })).json();
    const closedBefore = upstreamClosed;
    let cancelSent = false;
    const cancelOutcome = await awaitAgentRun({
      streamUrl: `${origin}/api/edits/${cancelStart.id}/stream?target=sample`,
      pollUrl: `${origin}/api/edits/${cancelStart.id}?target=sample`,
      streaming: true,
      stillMine: () => true,
      onChunk: () => {
        if (!cancelSent) {
          cancelSent = true;
          void api(`/api/edits/${cancelStart.id}?target=sample`, { method: 'DELETE' });
        }
      },
    });
    assert.equal(cancelOutcome?.ok, true);
    assert.equal(cancelOutcome?.result.status, 'failed');
    assert.equal(cancelOutcome?.result.errorCode, 'cancelled');
    // TCP FIN propagation to the local fake upstream settles asynchronously within a few milliseconds.
    const deadline = Date.now() + 500;
    while (upstreamClosed <= closedBefore && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 10));
    }
    assert.ok(upstreamClosed > closedBefore, 'cancelling mid-stream must close upstream HTTP connection');
  } finally {
    await new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); });
    await new Promise(resolve => { fakeAnthropic.closeAllConnections?.(); fakeAnthropic.close(resolve); });
    await rm(tmp, { recursive: true, force: true });
    for (const key of ENV_KEYS) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
});

test('non-streaming adapters keep streaming: false, return 204 on /stream, and client falls back cleanly to GET polling', async () => {
  assert.equal(descriptorFor('claude-cli').capabilities.streaming, false);
  assert.equal(descriptorFor('codex-cli').capabilities.streaming, false);
  assert.equal(descriptorFor('hermes-runs').capabilities.streaming, false);
  assert.equal(descriptorFor('anthropic').capabilities.streaming, true);

  const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];

  const runs = new Map();
  const hermes = http.createServer(async (req, res) => {
    await readAll(req);
    if (req.method === 'POST' && req.url === '/v1/runs') {
      const id = `run-${runs.size + 1}`;
      runs.set(id, { status: 'completed', output: json({ answer: 'Non-streaming answer.' }) });
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(json({ run_id: id, status: 'queued' }));
      return;
    }
    const m = req.url?.match(/^\/v1\/runs\/(run-\d+)$/);
    if (m && runs.has(m[1])) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(json({ run_id: m[1], ...runs.get(m[1]) }));
      return;
    }
    res.writeHead(404); res.end();
  });
  const hermesPort = await listen(hermes);
  Object.assign(process.env, {
    BRAGI_AGENT: 'hermes',
    BRAGI_HERMES_API_URL: `http://127.0.0.1:${hermesPort}`,
    BRAGI_HERMES_API_KEY: 'fake',
  });

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-fallback-'));
  const run = path.join(tmp, 'run');
  await cp(fixture, run, { recursive: true });
  const server = await createEditorServer({ run, port: 0, distill: null });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });

  try {
    const target = (await (await api('/api/targets')).json())[0].id;
    const draft = await (await api(`/api/drafts/${target}`)).json();
    const opened = await (await api('/api/asks', {
      method: 'POST',
      body: json({ target, revision: draft.revision, scope: { kind: 'article' }, question: '要約は？' }),
    })).json();
    assert.equal(opened.streaming, undefined, 'non-streaming provider does not advertise streaming');

    // Direct /stream request returns 204 No Content.
    const streamRes = await api(`/api/asks/${opened.id}/stream?target=${target}`);
    assert.equal(streamRes.status, 204);

    // Client awaitAgentRun even when forced with streaming: true gracefully falls back on 204 to GET polling.
    const outcome = await awaitAgentRun({
      streamUrl: `${origin}/api/asks/${opened.id}/stream?target=${target}`,
      pollUrl: `${origin}/api/asks/${opened.id}?target=${target}`,
      streaming: true,
      stillMine: () => true,
      pollMs: 20,
      maxPolls: 20,
    });
    assert.equal(outcome?.ok, true);
    assert.equal(outcome?.result.status, 'completed');
    assert.equal(outcome?.result.answer, 'Non-streaming answer.');
  } finally {
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => hermes.close(resolve));
    await rm(tmp, { recursive: true, force: true });
    for (const key of ENV_KEYS) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
});
