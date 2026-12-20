// §2.6-5: a run nobody will read is stopped, not left to run out its five minutes. Discarding a review, closing a question
// or cancelling a ⌘K request ends the CLI's process (tree) or aborts the HTTP request, and the runs server is told to stop.
// Also the connection check (probe) each adapter offers, which spends no tokens and fails only with a ProviderError.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEditorServer } from '../server.mjs';
import { reviewSections } from '../review.mjs';
import { registry } from '../providers/registry.mjs';
import { oneShotProvider, runToEnd } from '../providers/runs.mjs';
import { claudeCliAgent, probeClaudeCli } from '../providers/adapters/claude-cli.mjs';
import { anthropicComplete, probeAnthropic } from '../providers/adapters/anthropic-messages.mjs';
import { hermesProvider, probeRunsServer } from '../providers/adapters/hermes-runs.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, 'fixtures/run');
const json = value => JSON.stringify(value);
const KEY = 'test-only-fake-key';
const ENV_KEYS = ['BRAGI_AGENT', 'BRAGI_HERMES_API_URL', 'BRAGI_HERMES_API_KEY', 'BRAGI_CLAUDE_BIN', 'BRAGI_AGENT_MODEL', 'BRAGI_ANTHROPIC_API_KEY', 'BRAGI_ANTHROPIC_BASE_URL', 'BRAGI_DISTILL'];
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const drain = async req => { for await (const _ of req); };
// Every fake CLI that started, ended at the end whatever happened, so a regression fails here instead of hanging the run.
const started = new Set();
after(() => { for (const pid of started) try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } });
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (check, what, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 20))) { const value = await check(); if (value) return value; }
  assert.fail(`timed out waiting for ${what}`);
};

/** A `claude` that writes its pid and then never answers, or answers `--version` and `auth status` the way `mode` says. */
async function fakeCli(dir, { loggedIn = true } = {}) {
  const pidFile = path.join(dir, 'pid'), script = path.join(dir, 'fake-claude.mjs');
  await writeFile(script, `import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('2.1.337 (Claude Code)\\n'); process.exit(0); }
if (args[0] === 'auth') { process.stdout.write(JSON.stringify({ loggedIn: ${loggedIn} })); process.exit(${loggedIn ? 0 : 1}); }
writeFileSync(${json(pidFile)}, String(process.pid));
process.stdin.resume();
setInterval(() => {}, 1000);
`);
  const bin = path.join(dir, process.platform === 'win32' ? 'fake-claude.cmd' : 'fake-claude');
  await writeFile(bin, process.platform === 'win32' ? `@"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  await chmod(bin, 0o755);
  return { bin, pid: () => readFile(pidFile, 'utf8').then(text => { const pid = Number(text); if (pid) started.add(pid); return pid; }, () => 0) };
}

/** An Anthropic API that holds every request open and notes when the caller goes away. */
async function stallingApi() {
  const state = { requests: 0, closed: 0, paths: [] };
  const server = http.createServer(async (req, res) => {
    state.paths.push(`${req.method} ${req.url}`);
    if (req.method === 'GET' && req.url === '/v1/models') {
      if (req.headers['x-api-key'] !== KEY) { res.writeHead(401); res.end('{}'); return; }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(json({ data: [] })); return;
    }
    state.requests++;
    res.on('close', () => { state.closed++; });
    await drain(req);
  });
  const port = await listen(server);
  return { state, url: `http://127.0.0.1:${port}`, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }) };
}

/** A runs server whose runs never finish, which notes each stop it is asked for. */
async function endlessRuns() {
  const state = { stops: [], started: 0 };
  const server = http.createServer(async (req, res) => {
    await drain(req);
    if (req.headers.authorization !== `Bearer ${KEY}`) { res.writeHead(401); res.end(); return; }
    const send = value => { res.writeHead(value.status ?? 200, { 'content-type': 'application/json' }); res.end(json(value.body)); };
    if (req.method === 'GET' && req.url === '/v1/models') return send({ body: { data: [] } });
    if (req.method === 'POST' && req.url === '/v1/runs') return send({ status: 202, body: { run_id: `run-${++state.started}`, status: 'queued' } });
    const stop = req.url.match(/^\/v1\/runs\/([\w-]+)\/stop$/);
    if (req.method === 'POST' && stop) { state.stops.push(stop[1]); return send({ body: { status: 'stopping' } }); }
    const run = req.url.match(/^\/v1\/runs\/([\w-]+)$/);
    if (run) return send({ body: { run_id: run[1], status: state.stops.includes(run[1]) ? 'cancelled' : 'running' } });
    res.writeHead(404); res.end();
  });
  const port = await listen(server);
  return { state, config: { base: `http://127.0.0.1:${port}`, key: KEY }, env: { BRAGI_AGENT: 'hermes', BRAGI_HERMES_API_URL: `http://127.0.0.1:${port}`, BRAGI_HERMES_API_KEY: KEY }, close: () => new Promise(resolve => server.close(resolve)) };
}

async function withServer(env, fn) {
  const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, env);
  const tmp = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), 'wle-cancel-'));
  const run = path.join(tmp, 'run'); await cp(fixture, run, { recursive: true });
  const server = await createEditorServer({ run, port: 0, distill: null });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body || init.method === 'DELETE' ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  try {
    const target = (await (await api('/api/targets')).json())[0].id;
    const draft = await (await api(`/api/drafts/${target}`)).json();
    return await fn({ api, target, draft });
  } finally {
    await new Promise(resolve => server.close(resolve));
    for (const key of ENV_KEYS) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    await rm(tmp, { recursive: true, force: true });
  }
}

