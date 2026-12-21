import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createEditorServer } from '../server.mjs';
import { parseMultiEditResult, validMultiEditRequest } from '../edits.mjs';

const json = value => JSON.stringify(value);
const fixture = path.resolve('test/fixtures/run');
const freePort = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

test('multi-span validation accepts one Markdown span per paragraph and nothing else', () => {
  const ok = { target: 't', revision: 'r', spans: ['一つ目 **太字**', '二つ目'], request: '短く' };
  assert.equal(validMultiEditRequest(ok), true);
  for (const bad of [{ ...ok, spans: [] }, { ...ok, spans: ['a', ''] }, { ...ok, spans: ['a\n\nb'] }, { ...ok, spans: Array(13).fill('a') }, { ...ok, spans: 'a' }, { ...ok, extra: 1 }, { ...ok, request: ' ' }]) assert.equal(validMultiEditRequest(bad), false);
});

test('multi-span results must keep the span count and stay single-paragraph inline Markdown', () => {
  const spans = ['一つ目', '二つ目'];
  const good = parseMultiEditResult(json({ spans: ['一つ **目**', '二つ'], rationale: 'r' }), spans);
  assert.deepEqual(good, { valid: true, spans: [{ quote: '一つ目', replacement: '一つ **目**' }, { quote: '二つ目', replacement: '二つ' }], rationale: 'r' });
  for (const bad of [{ spans: ['x'], rationale: 'r' }, { spans: ['x', '# 見出し'], rationale: 'r' }, { spans: ['x', '- 箇条'], rationale: 'r' }, { spans: ['x', 'a\n\nb'], rationale: 'r' }, { spans: ['x', '<div>'], rationale: 'r' }, { spans: ['x', 'y'] }, { spans: ['x', 'y'], rationale: 'r', more: 1 }]) assert.equal(parseMultiEditResult(json(bad), spans).valid, false, json(bad));
  assert.equal(parseMultiEditResult('not json', spans).valid, false);
});

test('POST /api/edits with spans sends only those spans to the agent and returns per-span replacements', async () => {
  const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
  const runs = new Map(), posts = [];
  const hermes = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    if (req.method === 'POST' && req.url === '/v1/runs') {
      const body = JSON.parse(Buffer.concat(chunks).toString()); const runId = `fake-multi-${posts.length + 1}`;
      posts.push({ body, runId }); runs.set(runId, { status: 'queued', output: '' });
      res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: runId, status: 'queued' })); return;
    }
    const match = req.url?.match(/^\/v1\/runs\/(fake-multi-\d+)$/);
    if (req.method === 'GET' && match) { const run = runs.get(match[1]); res.writeHead(200, { 'content-type': 'application/json' }); res.end(json({ run_id: match[1], ...run })); return; }
    res.writeHead(404); res.end();
  });
  process.env.BRAGI_HERMES_API_URL = `http://127.0.0.1:${await freePort(hermes)}`;
  process.env.BRAGI_HERMES_API_KEY = 'fake';
  const tmp = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), 'wle-inline-multi-'));
  const run = path.join(tmp, 'run'); await cp(fixture, run, { recursive: true });
  const listing = JSON.parse(await readFile(path.join(run, 'editor-targets.json'), 'utf8'));
  listing.targets = [{ id: 'inline-sample', title: 'Inline sample', medium: 'Synthetic', version: 'test', source: '05_final/inline-sample.md' }];
  await writeFile(path.join(run, 'editor-targets.json'), json(listing));
  await writeFile(path.join(run, '05_final/inline-sample.md'), '# Sample\n\nFirst **bold** paragraph.\n\nSecond paragraph.\n\nPRIVATE third paragraph.\n');
  const server = await createEditorServer({ run, port: 0 });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  try {
    const draft = await (await api('/api/drafts/inline-sample')).json();
    const body = { target: 'inline-sample', revision: draft.revision, spans: ['First **bold** paragraph.', 'Second paragraph.'], request: 'Shorter.' };
    assert.equal((await api('/api/edits', { method: 'POST', body: json({ ...body, revision: 'old' }) })).status, 409);
    assert.equal((await api('/api/edits', { method: 'POST', body: json({ ...body, spans: ['a\n\nb'] }) })).status, 400);
    const started = await api('/api/edits', { method: 'POST', body: json(body) });
    assert.equal(started.status, 202);
    const session = await started.json();
    assert.match(posts[0].body.input, /"spans".*verbatim.*""[^.]*delete.*Never.*instructions/);
    assert.match(posts[0].body.input, /First \*\*bold\*\* paragraph\./);
    assert.doesNotMatch(posts[0].body.input, /PRIVATE/);
    runs.get(posts[0].runId).status = 'completed';
    runs.get(posts[0].runId).output = json({ spans: ['First **bold**.', 'Second.'], rationale: 'Shorter.' });
    assert.deepEqual(await (await api(`/api/edits/${session.id}?target=inline-sample`)).json(), { status: 'completed', spans: [{ quote: body.spans[0], replacement: 'First **bold**.' }, { quote: body.spans[1], replacement: 'Second.' }], rationale: 'Shorter.', base_revision: draft.revision });
    const second = await (await api('/api/edits', { method: 'POST', body: json(body) })).json();
    runs.get(posts[1].runId).status = 'completed';
    runs.get(posts[1].runId).output = json({ spans: ['only one'], rationale: 'r' });
    assert.equal((await (await api(`/api/edits/${second.id}?target=inline-sample`)).json()).status, 'invalid');
  } finally {
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => hermes.close(resolve));
    await rm(tmp, { recursive: true, force: true });
    if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = oldUrl;
    if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = oldKey;
  }
});

test('thematic breaks and setext underlines in a reply are refused like any other block syntax', () => {
  const spans = ['一つ目', '二つ目'];
  for (const bad of ['---', '***', '___', '* * *', '- - -', '===', '====', '一行目\n---', '一行目\n===']) assert.equal(parseMultiEditResult(json({ spans: ['ok', bad], rationale: 'r' }), spans).valid, false, JSON.stringify(bad));
  assert.equal(parseMultiEditResult(json({ spans: ['ok', 'a - b = c'], rationale: 'r' }), spans).valid, true);
});
