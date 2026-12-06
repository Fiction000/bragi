// The same ⌘K edit and section-review round trip, run against every agent implementation.
// Each fake stands in for the real service at its own boundary (HTTP for the runs server and the Anthropic API, a CLI process
// for Claude Code) and answers from the same fake model, so a difference in behaviour is a difference in the adapter.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEditorServer } from '../server.mjs';
import { reviewSections } from '../review.mjs';
import { agentFromEnv, anthropicComplete, oneShotProvider } from '../agent.mjs';
import { fakeModel } from './fixtures/fake-model.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, 'fixtures/run');
const json = value => JSON.stringify(value);
const FAKE_KEY = 'test-only-fake-key';
const QUOTE = '夕方、買い物の帰りに川沿いの道へ回りました。';
const ENV_KEYS = ['BRAGI_AGENT', 'BRAGI_HERMES_API_URL', 'BRAGI_HERMES_API_KEY', 'BRAGI_CLAUDE_BIN', 'BRAGI_AGENT_MODEL', 'BRAGI_ANTHROPIC_API_KEY', 'BRAGI_ANTHROPIC_BASE_URL', 'FAKE_MODEL_LOG'];
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const body = async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); return Buffer.concat(chunks).toString(); };

async function fakeRunsServer(prompts) {
  const runs = new Map();
  const server = http.createServer(async (req, res) => {
    const text = await body(req);
    if (req.headers.authorization !== `Bearer ${FAKE_KEY}`) { res.writeHead(401); res.end(); return; }
    if (req.method === 'POST' && req.url === '/v1/runs') {
      const { input } = JSON.parse(text);
      prompts.push(input);
      // The runs server keeps the conversation itself; the adapter sends only the new turn.
      const runId = `hermes-run-${runs.size + 1}`;
      runs.set(runId, fakeModel(input));
      res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: runId, status: 'queued' })); return;
    }
    const events = req.url?.match(/^\/v1\/runs\/([\w-]+)\/events$/);
    if (events) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end('id: 1\ndata: {"type":"done"}\n\n'); return; }
    const match = req.url?.match(/^\/v1\/runs\/([\w-]+)$/);
    if (req.method === 'GET' && match && runs.has(match[1])) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(json({ run_id: match[1], status: 'completed', output: runs.get(match[1]) })); return; }
    res.writeHead(404); res.end();
  });
  const port = await listen(server);
  return { env: { BRAGI_HERMES_API_URL: `http://127.0.0.1:${port}`, BRAGI_HERMES_API_KEY: FAKE_KEY }, close: () => new Promise(r => server.close(r)) };
}

async function fakeAnthropic(prompts) {
  const server = http.createServer(async (req, res) => {
    const text = await body(req);
    if (req.method !== 'POST' || req.url !== '/v1/messages' || req.headers['x-api-key'] !== FAKE_KEY || !req.headers['anthropic-version']) { res.writeHead(401); res.end(); return; }
    const request = JSON.parse(text);
    assert.equal(request.model, 'fake-model');
    const prompt = request.messages.at(-1).content;
    prompts.push(prompt);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(json({ content: [{ type: 'text', text: fakeModel(prompt) }] }));
  });
  const port = await listen(server);
  return { env: { BRAGI_AGENT: 'anthropic', BRAGI_ANTHROPIC_API_KEY: FAKE_KEY, BRAGI_ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, BRAGI_AGENT_MODEL: 'fake-model' }, close: () => new Promise(r => server.close(r)) };
}

