// 「尋ねる」 on the server: the four kinds of target, how an answer is read, the conversation, and the promise that a
// question never writes anything (no draft writer is handed in, and not one file is written while it runs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASK_TTL, MAX_ARTICLE, MAX_ASKS, articleWindow, askInstruction, askTargetStale, createAskStore, handleAskApi, parseAskAnswer, validAskRequest } from '../ask.mjs';
import { createEditorServer } from '../server.mjs';
import { reviewSections } from '../review.mjs';
import { fakeModel } from './fixtures/fake-model.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const editorDir = path.join(here, '..');
const fixture = path.join(here, 'fixtures/run');
const json = value => JSON.stringify(value);
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
const MD = '# 川沿い\n\n夕方、川沿いを歩きました。水面に空が残っていました。\n\n![図](images/a.png)\n\n## 橋の下\n\n風が冷たくなりました。\n';
const IMAGE = { src: 'images/a.png', alt: '図', title: null };

// ---- The request and the answer -----------------------------------------------------------------------------------

test('an ask names its target as one of four kinds, with nothing else in it', () => {
  const base = { target: 't', revision: 'r', question: 'これは伝わる？' };
  for (const scope of [{ kind: 'selection', spans: ['夕方、川沿いを歩きました。'] }, { kind: 'selection', spans: ['一段落め', '二段落め'] }, { kind: 'image', image: IMAGE, occurrence: 1 }, { kind: 'section', section_id: 's-0123456789abcdef' }, { kind: 'article' }]) {
    assert.equal(validAskRequest({ ...base, scope }), true, scope.kind);
  }
  assert.equal(validAskRequest({ ...base, scope: { kind: 'article' }, thread: 'a'.repeat(32) }), true, 'a follow-up names its thread');
  for (const [why, value] of [
    ['extra key', { ...base, scope: { kind: 'article' }, replacement: 'x' }],
    ['a draft to save', { ...base, scope: { kind: 'article' }, state: { markdown: '' } }],
    ['no question', { ...base, question: '  ', scope: { kind: 'article' } }],
    ['long question', { ...base, question: 'あ'.repeat(2001), scope: { kind: 'article' } }],
    ['unknown kind', { ...base, scope: { kind: 'web' } }],
    ['empty spans', { ...base, scope: { kind: 'selection', spans: [] } }],
    ['blank span', { ...base, scope: { kind: 'selection', spans: [' '] } }],
    ['too much text', { ...base, scope: { kind: 'selection', spans: Array(4).fill('あ'.repeat(3500)) } }],
    ['image without title', { ...base, scope: { kind: 'image', image: { src: 'a.png', alt: '' }, occurrence: 1 } }],
    ['image occurrence 0', { ...base, scope: { kind: 'image', image: IMAGE, occurrence: 0 } }],
    ['section id shape', { ...base, scope: { kind: 'section', section_id: '../x' } }],
    ['bad thread', { ...base, scope: { kind: 'article' }, thread: 'nope' }],
  ]) assert.equal(validAskRequest(value), false, why);
});

test('the answer is the JSON answer when there is one, otherwise the text as it came; only an empty answer fails', () => {
  assert.deepEqual(parseAskAnswer(json({ answer: '## 答え\n\n- 一つめ' })), { valid: true, answer: '## 答え\n\n- 一つめ' });
  assert.deepEqual(parseAskAnswer('```json\n{"answer":"囲まれた答え"}\n```'), { valid: true, answer: '囲まれた答え' });
  assert.deepEqual(parseAskAnswer('前置き {"answer":"本体"} 後書き'), { valid: true, answer: '本体' });
  assert.deepEqual(parseAskAnswer('ただの文章で答えました。\n\n- 箇条書きも'), { valid: true, answer: 'ただの文章で答えました。\n\n- 箇条書きも' }, 'prose is the answer, not a format error');
  assert.deepEqual(parseAskAnswer('コードの例: `{ a: 1 }` を見てください。'), { valid: true, answer: 'コードの例: `{ a: 1 }` を見てください。' });
  assert.deepEqual(parseAskAnswer(json({ findings: [] })), { valid: true, answer: json({ findings: [] }) }, 'another JSON shape is shown as text');
  for (const empty of ['', '   \n', json({ answer: '' }), json({ answer: '  ' }), '```\n\n```']) assert.deepEqual(parseAskAnswer(empty), { valid: false }, JSON.stringify(empty));
  assert.equal(parseAskAnswer(json({ answer: 'あ'.repeat(30_000) })).answer.length, 20_000);
});

