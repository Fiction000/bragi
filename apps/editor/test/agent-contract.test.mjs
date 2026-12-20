// The contract matrix: every feature against every adapter. ⌘K (one paragraph, several, an image), 尋ねる, the section
// review and the finish-time distillation, each through the real server and the registry's one factory.
// Each fake stands in for the real service at its own boundary (HTTP for the runs server and the Anthropic API, a CLI
// process for Claude Code) and answers from the same fake model, so a difference in behaviour is a difference in the adapter.
// After every feature has run, the ledger is byte for byte what it was (I1): an agent only ever proposes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDecision } from '@wle/core';
import { createEditorServer } from '../server.mjs';
import { reviewSections } from '../review.mjs';
import { registry, resolveAgent } from '../providers/registry.mjs';
import { oneShotProvider } from '../providers/runs.mjs';
import { anthropicComplete } from '../providers/adapters/anthropic-messages.mjs';
import { fakeModel } from './fixtures/fake-model.mjs';
import { createSecretStore, useSecrets } from '../secrets.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, 'fixtures/run');
const json = value => JSON.stringify(value);
const FAKE_KEY = 'test-only-fake-key';
const QUOTE = '夕方、買い物の帰りに川沿いの道へ回りました。';
const IMAGE = { src: 'images/a.png', alt: '図', title: null };
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
const ENV_KEYS = ['BRAGI_CODEX_BIN', 'CODEX_HOME', 'BRAGI_AGENT', 'BRAGI_HERMES_API_URL', 'BRAGI_HERMES_API_KEY', 'BRAGI_CLAUDE_BIN', 'BRAGI_AGENT_MODEL', 'BRAGI_ANTHROPIC_API_KEY', 'BRAGI_ANTHROPIC_BASE_URL', 'BRAGI_DISTILL', 'BRAGI_DISTILL_MODEL'];
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const body = async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); return Buffer.concat(chunks).toString(); };
const textOf = content => (typeof content === 'string' ? content : content.filter(part => part.type === 'text').map(part => part.text).join(''));

