// The activation path through the real server, started the way the desktop app starts it (--desktop, BRAGI_CONFIG).
// The agent is the Anthropic provider pointed at a local stand-in, so this runs on all three systems.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const entry = path.resolve(import.meta.dirname, '../server.mjs');
const RULE = 'ZZRULE 機能の説明はボタン名から書きはじめる。';

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));

async function fakeAnthropic() {
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const prompt = JSON.parse(raw).messages[0].content;
    const pair = prompt.match(/\[(E\d+)\]/);
    let result;
    if (prompt.includes('Return only JSON with exactly these keys')) result = { quote: JSON.parse(prompt.match(/"quote":("(?:[^"\\]|\\.)*")/)[1]), replacement: 'ZZREPLACEMENT', rationale: 'ZZREASON' };
    else if (pair) result = { candidates: [{ scope: 'global', kind: 'phrasing', rule: RULE, why: 'ZZWHY', evidence: [pair[1]] }, { scope: 'global', kind: 'structure', rule: 'ZZOTHER 段落を短くする。', why: 'ZZWHY2', evidence: [pair[1]] }], recurrence: [] };
    else {
      const sectionId = prompt.match(/section_id=(s-[a-f0-9]+)/)[1], sectionSha = prompt.match(/section_sha=([a-f0-9]{64})/)[1];
      const finding = (id, quote) => ({ finding_id: id, section_id: sectionId, base_revision: sectionSha, anchor: { quote, occurrence: 1 }, category: 'auto', rationale: 'ZZREASON', proposal: `${quote}ZZPROPOSAL`, decision_required: false, source_refs: [] });
      const quotes = prompt.split(/section_sha=[a-f0-9]{64}\n\n/)[1].match(/ZZBODY-[a-z]+/g);
      result = { findings: quotes.map((quote, i) => finding(`f${i + 1}`, quote)) };
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(result) }] }));
  });
  return { server, url: await listen(server) };
}

const childEnv = extra => ({ ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('BRAGI_'))), ...extra });