test('the prompt answers without rewriting, puts the target before the article, and keeps a long article to a window around it', () => {
  const prompt = askInstruction({ question: '主張は伝わる？', scope: { kind: 'selection', spans: ['水面に空が残っていました。'] }, markdown: MD });
  assert.match(prompt, /^Answer the writer's question about their article/);
  assert.match(prompt, /Never rewrite the article/);
  assert.match(prompt, /「頼む」 \(Request\)/);
  assert.match(prompt, /quote short phrases/);
  assert.match(prompt, /cannot be verified/);
  assert.match(prompt, /Answer in the language of the question/);
  assert.match(prompt, /\{"answer":"your answer in Markdown"\}/);
  assert.ok(prompt.indexOf('<target>\n水面に空が残っていました。') < prompt.indexOf('<article>'), 'the target comes first');
  assert.ok(prompt.endsWith('Question: 主張は伝わる？'));
  const long = `${'前置き。'.repeat(15_000)}\n\nここが対象の文です。\n\n${'後書き。'.repeat(15_000)}`;
  const windowed = articleWindow(long, long.indexOf('ここが対象'));
  assert.ok(windowed.length <= MAX_ARTICLE + 80);
  assert.match(windowed, /ここが対象の文です/);
  assert.match(windowed, /^\[…the article starts earlier…\]/);
  assert.match(windowed, /\[…the article continues…\]$/);
  assert.match(askInstruction({ question: 'q', scope: { kind: 'selection', spans: ['ここが対象の文です。'] }, markdown: long }), /ここが対象の文です。\n\n後書き/);
  assert.equal(articleWindow(MD), MD, 'a short article goes in whole');
  const section = reviewSections(MD).find(item => item.heading === '## 橋の下');
  assert.match(askInstruction({ question: 'q', scope: { kind: 'section', section_id: section.section_id }, markdown: MD, section }), /the section "## 橋の下"\.\n<target>\n## 橋の下\n\n風が冷たくなりました。\n<\/target>/);
  assert.doesNotMatch(askInstruction({ question: 'q', scope: { kind: 'article' }, markdown: MD }), /<target>/);
  assert.match(askInstruction({ question: 'q', scope: { kind: 'image', image: IMAGE, occurrence: 1 }, markdown: MD, seen: true }), /Image file: images\/a\.png[\s\S]*The image itself is attached\./);
  assert.match(askInstruction({ question: 'q', scope: { kind: 'image', image: IMAGE, occurrence: 1 }, markdown: MD, seen: false }), /You cannot see the image/);
});

test('a target no longer in the saved draft is stale; formatting in the file does not count as a change', () => {
  const md = '夕方、**川沿い**を歩きました。[橋](https://example.com)の下。\n\n![図](images/a.png)\n';
  assert.equal(askTargetStale(md, { kind: 'selection', spans: ['夕方、川沿いを歩きました。'] }), false);
  assert.equal(askTargetStale(md, { kind: 'selection', spans: ['夕方、**川沿い**を歩きました。', '橋の下。'] }), false);
  assert.equal(askTargetStale(md, { kind: 'selection', spans: ['朝、川沿いを歩きました。'] }), true);
  assert.equal(askTargetStale(md, { kind: 'image', image: IMAGE, occurrence: 1 }), false);
  assert.equal(askTargetStale(md, { kind: 'image', image: IMAGE, occurrence: 2 }), true);
  assert.equal(askTargetStale(md, { kind: 'image', image: { ...IMAGE, alt: '別' }, occurrence: 1 }), true);
  assert.equal(askTargetStale(md, { kind: 'article' }), false);
});

// ---- The round trip -----------------------------------------------------------------------------------------------

const ENV_KEYS = ['BRAGI_AGENT', 'BRAGI_HERMES_API_URL', 'BRAGI_HERMES_API_KEY', 'BRAGI_CLAUDE_BIN', 'BRAGI_AGENT_MODEL', 'BRAGI_ANTHROPIC_API_KEY', 'BRAGI_ANTHROPIC_BASE_URL'];
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const readAll = async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); return Buffer.concat(chunks).toString(); };
const promptText = content => (typeof content === 'string' ? content : content.filter(part => part.type === 'text').map(part => part.text).join(''));