async function fakeRunsServer(calls) {
  const runs = new Map();
  const server = http.createServer(async (req, res) => {
    const text = await body(req);
    if (req.headers.authorization !== `Bearer ${FAKE_KEY}`) { res.writeHead(401); res.end(); return; }
    if (req.method === 'POST' && req.url === '/v1/runs') {
      const { input } = JSON.parse(text);
      calls.push({ text: input, images: [] });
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
  return { env: { BRAGI_AGENT: 'hermes', BRAGI_HERMES_API_URL: `http://127.0.0.1:${port}`, BRAGI_HERMES_API_KEY: FAKE_KEY }, close: () => new Promise(r => server.close(r)) };
}

async function fakeAnthropic(calls) {
  const server = http.createServer(async (req, res) => {
    const text = await body(req);
    if (req.method !== 'POST' || req.url !== '/v1/messages' || req.headers['x-api-key'] !== FAKE_KEY || !req.headers['anthropic-version']) { res.writeHead(401); res.end(); return; }
    const request = JSON.parse(text);
    assert.equal(request.model, 'fake-model');
    const content = request.messages.at(-1).content;
    calls.push({ text: textOf(content), images: Array.isArray(content) ? content.filter(part => part.type === 'image') : [] });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(json({ content: [{ type: 'text', text: fakeModel(textOf(content)) }] }));
  });
  const port = await listen(server);
  return { env: { BRAGI_AGENT: 'anthropic', BRAGI_ANTHROPIC_API_KEY: FAKE_KEY, BRAGI_ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, BRAGI_AGENT_MODEL: 'fake-model' }, close: () => new Promise(r => server.close(r)) };
}

// Both CLIs receive prompts on stdin. Codex emits JSONL events and Claude also accepts images.
async function fakeCli(calls, tmp, codex = false) {
  const log = path.join(tmp, 'claude-calls.jsonl');
  const script = path.join(tmp, 'fake-claude.mjs');
  await writeFile(script, `import { appendFileSync } from 'node:fs';
import { fakeModel } from ${json(new URL('./fixtures/fake-model.mjs', import.meta.url).href)};
const args = process.argv.slice(2);
const stream = args[args.indexOf('--input-format') + 1] === 'stream-json';
let input = '';
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => {
  if (!stream) { appendFileSync(${json(log)}, JSON.stringify({ text: input, images: [] }) + '\\n'); process.stdout.write(JSON.stringify(${codex} ? { type: 'item.completed', item: { type: 'agent_message', text: fakeModel(input) } } : { result: fakeModel(input) })); return; }
  const content = JSON.parse(input.trim()).message.content;
  const text = content.filter(part => part.type === 'text').map(part => part.text).join('');
  appendFileSync(${json(log)}, JSON.stringify({ text, images: content.filter(part => part.type === 'image') }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init' }) + '\\n' + JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: fakeModel(text) }) + '\\n');
});
`);
  if (codex && process.platform === 'win32') {
    const dir = path.join(tmp, 'global/5/node_modules/@openai/codex/bin');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'codex.js'), 'import(' + json(pathToFileURL(script).href) + ')');
  }
  const bin = path.join(tmp, process.platform === 'win32' ? 'fake-claude.cmd' : 'fake-claude');
  const shim = codex ? '@node "%~dp0\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n' : `@"${process.execPath}" "${script}" %*\r\n`;
  await writeFile(bin, process.platform === 'win32' ? shim : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  await chmod(bin, 0o755);
  return {
    env: codex ? { BRAGI_AGENT: 'codex', BRAGI_CODEX_BIN: bin, CODEX_HOME: tmp } : { BRAGI_AGENT: 'claude', BRAGI_CLAUDE_BIN: bin },
    async sync() { calls.splice(0, calls.length, ...(await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line))); },
    close: async () => {},
  };
}

const ADAPTERS = [
  { adapter: 'codex-cli', name: 'codex', make: (calls, tmp) => fakeCli(calls, tmp, true), stream: false, replaysConversation: true, vision: false },
  { adapter: 'hermes-runs', name: 'hermes', make: fakeRunsServer, stream: true, replaysConversation: false, vision: false },
  { adapter: 'claude-cli', name: 'claude', make: fakeCli, stream: false, replaysConversation: true, vision: true },
  { adapter: 'anthropic-messages', name: 'anthropic', make: fakeAnthropic, stream: false, replaysConversation: true, vision: true },
];

/** Every file under `dir` with the hash of its bytes. */
async function snapshot(dir, base = dir) {
  const out = {};
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(out, await snapshot(full, base));
    else out[path.relative(base, full)] = createHash('sha256').update(await readFile(full)).digest('hex');
  }
  return out;
}