const startReview = async ({ api, target, draft }) => {
  const section = reviewSections(draft.state.markdown)[0];
  const start = await api(`/api/reviews/start?target=${target}`, { method: 'POST', body: json({ sectionId: section.section_id, baseRevision: draft.revision }) });
  assert.equal(start.status, 202);
  return start.json();
};

test('cancel(runId) ends a running CLI at once and the run reads as cancelled; a late answer cannot revive it', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-cancel-cli-'));
  try {
    const cli = await fakeCli(tmp);
    const runs = oneShotProvider('claude', claudeCliAgent({ command: cli.bin }), { vision: true });
    const { runId } = await runs.start({ input: 'x', idempotencyKey: 'c1', conversationKey: 'c1' });
    const pid = await until(cli.pid, 'the CLI to start');
    assert.ok(alive(pid));
    const at = Date.now();
    assert.deepEqual(await runs.cancel(runId), { run_id: runId, status: 'cancelled', error: 'claude-cli: cancelled', errorCode: 'cancelled', provider: 'claude-cli' });
    await until(() => !alive(pid), 'the CLI to end');
    assert.ok(Date.now() - at < 5000);
    await new Promise(r => setTimeout(r, 50));
    assert.equal((await runs.get(runId)).status, 'cancelled', 'the process ending does not turn the run into a failure');
    // A run already over is left as it is.
    const done = oneShotProvider('done', async () => 'answer');
    const finished = await done.start({ input: 'y', idempotencyKey: 'd1', conversationKey: 'd1' });
    await new Promise(r => setTimeout(r, 0));
    assert.equal((await done.cancel(finished.runId)).status, 'completed');
    assert.equal((await done.cancel('no-such-run')).status, 'interrupted');
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('cancel(runId) aborts an HTTP request still waiting for its answer', async () => {
  const api = await stallingApi();
  try {
    const runs = oneShotProvider('anthropic', anthropicComplete({ apiKey: KEY, baseUrl: api.url }), { vision: true });
    const { runId } = await runs.start({ input: 'x', idempotencyKey: 'h1', conversationKey: 'h1' });
    await until(() => api.state.requests === 1, 'the request to arrive');
    assert.equal((await runs.cancel(runId)).errorCode, 'cancelled');
    await until(() => api.state.closed === 1, 'the request to be aborted', 2000);
  } finally { await api.close(); }
});

test('a signal stops a run polled to its end, and the run is cancelled with it', async () => {
  const runs = await endlessRuns();
  try {
    const controller = new AbortController();
    const waiting = runToEnd(hermesProvider(runs.config), { input: 'x', idempotencyKey: 'r1', conversationKey: 'r1' }, { signal: controller.signal });
    await until(() => runs.state.started === 1, 'the run to start');
    controller.abort();
    await assert.rejects(waiting, { kind: 'cancelled', provider: 'hermes-runs' });
    assert.deepEqual(runs.state.stops, ['run-1'], 'the runs server was asked to stop the run');
    // Past its time limit, the same.
    await assert.rejects(runToEnd(hermesProvider(runs.config), { input: 'y', idempotencyKey: 'r2', conversationKey: 'r2' }, { timeoutMs: 50 }), { kind: 'timeout' });
    assert.deepEqual(runs.state.stops, ['run-1', 'run-2']);
    // Given up on before it began: nothing is started at all.
    await assert.rejects(runToEnd(hermesProvider(runs.config), { input: 'z', idempotencyKey: 'r3', conversationKey: 'r3' }, { signal: AbortSignal.abort() }), { kind: 'cancelled', provider: 'hermes-runs' });
    assert.equal(runs.state.started, 2);
  } finally { await runs.close(); }
});

test('the Anthropic call refuses a redirect, so the key never follows one to another host', async () => {
  let init;
  const complete = anthropicComplete({ apiKey: KEY, baseUrl: 'http://127.0.0.1:9', fetchImpl: async (_url, options) => { init = options; return new Response(json({ content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn' }), { status: 200 }); } });
  await complete('x');
  assert.equal(init.redirect, 'error');
});

test('discarding a review that is still running ends the CLI process', { timeout: 30_000 }, async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-cancel-review-'));
  try {
    const cli = await fakeCli(tmp);
    await withServer({ BRAGI_AGENT: 'claude', BRAGI_CLAUDE_BIN: cli.bin }, async ctx => {
      const session = await startReview(ctx);
      const pid = await until(cli.pid, 'the review CLI to start');
      const discarded = await ctx.api(`/api/reviews/${session.id}/discard?target=${ctx.target}`, { method: 'POST', body: json({ discardAll: true }) });
      assert.equal(discarded.status, 200);
      assert.equal((await discarded.json()).status, 'discarded');
      await until(() => !alive(pid), 'the review CLI to end');
    });
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('discarding a review on the runs server asks it to stop the run', async () => {
  const runs = await endlessRuns();
  try {
    await withServer(runs.env, async ctx => {
      const session = await startReview(ctx);
      assert.equal((await ctx.api(`/api/reviews/${session.id}/discard?target=${ctx.target}`, { method: 'POST', body: json({ discardAll: true }) })).status, 200);
      assert.deepEqual(runs.state.stops, ['run-1']);
    });
  } finally { await runs.close(); }
});

test('closing a question or cancelling a ⌘K request aborts its HTTP call, and the request reads as cancelled', async () => {
  const api = await stallingApi();
  try {
    await withServer({ BRAGI_AGENT: 'anthropic', BRAGI_ANTHROPIC_API_KEY: KEY, BRAGI_ANTHROPIC_BASE_URL: api.url }, async ({ api: editor, target, draft }) => {
      const ask = await (await editor('/api/asks', { method: 'POST', body: json({ target, revision: draft.revision, scope: { kind: 'article' }, question: 'いつの話？' }) })).json();
      await until(() => api.state.requests === 1, 'the question to reach the API');
      assert.equal((await editor(`/api/asks/${ask.id}?target=${target}`, { method: 'DELETE' })).status, 200);
      await until(() => api.state.closed === 1, 'the question\'s request to be aborted', 2000);
      assert.deepEqual(await (await editor(`/api/asks/${ask.id}?target=${target}`)).json(), { status: 'failed', error: '質問を停止しました', errorCode: 'cancelled' });
      assert.equal((await editor(`/api/asks/${ask.id}?target=other`, { method: 'DELETE' })).status, 404, 'only the draft that asked can cancel');

      const quote = '夕方、買い物の帰りに川沿いの道へ回りました。';
      const edit = await (await editor('/api/edits', { method: 'POST', body: json({ target, revision: draft.revision, quote, occurrence: 1, context_before: '', context_after: '', request: '短くして' }) })).json();
      await until(() => api.state.requests === 2, 'the edit to reach the API');
      assert.equal((await editor(`/api/edits/${edit.id}?target=${target}`, { method: 'DELETE' })).status, 200);
      await until(() => api.state.closed === 2, 'the edit\'s request to be aborted', 2000);
      assert.equal((await (await editor(`/api/edits/${edit.id}?target=${target}`)).json()).errorCode, 'cancelled');
    });
  } finally { await api.close(); }
});

test('probe: each adapter checks its connection without a prompt, and fails only with a ProviderError', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-probe-'));
  const api = await stallingApi();
  const runs = await endlessRuns();
  try {
    const cli = await fakeCli(tmp);
    assert.deepEqual(await probeClaudeCli({ command: cli.bin }), { ok: true, provider: 'claude-cli', version: '2.1.337' });
    assert.equal(await cli.pid(), 0, 'no prompt was run');
    const out = await mkdtemp(path.join(os.tmpdir(), 'wle-probe-out-'));
    const loggedOut = await fakeCli(out, { loggedIn: false });
    await assert.rejects(probeClaudeCli({ command: loggedOut.bin }), { name: 'ProviderError', kind: 'not_logged_in' });
    await rm(out, { recursive: true, force: true });
    await assert.rejects(probeClaudeCli({ command: path.join(tmp, 'no-such-claude') }), { kind: 'not_installed' });

    assert.deepEqual(await probeAnthropic({ apiKey: KEY, baseUrl: api.url }), { ok: true, provider: 'anthropic' });
    await assert.rejects(probeAnthropic({ apiKey: 'wrong', baseUrl: api.url }), { kind: 'auth' });
    assert.deepEqual(api.state.paths, ['GET /v1/models', 'GET /v1/models'], 'only the models list was asked for');
    assert.equal(api.state.requests, 0, 'no message was sent');

    assert.deepEqual(await probeRunsServer(runs.config), { ok: true, provider: 'hermes-runs' });
    await assert.rejects(probeRunsServer({ ...runs.config, key: 'wrong' }), { kind: 'auth' });
    assert.equal(runs.state.started, 0, 'no run was started');

    // The registry hands out the same check for whatever is chosen.
    assert.equal((await registry.provider(null, { BRAGI_AGENT: 'claude', BRAGI_CLAUDE_BIN: cli.bin }).probe()).provider, 'claude-cli');
    assert.equal((await registry.provider(null, runs.env).probe()).provider, 'hermes-runs');
    assert.equal(registry.provider(null, {}), null);
    const bin = path.join(tmp, 'bin'), claude = path.join(bin, process.platform === 'win32' ? 'claude.cmd' : 'claude');
    await mkdir(bin);
    await writeFile(claude, '#!/bin/sh\n'); await chmod(claude, 0o755);
    const found = await registry.detect({ env: { PATH: bin, BRAGI_HERMES_API_URL: runs.env.BRAGI_HERMES_API_URL, BRAGI_HERMES_API_KEY: KEY }, home: path.join(tmp, 'home'), systemDirs: [], keychain: () => null });
    assert.deepEqual(found, [{ id: 'claude-cli', found: true, path: claude }, { id: 'codex-cli', found: false }, { id: 'anthropic', found: true, keyConfigured: false }, { id: 'hermes-runs', found: true }]);
  } finally {
    await api.close(); await runs.close();
    await rm(tmp, { recursive: true, force: true });
  }
});