// A runs server whose next answer the test may set: text, `{ fail }` for a failed run, or nothing for the fake model.
async function fakeRunsServer(calls) {
  const runs = new Map();
  const control = { next: [] };
  const server = http.createServer(async (req, res) => {
    const text = await readAll(req);
    if (req.method === 'POST' && req.url === '/v1/runs') {
      const body = JSON.parse(text); calls.push({ text: body.input, images: [], session: req.headers['x-hermes-session-key'] });
      const runId = `run-${runs.size + 1}`; const override = control.next.shift();
      runs.set(runId, override === undefined ? { status: 'completed', output: fakeModel(body.input) } : typeof override === 'string' ? { status: 'completed', output: override } : { status: 'failed', error: override.fail });
      res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: runId, status: 'queued' })); return;
    }
    const match = req.url?.match(/^\/v1\/runs\/([\w-]+)$/);
    if (match && runs.has(match[1])) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(json({ run_id: match[1], ...runs.get(match[1]) })); return; }
    res.writeHead(404); res.end();
  });
  const port = await listen(server);
  return { control, env: { BRAGI_AGENT: 'hermes', BRAGI_HERMES_API_URL: `http://127.0.0.1:${port}`, BRAGI_HERMES_API_KEY: 'fake' }, close: () => new Promise(r => server.close(r)) };
}

async function fakeAnthropic(calls) {
  const server = http.createServer(async (req, res) => {
    const { messages } = JSON.parse(await readAll(req));
    const content = messages.at(-1).content;
    calls.push({ text: promptText(content), images: Array.isArray(content) ? content.filter(part => part.type === 'image') : [] });
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(json({ content: [{ type: 'text', text: fakeModel(promptText(content)) }] }));
  });
  const port = await listen(server);
  return { env: { BRAGI_AGENT: 'anthropic', BRAGI_ANTHROPIC_API_KEY: 'fake', BRAGI_ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, BRAGI_AGENT_MODEL: 'fake-model' }, close: () => new Promise(r => server.close(r)) };
}