for (const provider of ADAPTERS) {
  test(`contract (${provider.adapter}): ⌘K one/several/image, ask, section review and distillation; the ledger is untouched`, { timeout: 60_000 }, async () => {
    const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
    for (const key of ENV_KEYS) delete process.env[key];
    const tmp = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), `wle-contract-${provider.name}-`));
    const calls = [];
    const fake = await provider.make(calls, tmp);
    Object.assign(process.env, fake.env);
    const drafts = path.join(tmp, 'drafts'), ledger = path.join(tmp, 'ledger'), runDir = path.join(drafts, 'contract-sample', 'editor-run');
    await cp(fixture, runDir, { recursive: true });
    await mkdir(path.join(runDir, '05_final/images'), { recursive: true });
    await writeFile(path.join(runDir, '05_final/images/a.png'), PNG);
    const source = path.join(runDir, '05_final/川沿いの帰り道 レビュー反映稿.md');
    await writeFile(source, `${(await readFile(source, 'utf8')).trimEnd()}\n\n![図](images/a.png)\n`);
    await createDecision(ledger, { id: 'D-2026-12-01-contract-q01', scope: 'global', kind: 'phrasing', status: 'active', decided_by: '著者', decided_at: '2026-12-01', source: 'synthetic', body: '数字は半角で書く。' });
    const ledgerBefore = await snapshot(ledger);
    // No distiller handed in: the server takes the chosen agent, as the desktop app does.
    const server = await createEditorServer({ draftsRoot: drafts, ledgerDir: ledger, port: 0, github: null, taskNotesDir: null });
    const origin = `http://127.0.0.1:${server.address().port}`;
    let key;
    const api = (url, init = {}) => fetch(`${origin}${key ? `/r/${key}` : ''}${url}`, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
    const post = (url, value) => api(url, { method: 'POST', body: json(value) });
    const until = async (read, done, what) => {
      for (let i = 0; i < 400; i++) { const value = await read(); if (done(value)) return value; await new Promise(r => setTimeout(r, 25)); }
      assert.fail(`${provider.adapter}: timed out waiting for ${what}`);
    };
    const settled = value => !['queued', 'running', 'starting'].includes(value.status);
    try {
      key = (await (await api('/api/dashboard')).json()).drafts.find(d => d.slug === 'contract-sample').editorRuns[0].key;
      const targetId = 'kawazoi';
      for (const feature of ['edits', 'asks']) assert.deepEqual(await (await api(`/api/${feature}/enabled`)).json(), { enabled: true, agent: provider.name });
      assert.deepEqual(await (await api(`/api/reviews/enabled?target=${targetId}`)).json(), { enabled: true, agent: provider.name });
      let draft = await (await api(`/api/drafts/${targetId}`)).json();
      assert.ok(draft.state.markdown.includes(QUOTE), 'the fixture holds the quoted sentence');

      // ⌘K, one paragraph.
      const single = await (await post('/api/edits', { target: targetId, revision: draft.revision, quote: QUOTE, occurrence: 1, context_before: '', context_after: '', request: '短くして' })).json();
      const edit = await until(async () => (await api(`/api/edits/${single.id}?target=${targetId}`)).json(), settled, 'the edit');
      assert.deepEqual({ status: edit.status, quote: edit.quote, replacement: edit.replacement }, { status: 'completed', quote: QUOTE, replacement: '夕方、川沿いを歩きました。' });

      // ⌘K, several paragraphs.
      const paragraphs = draft.state.markdown.split(/\n{2,}/);
      const at = paragraphs.findIndex(p => p.includes(QUOTE));
      const spans = [paragraphs[at], paragraphs[at + 1]];
      const multi = await (await post('/api/edits', { target: targetId, revision: draft.revision, spans, request: '短くして' })).json();
      const multiResult = await until(async () => (await api(`/api/edits/${multi.id}?target=${targetId}`)).json(), settled, 'the multi edit');
      assert.equal(multiResult.status, 'completed', json(multiResult));
      assert.deepEqual(multiResult.spans, [{ quote: spans[0], replacement: '夕方、川沿いを歩きました。' }, { quote: spans[1], replacement: spans[1] }]);

      // ⌘K on an image: the picture reaches the model only where the provider can see.
      const image = await (await post('/api/edits', { target: targetId, revision: draft.revision, image: IMAGE, occurrence: 1, context_before: '', context_after: '', request: '説明を直して' })).json();
      assert.equal(image.imageAttached, provider.vision);
      const imageResult = await until(async () => (await api(`/api/edits/${image.id}?target=${targetId}`)).json(), settled, 'the image edit');
      assert.deepEqual({ status: imageResult.status, action: imageResult.action, alt: imageResult.alt, imageAttached: imageResult.imageAttached }, { status: 'completed', action: 'update', alt: '夕方の川沿いの道', imageAttached: provider.vision });

      // 尋ねる.
      const ask = await (await post('/api/asks', { target: targetId, revision: draft.revision, scope: { kind: 'article' }, question: 'いつの話？' })).json();
      const answered = await until(async () => (await api(`/api/asks/${ask.id}?target=${targetId}`)).json(), settled, 'the answer');
      assert.equal(answered.status, 'completed', json(answered));
      assert.match(answered.answer, /「いつの話？」について、本文の「夕方」が手がかりです。/);

      // Section review: start, read a valid result, apply the finding, then talk.
      const section = reviewSections(draft.state.markdown).find(item => item.content.includes(QUOTE));
      const start = await post(`/api/reviews/start?target=${targetId}`, { sectionId: section.section_id, baseRevision: draft.revision });
      assert.equal(start.status, 202);
      const session = await start.json();
      const reviewed = await until(async () => (await api(`/api/reviews/${session.id}?target=${targetId}`)).json(), value => value.result, 'the review');
      assert.equal(reviewed.result.state, 'valid', json(reviewed.result));
      assert.equal(reviewed.result.findings[0].anchor.quote, QUOTE);
      const events = await api(`/api/reviews/${session.id}/events?target=${targetId}`);
      assert.equal(events.status, provider.stream ? 200 : 204);
      await events.arrayBuffer();
      const applied = await post(`/api/reviews/${session.id}/apply?target=${targetId}`, { findingId: 'f1' });
      assert.equal(applied.status, 200);
      assert.ok((await applied.json()).markdown.includes('夕方、買い物の帰りに川沿いを歩きました。'));
      const talk = await post(`/api/reviews/${session.id}/talk?target=${targetId}`, { message: 'なぜ？' });
      assert.equal(talk.status, 202);
      const talked = await until(async () => (await api(`/api/reviews/${session.id}?target=${targetId}`)).json(), value => value.result, 'the talk answer');
      assert.equal(talked.result.state, 'valid', json(talked.result));

      // Distillation: finishing the edited draft proposes a judgment through the same agent (the runs server included).
      draft = await (await api(`/api/drafts/${targetId}`)).json();
      assert.equal((await post(`/api/drafts/${targetId}/finish`, { baseRevision: draft.revision })).status, 200);
      const judgments = await until(async () => (await api(`/api/drafts/${targetId}/judgments`)).json(), value => value.status !== 'working', 'the judgments');
      assert.equal(judgments.status, 'done', json(judgments));
      assert.equal(judgments.candidates.length, 1);
      assert.deepEqual({ rule: judgments.candidates[0].rule, status: judgments.candidates[0].status }, { rule: '寄り道の説明は一文で済ませる。', status: 'pending' });

      // What each adapter sent: the judgments in force with every request, pictures only to those that can see them,
      // the earlier turn replayed only to agents without their own memory.
      await fake.sync?.();
      assert.equal(calls.length, 7, 'one agent call per ⌘K (3), ask, review, talk and distillation');
      assert.equal(calls.filter(call => call.images.length).length, provider.vision ? 1 : 0);
      assert.ok(calls.slice(0, 5).every(call => call.text.includes('数字は半角で書く。')), 'the ledger\'s judgment reaches each request');
      const talkCall = calls.find(call => call.text.includes('User: なぜ？'));
      assert.equal(talkCall.text.includes('<turn 1>'), provider.replaysConversation);
      assert.ok(calls.at(-1).text.startsWith('あなたは書き手の編集エージェントです'));

      assert.deepEqual(await snapshot(ledger), ledgerBefore, 'no feature wrote to the ledger');
    } finally {
      await new Promise(resolve => server.close(resolve));
      await fake.close();
      for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      await rm(tmp, { recursive: true, force: true });
    }
  });
}

