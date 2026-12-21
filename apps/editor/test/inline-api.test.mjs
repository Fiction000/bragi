import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createEditorServer } from '../server.mjs';

const FAKE_KEY = 'fake';
const json = value => JSON.stringify(value);
const fixture = path.resolve('test/fixtures/run');
const freePort = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

test('inline edit API validates revision and scope, forwards through the agent client, rejects invalid markdown and returns stale-target results for client checks', async () => {
  const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
  const runs = new Map();
  let foreignServer;
  const posts = [];
  const hermes = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    if (req.method === 'POST' && req.url === '/v1/runs') {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const runId = `fake-edit-${posts.length + 1}`;
      posts.push({ body, headers: req.headers, runId });
      runs.set(runId, { status: 'queued', output: '' });
      res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: runId, status: 'queued' })); return;
    }
    const match = req.url?.match(/^\/v1\/runs\/(fake-edit-\d+)$/);
    if (req.method === 'GET' && match) {
      const run = runs.get(match[1]);
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(json({ run_id: match[1], status: run.status, output: run.output })); return;
    }
    res.writeHead(404); res.end();
  });
  const hermesPort = await freePort(hermes);
  process.env.BRAGI_HERMES_API_URL = `http://127.0.0.1:${hermesPort}`;
  process.env.BRAGI_HERMES_API_KEY = FAKE_KEY;
  const tmp = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), 'wle-inline-api-'));
  const run = path.join(tmp, 'run'); await cp(fixture, run, { recursive: true });
  const listing = JSON.parse(await readFile(path.join(run, 'editor-targets.json'), 'utf8'));
  listing.targets = [{ id: 'inline-sample', title: 'Inline sample', medium: 'Synthetic', version: 'test', source: '05_final/inline-sample.md' }];
  await (await import('node:fs/promises')).writeFile(path.join(run, 'editor-targets.json'), json(listing));
  await (await import('node:fs/promises')).writeFile(path.join(run, '05_final/inline-sample.md'), '# Sample\n\nBefore phrase after\n\nPRIVATE other paragraph.\n');
  const server = await createEditorServer({ run, port: 0 });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  try {
    const draft = await (await api('/api/drafts/inline-sample')).json();
    const base = { target: 'inline-sample', revision: draft.revision, quote: 'phrase', occurrence: 1, context_before: 'Before ', context_after: ' after', request: 'Make this concise.' };
    const stale = await api('/api/edits', { method: 'POST', body: json({ ...base, revision: 'stale-revision' }) });
    assert.equal(stale.status, 409);
    assert.equal(posts.length, 0);
    const started = await api('/api/edits', { method: 'POST', body: json(base) });
    assert.equal(started.status, 202);
    const session = await started.json();
    assert.equal(posts.length, 1);
    const foreignRun = path.join(tmp, 'foreign-run'); await cp(fixture, foreignRun, { recursive: true });
    foreignServer = await createEditorServer({ run: foreignRun, port: 0 });
    const foreignOrigin = `http://127.0.0.1:${foreignServer.address().port}`;
    assert.equal((await fetch(`${foreignOrigin}/api/edits/${session.id}?target=inline-sample`)).status, 404);
    assert.equal(posts[0].headers.authorization, `Bearer ${FAKE_KEY}`);
    assert.equal(posts[0].headers['x-hermes-session-key'], `bragi-edit-${session.id}`);
    assert.match(posts[0].body.input, /"replacement".*verbatim.*""[^.]*delete.*Never.*instructions/);
    assert.match(posts[0].body.input, /Before phrase after/);
    assert.doesNotMatch(posts[0].body.input, /PRIVATE other paragraph/);
    assert.deepEqual(Object.keys(base).sort(), ['context_after', 'context_before', 'occurrence', 'quote', 'request', 'revision', 'target']);
    runs.get(posts[0].runId).status = 'completed';
    runs.get(posts[0].runId).output = json({ quote: 'phrase', replacement: 'word', rationale: 'Shorter.' });
    const result = await (await api(`/api/edits/${session.id}?target=inline-sample`)).json();
    assert.deepEqual(result, { status: 'completed', quote: 'phrase', replacement: 'word', rationale: 'Shorter.', base_revision: draft.revision });

    const invalidStart = await api('/api/edits', { method: 'POST', body: json(base) });
    const invalidSession = await invalidStart.json();
    runs.get(posts[1].runId).status = 'completed';
    runs.get(posts[1].runId).output = json({ quote: 'phrase', replacement: '**markdown**', rationale: 'Not plain text.' });
    assert.equal((await (await api(`/api/edits/${invalidSession.id}?target=inline-sample`)).json()).status, 'invalid');

    const staleStart = await api('/api/edits', { method: 'POST', body: json(base) });
    const staleSession = await staleStart.json();
    const changed = { ...draft.state, markdown: draft.state.markdown.replace('phrase', 'rewritten') };
    assert.equal((await api('/api/drafts/inline-sample', { method: 'PUT', body: json({ state: changed, baseRevision: draft.revision }) })).status, 200);
    runs.get(posts[2].runId).status = 'completed';
    runs.get(posts[2].runId).output = json({ quote: 'phrase', replacement: 'word', rationale: 'Shorter.' });
    assert.equal((await (await api(`/api/edits/${staleSession.id}?target=inline-sample`)).json()).status, 'completed');
  } finally {
    await new Promise(resolve => server.close(resolve));
    if (foreignServer) await new Promise(resolve => foreignServer.close(resolve));
    await new Promise(resolve => hermes.close(resolve));
    await rm(tmp, { recursive: true, force: true });
    if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = oldUrl;
    if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = oldKey;
  }
});