// A stand-in for `claude -p` (plain JSON for text, stream-json when a picture rides along), as in inline-image.test.mjs.
async function fakeClaude(calls, tmp) {
  const log = path.join(tmp, 'claude.jsonl');
  const script = path.join(tmp, 'fake-claude.mjs');
  await writeFile(script, `import { appendFileSync } from 'node:fs';
import { fakeModel } from ${json(new URL('./fixtures/fake-model.mjs', import.meta.url).href)};
const args = process.argv.slice(2);
const stream = args[args.indexOf('--input-format') + 1] === 'stream-json';
let input = '';
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => {
  if (!stream) { appendFileSync(${json(log)}, JSON.stringify({ args, text: input, images: [] }) + '\\n'); process.stdout.write(JSON.stringify({ result: fakeModel(input) })); return; }
  const content = JSON.parse(input.trim()).message.content;
  const text = content.filter(part => part.type === 'text').map(part => part.text).join('');
  appendFileSync(${json(log)}, JSON.stringify({ args, text, images: content.filter(part => part.type === 'image') }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init' }) + '\\n' + JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: fakeModel(text) }) + '\\n');
});
`);
  const bin = path.join(tmp, process.platform === 'win32' ? 'fake-claude.cmd' : 'fake-claude');
  await writeFile(bin, process.platform === 'win32' ? `@"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  await chmod(bin, 0o755);
  return { env: { BRAGI_AGENT: 'claude', BRAGI_CLAUDE_BIN: bin }, async sync() { calls.splice(0, calls.length, ...(await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line))); }, close: async () => {} };
}

async function askServer(makeAgent, markdown = MD) {
  const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  const tmp = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), 'wle-ask-api-'));
  const calls = [];
  const agent = await makeAgent(calls, tmp);
  Object.assign(process.env, agent.env);
  const run = path.join(tmp, 'run'); await cp(fixture, run, { recursive: true });
  await mkdir(path.join(run, '05_final/images'), { recursive: true });
  await writeFile(path.join(run, '05_final/images/a.png'), PNG);
  await writeFile(path.join(run, '05_final/images/b.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  await writeFile(path.join(run, 'editor-targets.json'), json({ targets: [{ id: 'ask-sample', title: 'Ask sample', medium: 'Synthetic', version: 'test', source: '05_final/ask-sample.md' }] }));
  await writeFile(path.join(run, '05_final/ask-sample.md'), markdown);
  const server = await createEditorServer({ run, port: 0 });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  const draft = await (await api('/api/drafts/ask-sample')).json();
  const ask = (scope, fields = {}) => api('/api/asks', { method: 'POST', body: json({ target: 'ask-sample', revision: draft.revision, scope, question: 'この段落の主張は伝わる？', ...fields }) });
  const result = async (id, target = 'ask-sample') => {
    for (let i = 0; i < 200; i++) { const value = await (await api(`/api/asks/${id}?target=${target}`)).json(); if (!['queued', 'running'].includes(value.status)) return value; await new Promise(r => setTimeout(r, 20)); }
    assert.fail('timed out');
  };
  const roundTrip = async (scope, fields) => { const started = await ask(scope, fields); assert.equal(started.status, 202); const session = await started.json(); return { session, done: await result(session.id) }; };
  return { api, ask, result, roundTrip, draft, calls, agent, run, async close() {
    await new Promise(r => server.close(r)); await agent.close();
    for (const key of ENV_KEYS) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    await rm(tmp, { recursive: true, force: true });
  } };
}

test('without an agent the API says it is off and takes no question', async () => {
  const app = await askServer(async () => ({ env: {}, close: async () => {} }));
  try {
    assert.deepEqual(await (await app.api('/api/asks/enabled')).json(), { enabled: false, agent: null });
    assert.equal((await app.ask({ kind: 'article' })).status, 503);
  } finally { await app.close(); }
});

for (const [name, make, replays] of [['runs server', fakeRunsServer, false], ['anthropic', fakeAnthropic, true], ['claude', fakeClaude, true]]) {
  test(`ask round trip (${name}): a Markdown answer, then a follow-up in the same thread`, async () => {
    const app = await askServer(make);
    try {
      assert.equal((await (await app.api('/api/asks/enabled')).json()).enabled, true);
      const first = await app.roundTrip({ kind: 'selection', spans: ['水面に空が残っていました。'] });
      assert.match(first.session.id, /^[a-f0-9]{32}$/);
      assert.match(first.session.thread, /^[a-f0-9]{32}$/);
      assert.deepEqual(first.done, { status: 'completed', answer: '## 答え\n\n「この段落の主張は伝わる？」について、本文の「夕方」が手がかりです。\n\n- 確かめられること\n- 確かめられないこと', thread: first.session.thread, stale: false });
      const second = await app.roundTrip({ kind: 'selection', spans: ['水面に空が残っていました。'] }, { question: 'では結びは？', thread: first.session.thread });
      assert.equal(second.session.thread, first.session.thread, 'the follow-up stays in its thread');
      await app.agent.sync?.();
      assert.equal(app.calls.length, 2);
      assert.match(app.calls[0].text, /^Answer the writer's question about their article/);
      if (replays) {
        assert.match(second.done.answer, /前の答えに続けて: 「では結びは？」/, 'the earlier turn was replayed into the prompt');
        assert.match(app.calls[1].text, /<turn 1>[\s\S]*Question: この段落の主張は伝わる？[\s\S]*<\/turn 1>[\s\S]*Question: では結びは？$/);
      } else assert.equal(app.calls[1].session, app.calls[0].session, 'the runs server continues by its session key');
      if (name === 'claude') assert.ok(app.calls[0].args.includes('--tools') && app.calls[0].args[app.calls[0].args.indexOf('--tools') + 1] === '', 'no tools: no web search');
      const third = await app.roundTrip({ kind: 'article' });
      assert.notEqual(third.session.thread, first.session.thread, 'a new card is a new thread');
    } finally { await app.close(); }
  });
}

test('each kind of target reaches the prompt: selection, section, article and image (attached when the agent can see)', async () => {
  const app = await askServer(fakeAnthropic);
  try {
    const multi = await app.roundTrip({ kind: 'selection', spans: ['夕方、川沿いを歩きました。', '風が冷たくなりました。'] });
    assert.equal(multi.done.status, 'completed');
    assert.match(app.calls.at(-1).text, /The question is about 2 selected passages\.\n<target>\nPassage 1: 夕方、川沿いを歩きました。\nPassage 2: 風が冷たくなりました。\n<\/target>/);
    const { sections } = await (await app.api('/api/reviews/sections?target=ask-sample')).json();
    const bridge = sections.find(item => item.heading === '## 橋の下');
    const section = await app.roundTrip({ kind: 'section', section_id: bridge.section_id });
    assert.equal(section.done.status, 'completed');
    assert.match(app.calls.at(-1).text, /The question is about the section "## 橋の下"\.\n<target>\n## 橋の下\n\n風が冷たくなりました。\n<\/target>/);
    const article = await app.roundTrip({ kind: 'article' });
    assert.equal(article.done.status, 'completed');
    assert.match(app.calls.at(-1).text, /The question is about the whole article\.\n\n<article>\n# 川沿い/);
    const image = await app.roundTrip({ kind: 'image', image: IMAGE, occurrence: 1 });
    assert.equal(image.session.imageAttached, true);
    assert.equal(image.done.imageAttached, true);
    assert.deepEqual(app.calls.at(-1).images.map(part => part.source), [{ type: 'base64', media_type: 'image/png', data: PNG.toString('base64') }]);
    assert.match(app.calls.at(-1).text, /The image itself is attached\./);
    assert.equal((await app.ask({ kind: 'section', section_id: 's-0000000000000000' })).status, 409, 'a section that is gone');
    assert.equal((await app.ask({ kind: 'article' }, { target: 'nope' })).status, 404);
    assert.equal((await app.api(`/api/asks/${article.session.id}?target=other`)).status, 404, 'an answer is read only by its own draft');
  } finally { await app.close(); }
});

test('an image is only attached from the article folder and never fetched: a URL, an SVG or a path outside are described instead', async () => {
  const remoteHits = [];
  const remote = http.createServer((req, res) => { remoteHits.push(req.url); res.writeHead(200, { 'content-type': 'image/png' }); res.end(PNG); });
  const port = await listen(remote);
  const url = `http://127.0.0.1:${port}/remote.png`;
  const app = await askServer(fakeAnthropic, `${MD}\n![遠く](${url})\n\n![絵](images/b.svg)\n\n![外](../../outside.png)\n`);
  try {
    for (const image of [{ src: url, alt: '遠く', title: null }, { src: 'images/b.svg', alt: '絵', title: null }, { src: '../../outside.png', alt: '外', title: null }, { src: 'images/missing.png', alt: 'ない', title: null }]) {
      const { session, done } = await app.roundTrip({ kind: 'image', image, occurrence: 1 });
      assert.equal(session.imageAttached, false, image.src);
      assert.equal(done.imageAttached, false, image.src);
      assert.deepEqual(app.calls.at(-1).images, []);
      assert.match(app.calls.at(-1).text, /You cannot see the image/);
    }
    assert.deepEqual(remoteHits, [], 'the server never fetched the URL');
  } finally { await app.close(); await new Promise(r => remote.close(r)); }
});