test('the registry: the runs server stays the default when its URL and key are set; a bad choice is refused', () => {
  assert.equal(resolveAgent({}), null);
  assert.equal(resolveAgent({ BRAGI_HERMES_API_URL: 'http://127.0.0.1:8642', BRAGI_HERMES_API_KEY: FAKE_KEY }).name, 'hermes');
  assert.equal(resolveAgent({ BRAGI_AGENT: 'claude' }).name, 'claude');
  assert.throws(() => resolveAgent({ BRAGI_AGENT: 'hermes' }), { status: 503 });
  assert.throws(() => resolveAgent({ BRAGI_AGENT: 'anthropic' }, { keychain: () => null }), { status: 503 });
  assert.equal(resolveAgent({ BRAGI_AGENT: 'anthropic' }, { keychain: () => 'from-keychain' }).name, 'anthropic');
  assert.throws(() => resolveAgent({ BRAGI_AGENT: 'gpt' }), { status: 503 });
  // The same configuration keeps the same runs: a poll after a start must reach the run it started.
  assert.equal(resolveAgent({ BRAGI_AGENT: 'claude' }), resolveAgent({ BRAGI_AGENT: 'claude' }));
  // Every provider is data: its adapter is known, and each one the registry lists can be resolved.
  assert.deepEqual(registry.list().map(d => [d.id, d.adapter, d.name]), [['claude-cli', 'claude-cli', 'claude'], ['codex-cli', 'codex-cli', 'codex'], ['anthropic', 'anthropic-messages', 'anthropic'], ['hermes-runs', 'hermes-runs', 'hermes']]);
  assert.equal(registry.resolve({ agent: 'claude' }, {}).provider, 'claude-cli', 'a settings file chooses as the environment does');
  assert.equal(registry.resolve({ provider: { id: 'agy-cli' } }, {}), null, 'a file\'s choice this version cannot run counts as none');
});