async function startServer(args, env) {
  const child = spawn(process.execPath, [entry, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let errors = '';
  child.stderr.on('data', d => { errors += d; });
  const origin = await new Promise((resolve, reject) => {
    child.stdout.on('data', d => { const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(String(d)); if (m) resolve(m[1]); });
    child.on('exit', code => reject(new Error(`server exited ${code}: ${errors}`)));
  });
  const stop = () => new Promise(resolve => { if (child.exitCode !== null) return resolve(); child.once('exit', resolve); child.kill(); });
  return { origin, stop };
}

const client = origin => {
  const send = async (method, url, body) => {
    const response = await fetch(origin + url, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  return { get: url => send('GET', url), post: (url, body) => send('POST', url, body), put: (url, body) => send('PUT', url, body) };
};

async function until(read, done) {
  for (let i = 0; i < 200; i++) { const value = await read(); if (done(value)) return value; await new Promise(r => setTimeout(r, 25)); }
  throw new Error('timed out');
}

const rows = async file => (await readFile(file, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
const bare = ({ v, install_id, seq, ts, ...row }) => row;

async function openArticle(api, title) {
  const list = (await api.get('/api/dashboard')).body.drafts;
  const key = list.find(d => d.title.includes(title)).editorRuns[0].key;
  const base = `/r/${key}/api`;
  const target = (await api.get(`${base}/targets`)).body[0].id;
  const draft = () => api.get(`${base}/drafts/${target}`).then(r => r.body);
  return { base, target, draft };
}

async function reviewSection(api, article) {
  const q = `target=${article.target}`;
  const listed = (await api.get(`${article.base}/reviews/sections?${q}`)).body;
  const started = await api.post(`${article.base}/reviews/start?${q}`, { sectionId: listed.sections.at(-1).section_id, baseRevision: listed.revision });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const read = () => api.get(`${article.base}/reviews/${started.body.id}?${q}`).then(r => r.body);
  const session = await until(read, s => s.result?.state === 'valid');
  return { id: started.body.id, q, session, read, sectionId: listed.sections.at(-1).section_id, revision: listed.revision };
}

async function inline(api, article, quote) {
  const draft = await article.draft();
  const started = await api.post(`${article.base}/edits`, { target: article.target, revision: draft.revision, quote, occurrence: 1, context_before: '', context_after: '', request: 'ZZREQUEST' });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  return started.body;
}

test('desktop mode logs the activation path in order, and nothing of the writing reaches the log', async () => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-flow-')));
  const agent = await fakeAnthropic();
  const folder = path.join(tmp, 'ZZFOLDER-ひみつの場所'), data = path.join(tmp, 'userData');
  await mkdir(folder);
  await writeFile(path.join(folder, 'ZZFILE-one.md'), '# ZZTITLE 一本目の秘密の題名\n\n## ZZHEADING\n\nZZBODY-alpha と ZZBODY-beta と ZZBODY-gamma。\n');
  const env = childEnv({ HOME: tmp, BRAGI_CONFIG: path.join(data, 'bragi.config.json'), BRAGI_ANTHROPIC_API_KEY: 'fake', BRAGI_ANTHROPIC_BASE_URL: agent.url });
  let server = await startServer(['--desktop', '--port', '0'], env);
  const file = path.join(data, 'activation.jsonl');
  try {
    let api = client(server.origin);
    assert.deepEqual((await api.get('/api/activity/info')).body, { enabled: true, path: file, eventCount: 1 }, 'the log can be found before setup is done');
    assert.equal((await api.post('/api/setup', { folder: path.join(tmp, 'ZZMISSING'), agent: 'anthropic' })).status, 400);
    assert.equal((await api.post('/api/setup', { folder, agent: 'anthropic', lang: 'ja' })).status, 200);
    assert.equal((await api.get('/api/mode')).body.activity, true);

    const one = await openArticle(api, 'ZZTITLE');
    const first = await reviewSection(api, one);
    await Promise.all([first.read(), first.read(), first.read()]);
    const again = await api.post(`${one.base}/reviews/start?${first.q}`, { sectionId: first.sectionId, baseRevision: first.revision });
    assert.equal(again.status, 200, 'the same review is returned, not started again');
    const apply = () => api.post(`${one.base}/reviews/${first.id}/apply?${first.q}`, { findingId: 'f1' });
    assert.equal((await apply()).status, 200);
    assert.equal((await apply()).status, 404);
    const discard = body => api.post(`${one.base}/reviews/${first.id}/discard?${first.q}`, body);
    await discard({ findingId: 'f2' });
    await discard({ findingId: 'f2' });
    await discard({ discardAll: true });
    await discard({ discardAll: true });

    const before = await one.draft();
    assert.equal((await api.put(`${one.base}/drafts/${one.target}`, { baseRevision: before.revision, state: { markdown: before.state.markdown.replace('ZZBODY-gamma', 'ZZBODY-delta'), notes: [] } })).status, 200);
    assert.equal((await api.post(`${one.base}/drafts/${one.target}/finish`, { baseRevision: 'stale' })).status, 409);
    assert.equal((await api.post(`${one.base}/drafts/${one.target}/finish`, { baseRevision: (await one.draft()).revision })).status, 200);
    const judged = await until(() => api.get(`${one.base}/drafts/${one.target}/judgments`).then(r => r.body), j => j.status === 'done');
    const [adopt, reject] = judged.candidates;
    assert.equal((await api.post('/api/proposals/adopt', { id: adopt.proposalId, scope: 'global', from: 'finish' })).status, 200);
    assert.equal((await api.post('/api/proposals/adopt', { id: adopt.proposalId })).status, 409);
    assert.equal((await api.post('/api/proposals/reject', { id: reject.proposalId, from: 'ZZFROM' })).status, 200);

    // The second article, after a restart: the same log goes on.
    await writeFile(path.join(folder, 'ZZFILE-two.md'), '# ZZSECOND 二本目\n\n## ZZHEADING2\n\nZZBODY-epsilon。\n');
    await server.stop();
    server = await startServer(['--desktop', '--port', '0'], env);
    api = client(server.origin);
    const two = await openArticle(api, 'ZZSECOND');
    await reviewSection(api, two);
    assert.equal((await inline(api, two, 'ZZBODY-epsilon')).judgments, 1);

    const log = await rows(file);
    assert.deepEqual(log.map(bare), [
      { event: 'app_start', first_run: true },
      { event: 'setup_done', kind: 'folder', agent: 'anthropic', sample: false },
      { event: 'review_start' },
      { event: 'review_ready', findings: 3 },
      { event: 'finding_apply' },
      { event: 'finding_discard' },
      { event: 'finding_discard' },
      { event: 'finish' },
      { event: 'judgments_ready', candidates: 2, recurrence: 0, pairs: 1 },
      { event: 'candidate_adopt', scope: 'global', kind: 'phrasing', from: 'finish' },
      { event: 'candidate_reject', scope: 'global', kind: 'structure', from: 'proposals' },
      { event: 'app_start', first_run: false },
      { event: 'review_start' },
      { event: 'judgment_applied', count: 1, via: 'review' },
      { event: 'review_ready', findings: 1 },
      { event: 'inline_start' },
      { event: 'judgment_applied', count: 1, via: 'inline' },
    ]);
    assert.deepEqual(log.map(r => r.seq), log.map((_, i) => i + 1));
    assert.equal(new Set(log.map(r => r.install_id)).size, 1);

    const text = await readFile(file, 'utf8');
    assert.doesNotMatch(text, /ZZ|ひみつ|秘密|\/|\\|fake/);
    assert.ok([...text].every(c => c.charCodeAt(0) < 128), 'no Japanese text at all');
    for (const name of [os.hostname(), path.basename(tmp), os.userInfo().username]) assert.ok(name.length < 3 || !text.includes(name), 'no host, user or folder name');
    assert.ok(!(await readdir(path.join(folder, '.bragi'))).some(name => name.startsWith('activation')), 'nothing is logged inside the writing folder');
  } finally { await server.stop(); await new Promise(r => agent.server.close(r)); await rm(tmp, { recursive: true, force: true }); }
});

test('a review started again after a discard logs its own review_ready, once; a talk turn in it does not add one', async () => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-flow-')));
  const agent = await fakeAnthropic();
  const folder = path.join(tmp, 'notes'), data = path.join(tmp, 'userData');
  await mkdir(folder);
  await writeFile(path.join(folder, 'one.md'), '# ZZTITLE\n\n## H\n\nZZBODY-alpha。\n');
  const server = await startServer(['--desktop', '--port', '0'], childEnv({ HOME: tmp, BRAGI_CONFIG: path.join(data, 'bragi.config.json'), BRAGI_ANTHROPIC_API_KEY: 'fake', BRAGI_ANTHROPIC_BASE_URL: agent.url }));
  try {
    const api = client(server.origin);
    assert.equal((await api.post('/api/setup', { folder, agent: 'anthropic' })).status, 200);
    const one = await openArticle(api, 'ZZTITLE');
    const events = async () => (await rows(path.join(data, 'activation.jsonl'))).map(r => r.event).filter(e => e.startsWith('review_') || e === 'finding_discard');
    const first = await reviewSection(api, one);
    await first.read();
    assert.deepEqual(await events(), ['review_start', 'review_ready']);
    assert.equal((await api.post(`${one.base}/reviews/${first.id}/discard?${first.q}`, { discardAll: true })).status, 200);
    const second = await reviewSection(api, one);
    assert.equal(second.id, first.id, 'the same section is the same session');
    await Promise.all([second.read(), second.read(), second.read()]);
    const twice = ['review_start', 'review_ready', 'finding_discard', 'review_start', 'review_ready'];
    assert.deepEqual(await events(), twice);
    assert.equal((await api.post(`${one.base}/reviews/${second.id}/talk?${second.q}`, { message: 'ZZTALK' })).status, 202);
    await until(second.read, s => s.result?.state === 'valid');
    assert.deepEqual(await events(), twice);
  } finally { await server.stop(); await new Promise(r => agent.server.close(r)); await rm(tmp, { recursive: true, force: true }); }
});

test('a log that cannot be written does not stop setup, review or finish', async () => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-flow-')));
  const agent = await fakeAnthropic();
  const folder = path.join(tmp, 'notes'), data = path.join(tmp, 'userData');
  await mkdir(folder);
  await mkdir(path.join(data, 'activation.jsonl'), { recursive: true });
  await writeFile(path.join(folder, 'one.md'), '# ZZTITLE\n\n## H\n\nZZBODY-alpha。\n');
  const server = await startServer(['--desktop', '--port', '0'], childEnv({ HOME: tmp, BRAGI_CONFIG: path.join(data, 'bragi.config.json'), BRAGI_ANTHROPIC_API_KEY: 'fake', BRAGI_ANTHROPIC_BASE_URL: agent.url }));
  try {
    const api = client(server.origin);
    assert.equal((await api.post('/api/setup', { folder, agent: 'anthropic' })).status, 200);
    const one = await openArticle(api, 'ZZTITLE');
    const review = await reviewSection(api, one);
    assert.equal((await api.post(`${one.base}/reviews/${review.id}/apply?${review.q}`, { findingId: 'f1' })).status, 200);
    assert.equal((await api.post(`${one.base}/drafts/${one.target}/finish`, { baseRevision: (await one.draft()).revision })).status, 200);
    const judged = await until(() => api.get(`${one.base}/drafts/${one.target}/judgments`).then(r => r.body), j => j.status !== 'working');
    assert.equal(judged.status, 'done');
    assert.equal((await api.post('/api/proposals/adopt', { id: judged.candidates[0].proposalId })).status, 200);
  } finally { await server.stop(); await new Promise(r => agent.server.close(r)); await rm(tmp, { recursive: true, force: true }); }
});

test('server mode writes no log by default and refuses the log API, even when a path is given', async () => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-flow-server-')));
  const agent = await fakeAnthropic();
  const run = path.join(tmp, 'run');
  await cp(path.resolve(import.meta.dirname, 'fixtures/run'), run, { recursive: true });
  const env = childEnv({ HOME: tmp, BRAGI_CONFIG: path.join(tmp, 'config', 'bragi.config.json'), BRAGI_AGENT: 'anthropic', BRAGI_ANTHROPIC_API_KEY: 'fake', BRAGI_ANTHROPIC_BASE_URL: agent.url });
  await mkdir(path.join(tmp, 'config'));
  await writeFile(env.BRAGI_CONFIG, '{}\n');
  const finishOne = async args => {
    const server = await startServer([...args, '--port', '0'], env);
    try {
      const api = client(server.origin);
      assert.equal((await api.get('/api/activity/info')).status, 404);
      assert.equal('activity' in (await api.get('/api/mode')).body, false);
      const target = (await api.get('/api/targets')).body.find(t => !t.finished).id;
      const draft = (await api.get(`/api/drafts/${target}`)).body;
      assert.equal((await api.post(`/api/drafts/${target}/finish`, { baseRevision: draft.revision })).status, 200);
    } finally { await server.stop(); }
  };
  const logs = async () => (await readdir(tmp, { recursive: true })).filter(name => /activation/.test(name));
  try {
    await finishOne(['--run', run]);
    assert.deepEqual(await logs(), []);
    await rm(run, { recursive: true, force: true });
    await cp(path.resolve(import.meta.dirname, 'fixtures/run'), run, { recursive: true });
    const file = path.join(tmp, 'asked', 'activation.jsonl');
    await finishOne(['--run', run, '--activity-log', file]);
    assert.deepEqual((await rows(file)).map(bare), [{ event: 'finish' }]);
  } finally { await new Promise(r => agent.server.close(r)); await rm(tmp, { recursive: true, force: true }); }
});

test('--activity-log without a path stops the start instead of logging somewhere else', async () => {
  const started = startServer(['--run', path.resolve(import.meta.dirname, 'fixtures/run'), '--port', '0', '--activity-log'], childEnv({}));
  // A server that starts anyway is stopped, so this fails instead of hanging.
  await assert.rejects(started.then(async server => { await server.stop(); }), /--activity-log needs a file path/);
});