test('the runs server never sees the picture (it takes text only)', async () => {
  const app = await askServer(fakeRunsServer);
  try {
    const { session, done } = await app.roundTrip({ kind: 'image', image: IMAGE, occurrence: 1 });
    assert.equal(session.imageAttached, false);
    assert.equal(done.imageAttached, false);
  } finally { await app.close(); }
});

test('a target that is no longer in the draft is still answered, marked stale', async () => {
  const app = await askServer(fakeAnthropic);
  try {
    assert.equal((await app.roundTrip({ kind: 'selection', spans: ['もう消えた文です。'] })).done.stale, true);
    assert.equal((await app.roundTrip({ kind: 'image', image: IMAGE, occurrence: 2 })).done.stale, true);
    assert.equal((await app.roundTrip({ kind: 'selection', spans: ['夕方、川沿いを歩きました。'] })).done.stale, false);
    assert.equal((await app.roundTrip({ kind: 'article' }, { revision: 'old-revision' })).done.status, 'completed', 'an old revision does not block a question');
  } finally { await app.close(); }
});

test('prose is an answer, an empty reply fails, and a failure says only its kind', async () => {
  const app = await askServer(fakeRunsServer);
  try {
    app.agent.control.next.push('ただの文章です。');
    const prose = await app.roundTrip({ kind: 'article' });
    assert.deepEqual(prose.done, { status: 'completed', answer: 'ただの文章です。', thread: prose.session.thread, stale: false });
    app.agent.control.next.push('   ');
    assert.deepEqual((await app.roundTrip({ kind: 'article' })).done, { status: 'failed', error: '回答が空でした', code: 'empty' });
    app.agent.control.next.push({ fail: 'fetch failed: connect ECONNREFUSED 127.0.0.1:1' });
    assert.deepEqual((await app.roundTrip({ kind: 'article' })).done, { status: 'failed', error: '回答を受け取れませんでした', errorCode: 'network', provider: 'hermes-runs' });
    app.agent.control.next.push({ fail: 'model overloaded' });
    assert.deepEqual((await app.roundTrip({ kind: 'article' })).done, { status: 'failed', error: '回答を受け取れませんでした', errorCode: 'rate_limit', provider: 'hermes-runs' });
    app.agent.control.next.push({ fail: 'something odd happened' });
    assert.deepEqual((await app.roundTrip({ kind: 'article' })).done, { status: 'failed', error: '回答を受け取れませんでした', errorCode: 'unknown', provider: 'hermes-runs' });
  } finally { await app.close(); }
});