test('one-shot runs: idempotent start, failure and restart are reported, old runs are pruned', async () => {
  let clock = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const prompts = [];
  const agent = oneShotProvider('test', async prompt => { prompts.push(prompt); if (prompt === 'boom') throw new Error('agent said no'); await gate; return `answer to ${prompt}`; }, { now: () => clock });
  const first = await agent.start({ input: 'a', idempotencyKey: 'k1', conversationKey: 'c1' });
  assert.deepEqual(await agent.start({ input: 'a', idempotencyKey: 'k1', conversationKey: 'c1' }), { runId: first.runId, status: 'running' });
  assert.equal((await agent.get(first.runId)).status, 'running');
  release(); await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(await agent.get(first.runId), { run_id: first.runId, status: 'completed', output: 'answer to a' });
  const failed = await agent.start({ input: 'boom', idempotencyKey: 'k2', conversationKey: 'c2' });
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(await agent.get(failed.runId), { run_id: failed.runId, status: 'failed', error: 'unknown', errorCode: 'unknown' }, 'what the agent said is not kept');
  assert.equal((await agent.get('unknown-run')).status, 'interrupted');
  clock = 31 * 60 * 1000;
  await agent.start({ input: 'later', idempotencyKey: 'k3', conversationKey: 'c3' });
  assert.equal((await agent.get(first.runId)).status, 'interrupted');
  assert.equal(prompts.filter(prompt => prompt === 'a').length, 1);
});

test('follow-ups: Keychain read once, fenced JSON unwrapped, history trimmed by whole turns', async () => {
  let reads = 0;
  // The Keychain as the store sees it: the store keeps what it has read, so the registry may ask it on every call.
  useSecrets(createSecretStore({ backend: { canPersist: async () => true, get: async () => null, set: async () => {}, remove: async () => {}, peek: () => { reads++; return 'kc-key'; } } }));
  try {
    const a = resolveAgent({ BRAGI_AGENT: 'anthropic', BRAGI_ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' });
    const b = resolveAgent({ BRAGI_AGENT: 'anthropic', BRAGI_ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' });
    assert.equal(a, b);
    assert.equal(reads, 1, 'the Keychain is not read on every poll');
  } finally { useSecrets(null); }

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
  const respond = payload => anthropicComplete({ apiKey: FAKE_KEY, fetchImpl: async () => ({ ok: true, json: async () => payload }) });
  await assert.rejects(respond({ stop_reason: 'refusal', content: [{ type: 'text', text: 'I cannot comply with that request.' }] })('x'), /refused/i);
  await assert.rejects(respond({ stop_reason: 'refusal', content: [] })('x'), error => {
    assert.match(error.message, /refused/i);
    assert.doesNotMatch(error.message, /returned no text/i);
    return true;
  });
  await assert.rejects(respond({ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"replacement":"partial' }] })('x'), /max_tokens|truncated/i);
  assert.equal(await respond({ stop_reason: 'end_turn', content: [{ type: 'text', text: '{"ok":true}' }] })('x'), '{"ok":true}');
});