async function fakeClaudeCli(prompts, tmp) {
  // A stand-in for `claude -p --output-format json`: prompt on stdin, {"result": ...} on stdout.
  const log = path.join(tmp, 'claude-prompts.jsonl');
  const bin = path.join(tmp, process.platform === 'win32' ? 'fake-claude.cmd' : 'fake-claude');
  const script = path.join(tmp, 'fake-claude.mjs');
  await writeFile(script, `import { appendFileSync } from 'node:fs';\nimport { fakeModel } from ${json(new URL('./fixtures/fake-model.mjs', import.meta.url).href)};\nlet input = '';\nprocess.stdin.on('data', d => { input += d; });\nprocess.stdin.on('end', () => { appendFileSync(process.env.FAKE_MODEL_LOG, JSON.stringify(input) + '\\n'); process.stdout.write(JSON.stringify({ result: fakeModel(input) })); });\n`);
  await writeFile(bin, process.platform === 'win32' ? `@"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  await chmod(bin, 0o755);
  return {
    env: { BRAGI_AGENT: 'claude', BRAGI_CLAUDE_BIN: bin, FAKE_MODEL_LOG: log },
    async sync() { prompts.splice(0, prompts.length, ...(await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line))); },
    close: async () => {},
  };
}

const providers = [
  { name: 'hermes', make: fakeRunsServer, stream: true, replaysConversation: false },
  { name: 'claude', make: fakeClaudeCli, stream: false, replaysConversation: true },
  { name: 'anthropic', make: fakeAnthropic, stream: false, replaysConversation: true },
];

for (const provider of providers) {
  test(`agent contract (${provider.name}): ⌘K edit and section review round trip`, async () => {
    const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
    for (const key of ENV_KEYS) delete process.env[key];
    const tmp = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), `wle-agent-${provider.name}-`));
    const prompts = [];
    const fake = await provider.make(prompts, tmp);
    Object.assign(process.env, fake.env);
    const run = path.join(tmp, 'run'); await cp(fixture, run, { recursive: true });
    const server = await createEditorServer({ run, port: 0 });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
    const until = async (read, done, what) => {
      for (let i = 0; i < 200; i++) { const value = await read(); if (done(value)) return value; await new Promise(r => setTimeout(r, 25)); }
      assert.fail(`${provider.name}: timed out waiting for ${what}`);
    };
    try {
      assert.deepEqual(await (await api('/api/edits/enabled')).json(), { enabled: true, agent: provider.name });
      const targetId = (await (await api('/api/targets')).json())[0].id;
      assert.deepEqual(await (await api(`/api/reviews/enabled?target=${targetId}`)).json(), { enabled: true, agent: provider.name });
      let draft = await (await api(`/api/drafts/${targetId}`)).json();

      // ⌘K: an inline edit of one quoted sentence.
      const quoteAt = draft.state.markdown.indexOf(QUOTE);
      assert.ok(quoteAt >= 0, 'the fixture holds the quoted sentence');
      const started = await api('/api/edits', { method: 'POST', body: json({ target: targetId, revision: draft.revision, quote: QUOTE, occurrence: 1, context_before: '', context_after: '', request: '短くして' }) });
      assert.equal(started.status, 202);
      const edit = await until(async () => (await api(`/api/edits/${(await started.clone().json()).id}?target=${targetId}`)).json(), value => value.status !== 'queued' && value.status !== 'running', 'the edit');
      assert.deepEqual({ status: edit.status, quote: edit.quote, replacement: edit.replacement }, { status: 'completed', quote: QUOTE, replacement: '夕方、川沿いを歩きました。' });

      // Section review: start, read a valid result, apply the finding.
      const section = reviewSections(draft.state.markdown).find(item => item.content.includes(QUOTE));
      const start = await api(`/api/reviews/start?target=${targetId}`, { method: 'POST', body: json({ sectionId: section.section_id, baseRevision: draft.revision }) });
      assert.equal(start.status, 202);
      const session = await start.json();
      const reviewed = await until(async () => (await api(`/api/reviews/${session.id}?target=${targetId}`)).json(), value => value.result, 'the review');
      assert.equal(reviewed.result.state, 'valid', JSON.stringify(reviewed.result));
      assert.equal(reviewed.result.findings[0].anchor.quote, QUOTE);
      const events = await api(`/api/reviews/${session.id}/events?target=${targetId}`);
      assert.equal(events.status, provider.stream ? 200 : 204);
      await events.arrayBuffer();
      const applied = await api(`/api/reviews/${session.id}/apply?target=${targetId}`, { method: 'POST', body: json({ findingId: 'f1' }) });
      assert.equal(applied.status, 200);
      assert.ok((await applied.json()).markdown.includes('夕方、買い物の帰りに川沿いを歩きました。'));

      // A follow-up turn in the same review continues the conversation.
      const talk = await api(`/api/reviews/${session.id}/talk?target=${targetId}`, { method: 'POST', body: json({ message: 'なぜ？' }) });
      assert.equal(talk.status, 202);
      const answered = await until(async () => (await api(`/api/reviews/${session.id}?target=${targetId}`)).json(), value => value.result, 'the talk answer');
      assert.equal(answered.result.state, 'valid', JSON.stringify(answered.result));
      await fake.sync?.();
      assert.equal(prompts.length, 3, 'one agent call per edit, review and talk');
      assert.ok(prompts[1].includes(`section_id=${section.section_id}`) && prompts[1].includes(QUOTE));
      assert.ok(prompts[2].includes('User: なぜ？'));
      // Agents without their own memory get the earlier turn replayed; the runs server keeps it under the session key.
      assert.equal(prompts[2].includes('<turn 1>'), provider.replaysConversation);
    } finally {
      await new Promise(resolve => server.close(resolve));
      await fake.close();
      for (const key of ENV_KEYS) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
      await rm(tmp, { recursive: true, force: true });
    }
  });
}

test('agent choice: the runs server stays the default when its URL and key are set; a bad choice is refused', () => {
  assert.equal(agentFromEnv({}), null);
  assert.equal(agentFromEnv({ BRAGI_HERMES_API_URL: 'http://127.0.0.1:8642', BRAGI_HERMES_API_KEY: FAKE_KEY }).name, 'hermes');
  assert.equal(agentFromEnv({ BRAGI_AGENT: 'claude' }).name, 'claude');
  assert.throws(() => agentFromEnv({ BRAGI_AGENT: 'hermes' }), { status: 503 });
  assert.throws(() => agentFromEnv({ BRAGI_AGENT: 'anthropic' }, { keychain: () => null }), { status: 503 });
  assert.equal(agentFromEnv({ BRAGI_AGENT: 'anthropic' }, { keychain: () => 'from-keychain' }).name, 'anthropic');
  assert.throws(() => agentFromEnv({ BRAGI_AGENT: 'gpt' }), { status: 503 });
  // The same configuration keeps the same runs: a poll after a start must reach the run it started.
  assert.equal(agentFromEnv({ BRAGI_AGENT: 'claude' }), agentFromEnv({ BRAGI_AGENT: 'claude' }));
});

test('one-shot runs: idempotent start, failure and restart are reported, old runs are pruned', async () => {
  let clock = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const calls = [];
  const agent = oneShotProvider('test', async prompt => { calls.push(prompt); if (prompt === 'boom') throw new Error('agent said no'); await gate; return `answer to ${prompt}`; }, { now: () => clock });
  const first = await agent.start({ input: 'a', idempotencyKey: 'k1', conversationKey: 'c1' });
  assert.deepEqual(await agent.start({ input: 'a', idempotencyKey: 'k1', conversationKey: 'c1' }), { runId: first.runId, status: 'running' });
  assert.equal((await agent.get(first.runId)).status, 'running');
  release(); await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(await agent.get(first.runId), { run_id: first.runId, status: 'completed', output: 'answer to a' });
  const failed = await agent.start({ input: 'boom', idempotencyKey: 'k2', conversationKey: 'c2' });
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(await agent.get(failed.runId), { run_id: failed.runId, status: 'failed', error: 'agent said no' });
  assert.equal((await agent.get('unknown-run')).status, 'interrupted');
  clock = 31 * 60 * 1000;
  await agent.start({ input: 'later', idempotencyKey: 'k3', conversationKey: 'c3' });
  assert.equal((await agent.get(first.runId)).status, 'interrupted');
  assert.equal(calls.filter(prompt => prompt === 'a').length, 1);
});

test('follow-ups: Keychain read once, fenced JSON unwrapped, history trimmed by whole turns', async () => {
  const { anthropicComplete } = await import('../agent.mjs');
  let reads = 0;
  const keychain = () => { reads++; return 'kc-key'; };
  const a = agentFromEnv({ BRAGI_AGENT: 'anthropic', BRAGI_ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' }, { keychain });
  const b = agentFromEnv({ BRAGI_AGENT: 'anthropic', BRAGI_ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' }, { keychain });
  assert.equal(a, b);
  assert.equal(reads, 1, 'the Keychain is not read on every poll');

  const fenced = anthropicComplete({ apiKey: 'k', fetchImpl: async () => ({ ok: true, json: async () => ({ content: [{ type: 'text', text: '```json\n{"a":1}\n```' }] }) }) });
  assert.equal(await fenced('x'), '{"a":1}');

  const prompts = [];
  const agent = oneShotProvider('trim', async prompt => { prompts.push(prompt); return 'y'.repeat(25_000); });
  for (let i = 0; i < 4; i++) {
    const { runId } = await agent.start({ input: `request ${i}`, idempotencyKey: `t${i}`, conversationKey: 'c' });
    for (let j = 0; j < 50 && (await agent.get(runId)).status === 'running'; j++) await new Promise(r => setTimeout(r, 1));
  }
  const last = prompts.at(-1);
  assert.ok(last.length < 70_000);
  assert.ok(!/^[^<]*<\/your_answer>/.test(last) && last.trimStart().startsWith('<turn '), 'the replay starts at a whole turn');
});

test('anthropicComplete rejects HTTP 200 refusals and max_tokens truncation explicitly', async () => {
  const respond = payload => anthropicComplete({
    apiKey: FAKE_KEY,
    fetchImpl: async () => ({ ok: true, json: async () => payload }),
  });

  await assert.rejects(
    respond({ stop_reason: 'refusal', content: [{ type: 'text', text: 'I cannot comply with that request.' }] })('x'),
    /refused/i,
  );
  await assert.rejects(
    respond({ stop_reason: 'refusal', content: [] })('x'),
    error => {
      assert.match(error.message, /refused/i);
      assert.doesNotMatch(error.message, /returned no text/i);
      return true;
    },
  );
  await assert.rejects(
    respond({ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"replacement":"partial' }] })('x'),
    /max_tokens|truncated/i,
  );
  assert.equal(
    await respond({ stop_reason: 'end_turn', content: [{ type: 'text', text: '{"ok":true}' }] })('x'),
    '{"ok":true}',
  );
});