// ---- Limits -------------------------------------------------------------------------------------------------------

function directCall(store, body, { method = 'POST', apiPath = '/api/asks', url = apiPath } = {}) {
  const sent = [];
  const target = { id: 'd', title: 'D', source: 'd.md' };
  return handleAskApi({
    req: { method, url, headers: {} }, res: {}, apiPath, runDir: '/run', targets: new Map([['d', target]]),
    currentDraft: async () => ({ state: { markdown: MD, notes: [] }, revision: 'r1' }), readBody: async () => body,
    send: (res, status, value) => { sent.push({ status, value }); return true; }, store,
  }).then(() => sent[0]);
}

test(`at most ${MAX_ASKS} questions are held, and each is dropped 30 minutes after it started`, async () => {
  assert.equal(MAX_ASKS, 500);
  assert.equal(ASK_TTL, 30 * 60 * 1000);
  const calls = [];
  const agent = await fakeRunsServer(calls);
  const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, agent.env);
  let clock = 1_000_000;
  const store = createAskStore({ now: () => clock });
  try {
    const body = { target: 'd', revision: 'r1', scope: { kind: 'article' }, question: 'q' };
    let first;
    for (let i = 0; i < MAX_ASKS; i++) {
      const sent = await directCall(store, body);
      assert.equal(sent.status, 202, `ask ${i + 1}`);
      first ??= sent.value.id;
    }
    assert.equal(store.size, MAX_ASKS);
    const full = await directCall(store, body);
    assert.equal(full.status, 503, 'the 501st waits');
    assert.equal(calls.length, MAX_ASKS, 'and never reached the agent');
    clock += ASK_TTL - 1;
    assert.equal((await directCall(store, null, { method: 'GET', apiPath: `/api/asks/${first}`, url: `/api/asks/${first}?target=d` })).status, 200, 'still there just before 30 minutes');
    assert.equal((await directCall(store, body)).status, 503);
    clock += 2;
    assert.equal((await directCall(store, null, { method: 'GET', apiPath: `/api/asks/${first}`, url: `/api/asks/${first}?target=d` })).status, 404, 'gone after 30 minutes');
    assert.equal((await directCall(store, body)).status, 202, 'room again');
    assert.equal(store.size, 1);
  } finally {
    await agent.close();
    for (const key of ENV_KEYS) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
});

test('questions arriving together cannot pass the cap, and a question the agent never took leaves no thread behind', async () => {
  const calls = [];
  const agent = await fakeRunsServer(calls);
  const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, agent.env);
  try {
    const body = { target: 'd', revision: 'r1', scope: { kind: 'article' }, question: 'q' };
    const store = createAskStore({ max: 2 });
    assert.equal((await directCall(store, body)).status, 202);
    // Three at once while one place is left: each passes the first check before any is stored.
    const together = await Promise.all([directCall(store, body), directCall(store, body), directCall(store, body)]);
    assert.deepEqual(together.map(sent => sent.status).sort(), [202, 503, 503]);
    assert.equal(store.size, 2, 'never more than the cap');
    // The agent cannot be reached: the question fails, and no thread is kept for it.
    const lonely = createAskStore();
    process.env.BRAGI_HERMES_API_URL = 'http://127.0.0.1:9';
    await assert.rejects(directCall(lonely, body));
    assert.equal(lonely.size, 0);
    assert.equal(lonely.threadCount, 0, 'no thread is left for a question that never started');
  } finally {
    await agent.close();
    for (const key of ENV_KEYS) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
});

// ---- Nothing is written ---------------------------------------------------------------------------------------------

test('handleAskApi refuses a draft writer, and the server hands it only readers', async () => {
  const store = createAskStore();
  for (const writer of ['saveDraft', 'writeState', 'activity']) {
    await assert.rejects(handleAskApi({ req: { method: 'GET' }, res: {}, apiPath: '/api/asks/enabled', send: () => true, store, [writer]: async () => {} }), /read-only dependencies only/, writer);
  }
  const source = await readFile(path.join(editorDir, 'server.mjs'), 'utf8');
  const calls = source.match(/handleAskApi\(\{[^}]*\}\)/g);
  assert.equal(calls?.length, 1);
  assert.doesNotMatch(calls[0], /saveDraft|\.\.\.|activity|reviewOptions\)/, calls[0]);
  const askSource = await readFile(path.join(editorDir, 'ask.mjs'), 'utf8');
  assert.doesNotMatch(askSource, /from 'node:fs|atomic\.mjs|activity\.mjs|writeFile|saveDraftIfCurrent/);
});

const WRITERS = ['writeFile', 'appendFile', 'rename', 'unlink', 'rm', 'rmdir', 'mkdir', 'copyFile', 'cp', 'link', 'symlink', 'truncate', 'chmod', 'utimes'];
function spyOnWrites() {
  const writes = [], restore = [];
  const wrap = (owner, name, label) => {
    const original = owner[name];
    if (typeof original !== 'function') return;
    owner[name] = function (...args) { writes.push(`${label}(${String(args[0])})`); return original.apply(this, args); };
    restore.push(() => { owner[name] = original; });
  };
  for (const name of WRITERS) { wrap(fs.promises, name, `promises.${name}`); wrap(fs, `${name}Sync`, `${name}Sync`); wrap(fs, name, name); }
  wrap(fs, 'createWriteStream', 'createWriteStream');
  for (const [owner, label] of [[fs.promises, 'promises.open'], [fs, 'openSync'], [fs, 'open']]) {
    const name = label.split('.').at(-1), original = owner[name];
    owner[name] = function (file, flags, ...rest) { if (flags !== undefined && flags !== 'r' && typeof flags !== 'function') writes.push(`${label}(${String(file)}, ${flags})`); return original.call(this, file, flags, ...rest); };
    restore.push(() => { owner[name] = original; });
  }
  syncBuiltinESMExports();
  return { writes, restore() { for (const undo of restore.reverse()) undo(); syncBuiltinESMExports(); } };
}

test('a whole conversation, every kind of target, writes not one file; a save in the same window does (the spy works)', async () => {
  const app = await askServer(fakeAnthropic);
  const draftDir = path.join(app.run, '05_final/editor/ask-sample');
  const spy = spyOnWrites();
  try {
    const first = await app.roundTrip({ kind: 'selection', spans: ['水面に空が残っていました。'] });
    await app.roundTrip({ kind: 'selection', spans: ['水面に空が残っていました。'] }, { question: '続けて', thread: first.session.thread });
    const { sections } = await (await app.api('/api/reviews/sections?target=ask-sample')).json();
    await app.roundTrip({ kind: 'section', section_id: sections[0].section_id });
    await app.roundTrip({ kind: 'image', image: IMAGE, occurrence: 1 });
    await app.roundTrip({ kind: 'article' });
    assert.equal((await app.ask({ kind: 'article' }, { thread: 'f'.repeat(32) })).status, 202, 'an unknown thread starts a new one');
    assert.deepEqual(spy.writes, [], 'the ask path wrote files');
    assert.equal(fs.existsSync(draftDir), false, 'no draft folder appeared');
    const saved = await app.api('/api/drafts/ask-sample', { method: 'PUT', body: json({ state: { markdown: '変えた。\n', notes: [] }, baseRevision: app.draft.revision }) });
    assert.equal(saved.status, 200);
    assert.ok(spy.writes.length > 0, 'the spy sees an ordinary save');
  } finally { spy.restore(); await app.close(); }
});

// ---- Bundle purity ------------------------------------------------------------------------------------------------

test('the server graph behind ask.mjs and server.mjs never imports TipTap', async () => {
  const seen = new Set(), offenders = [];
  const visit = async file => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = await readFile(file, 'utf8');
    for (const [, spec] of text.matchAll(/(?:^|\n)\s*(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (!spec) continue;
      if (spec.startsWith('@tiptap')) offenders.push(`${path.relative(editorDir, file)} → ${spec}`);
      if (spec.startsWith('.')) await visit(path.resolve(path.dirname(file), spec));
    }
  };
  await visit(path.join(editorDir, 'ask.mjs'));
  assert.ok(seen.has(path.join(editorDir, 'src/image-markdown.mjs')), 'the walk reached ask.mjs imports');
  await visit(path.join(editorDir, 'server.mjs'));
  assert.deepEqual(offenders, []);
});
