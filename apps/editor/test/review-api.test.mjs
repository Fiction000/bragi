import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, cp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createEditorServer } from '../server.mjs';
import { reviewSections } from '../review.mjs';

const FAKE_KEY = 'test-only-fake-key';

const fixture = path.resolve('test/fixtures/run');
const json = value => JSON.stringify(value);
const getFreePort = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

test('review API starts one authenticated run for a saved section, validates output, applies, and restores from disk', async () => {
  const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
  let runPosts = 0, postHeaders, postBody, eventsLastEventId, runStatus = 'queued';
  const hermes = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method === 'POST' && req.url === '/v1/runs') {
      runPosts++; postHeaders = req.headers; postBody = JSON.parse(Buffer.concat(chunks).toString());
      await new Promise(resolve => setTimeout(resolve, 40));
      res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: 'fake-run-1', status: 'queued' })); return;
    }
    if (req.method === 'GET' && req.url === '/v1/runs/fake-run-1/events') {
      eventsLastEventId = req.headers['last-event-id'];
      res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end('id: 8\ndata: {"type":"message.delta"}\n\n'); return;
    }
    if (req.method === 'GET' && req.url === '/v1/runs/fake-run-1') {
      const input = postBody.input;
      const sectionId = input.match(/section_id=(s-[a-f0-9]+)/)[1];
      const sectionSha = input.match(/section_sha=([a-f0-9]{64})/)[1];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(json({ run_id: 'fake-run-1', status: runStatus, ...(runStatus === 'completed' ? { output: json({ findings: [{ finding_id: 'f1', section_id: sectionId, base_revision: sectionSha, anchor: { quote: '夕方、買い物の帰りに川沿いの道へ回りました。', occurrence: 1 }, category: 'auto', rationale: '文を簡潔にします。', proposal: '夕方、買い物の帰りに川沿いを歩きました。', decision_required: false, source_refs: [] }] }) } : {}) })); return;
    }
    res.writeHead(404); res.end();
  });
  const hermesPort = await getFreePort(hermes);
  process.env.BRAGI_HERMES_API_URL = `http://127.0.0.1:${hermesPort}`;
  process.env.BRAGI_HERMES_API_KEY = FAKE_KEY;
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-review-api-'));
  const run = path.join(tmp, 'run'); await cp(fixture, run, { recursive: true });
  const server = await createEditorServer({ run, port: 0 });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  try {
    const targets = await (await api('/api/targets')).json();
    const targetId = targets[0].id;
    const draft = await (await api(`/api/drafts/${targetId}`)).json();
    const section = reviewSections(draft.state.markdown)[0];
    const sectionResponse = await (await api(`/api/reviews/sections?target=${targetId}`)).json();
    assert.equal(sectionResponse.revision, draft.revision);
    assert.equal(Array.isArray(sectionResponse.sections), true);
    const starts = await Promise.all([1, 2].map(() => api(`/api/reviews/start?target=${targetId}`, { method: 'POST', body: json({ sectionId: section.section_id, baseRevision: draft.revision }) })));
    assert.deepEqual(starts.map(response => response.status).sort(), [200, 202]);
    const session = await (starts.find(response => response.status === 202)).json();
    const duplicate = await (starts.find(response => response.status === 200)).json();
    assert.equal(duplicate.id, session.id);
    assert.equal(runPosts, 1);
    assert.equal(postHeaders.authorization, `Bearer ${FAKE_KEY}`);
    assert.equal(postHeaders['idempotency-key'], `bragi-review-${session.id}`);
    assert.equal(postBody.input.includes(section.content), true);
    const sessionFile = path.join(run, '05_final', 'editor', targetId, 'reviews', `${session.id}.json`);
    const initialStat = await stat(sessionFile);
    const unchanged = await (await api(`/api/reviews/${session.id}?target=${targetId}`)).json();
    assert.equal(unchanged.status, 'queued');
    assert.equal((await stat(sessionFile)).ino, initialStat.ino);
    runStatus = 'completed';
    const restored = await (await api(`/api/reviews/${session.id}?target=${targetId}`)).json();
    assert.equal(restored.result.state, 'valid');
    assert.equal(restored.result.findings.length, 1);
    const events = await api(`/api/reviews/${session.id}/events?target=${targetId}`, { headers: { 'last-event-id': '7' } });
    assert.equal(events.status, 200);
    assert.match(await events.text(), /id: 8/);
    assert.equal(eventsLastEventId, '7');
    const applied = await api(`/api/reviews/${session.id}/apply?target=${targetId}`, { method: 'POST', body: json({ findingId: 'f1' }) });
    assert.equal(applied.status, 200);
    const finalDraft = await (await api(`/api/drafts/${targetId}`)).json();
    assert.match(finalDraft.state.markdown, /夕方、買い物の帰りに川沿いを歩きました。/);
    const files = await readFile(path.join(run, '05_final', 'editor', targetId, 'reviews', `${session.id}.json`), 'utf8');
    assert.equal(JSON.parse(files).decisions[0].action, 'applied');
    const nextSection = reviewSections(finalDraft.state.markdown)[0];
    const secondStart = await api(`/api/reviews/start?target=${targetId}`, { method: 'POST', body: json({ sectionId: nextSection.section_id, baseRevision: finalDraft.revision }) });
    assert.equal(secondStart.status, 202);
    const secondSession = await secondStart.json();
    runStatus = 'completed';
    await api(`/api/reviews/${secondSession.id}?target=${targetId}`);
    const changedState = { ...finalDraft.state, markdown: `${finalDraft.state.markdown}\nA later revision.` };
    const savedAgain = await api(`/api/drafts/${targetId}`, { method: 'PUT', body: json({ state: changedState, baseRevision: finalDraft.revision }) });
    assert.equal(savedAgain.status, 200);
    const newest = await (await api(`/api/drafts/${targetId}`)).json();
    const newestSection = reviewSections(newest.state.markdown)[0];
    assert.equal(newestSection.section_id, section.section_id);
    assert.notEqual(newestSection.section_sha, section.section_sha);
    const priorSecond = await (await api(`/api/reviews/session?target=${targetId}&sectionId=${newestSection.section_id}`)).json();
    assert.equal(priorSecond.id, secondSession.id);
    const discarded = await api(`/api/reviews/${secondSession.id}/discard?target=${targetId}`, { method: 'POST', body: json({ discardAll: true }) });
    assert.equal(discarded.status, 200);
    const afterDiscard = await (await api(`/api/reviews/session?target=${targetId}&sectionId=${newestSection.section_id}`)).json();
    assert.equal(afterDiscard, null);
  } finally {
    await new Promise(resolve => server.close(resolve)); await new Promise(resolve => hermes.close(resolve)); await rm(tmp, { recursive: true, force: true });
    if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = oldUrl;
    if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = oldKey;
  }
});

test('talk starts one continued run and only a completed answer creates a deduplicated draft proposal', async () => {
  const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
  const posts = [];
  let failedRunId = '';

  const hermes = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    if (req.method === 'POST' && req.url === '/v1/runs') {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const runId = `fake-talk-${posts.length + 1}`;
      posts.push({ body, headers: req.headers, runId });

      res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: runId, status: 'queued' })); return;
    }
    const match = req.url?.match(/^\/v1\/runs\/(fake-talk-\d+)$/);
    if (req.method === 'GET' && match) {
      const post = posts.find(item => item.runId === match[1]);
      const input = post.body.input;
      const sectionId = input.match(/section_id=(s-[a-f0-9]+)/)[1];
      const sectionSha = input.match(/section_sha=([a-f0-9]{64})/)[1];
      const output = { findings: [{ finding_id: 'f-decision', section_id: sectionId, base_revision: sectionSha, anchor: { quote: 'Source line.', occurrence: 1 }, category: 'decision', rationale: '判断の根拠を確認します。', proposal: 'Use a checked fact.', decision_required: true, source_refs: [] }] };
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(json({ run_id: match[1], status: failedRunId === match[1] ? 'failed' : 'completed', ...(failedRunId === match[1] ? { error: 'Not logged in · Please run /login' } : { output: json(output) }) })); return;
    }
    res.writeHead(404); res.end();
  });
  const hermesPort = await getFreePort(hermes);
  process.env.BRAGI_HERMES_API_URL = `http://127.0.0.1:${hermesPort}`;
  process.env.BRAGI_HERMES_API_KEY = FAKE_KEY;
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-review-talk-'));
  const draftsRoot = path.join(tmp, 'drafts');
  const coreDrafts = path.resolve('../../packages/core/test/fixtures/drafts');
  await cp(coreDrafts, draftsRoot, { recursive: true });
  const run = path.join(draftsRoot, 'deciding-sample', 'editor-run');
  await cp(fixture, run, { recursive: true });
  const targetsFile = path.join(run, 'editor-targets.json');
  const targets = JSON.parse(await readFile(targetsFile, 'utf8'));
  targets.targets = [{ id: 'review-sample', title: 'Sample', medium: 'Synthetic', version: 'test', source: '05_final/review-sample.md' }];
  await writeFile(targetsFile, json(targets));
  await writeFile(path.join(run, '05_final/review-sample.md'), '# Sample\n\nSource line.\n');
  const server = await createEditorServer({ run, draftsRoot, ledgerDir: path.join(tmp, 'ledger'), github: null, taskNotesDir: null, port: 0 });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  try {
    const draft = await (await api('/api/drafts/review-sample')).json();
    const section = reviewSections(draft.state.markdown)[0];
    const started = await api('/api/reviews/start?target=review-sample', { method: 'POST', body: json({ sectionId: section.section_id, baseRevision: draft.revision }) });
    const session = await started.json();
    const initial = await (await api(`/api/reviews/${session.id}?target=review-sample`)).json();
    assert.equal(initial.result.state, 'valid');
    assert.equal((await api(`/api/reviews/${session.id}/propose?target=review-sample`, { method: 'POST', body: json({ findingId: 'f-decision', answer: 'Keep only the verified detail.' }) })).status, 400);

    const talked = await Promise.all(['この判断の出典を確認してください。', '判断に必要な証拠も教えてください。'].map(message => api(`/api/reviews/${session.id}/talk?target=review-sample`, { method: 'POST', body: json({ message }) })));
    assert.deepEqual(talked.map(response => response.status), [202, 202]);
    for (const { body } of posts) assert.match(body.input, /"proposal".*verbatim.*""[^.]*delete.*Never.*instructions/);
    assert.equal(posts.length, 3);
    assert.deepEqual(new Set(posts.slice(1).map(post => post.headers['idempotency-key'])), new Set([`bragi-review-${session.id}-a1-talk-0`, `bragi-review-${session.id}-a1-talk-1`]));
    failedRunId = posts[2].runId;
    const failedView = await (await api(`/api/reviews/${session.id}?target=review-sample`)).json();
    assert.deepEqual(failedView.result, { state: 'failed', errorCode: 'not_logged_in', provider: 'hermes-runs' }, 'the kind of failure is kept, the agent\'s own words are not');
    const retried = await api('/api/reviews/start?target=review-sample', { method: 'POST', body: json({ sectionId: section.section_id, baseRevision: draft.revision }) });
    assert.equal(retried.status, 202);
    assert.equal(posts.length, 4);
    const retriedSession = await retried.json();
    assert.equal(retriedSession.attempt, 2);
    const retryTalk = await api(`/api/reviews/${session.id}/talk?target=review-sample`, { method: 'POST', body: json({ message: 'Check the new attempt.' }) });
    assert.equal(retryTalk.status, 202);
    assert.notEqual(posts[4].headers['idempotency-key'], posts[1].headers['idempotency-key']);
    const retryTalkTwo = await api(`/api/reviews/${session.id}/talk?target=review-sample`, { method: 'POST', body: json({ message: 'One more check after retry.' }) });
    assert.equal(retryTalkTwo.status, 202);
    assert.equal(typeof posts[0].headers['x-hermes-session-key'], 'string');
    assert.notEqual(posts[0].headers['x-hermes-session-key'], '');
    assert.equal(posts[1].headers['x-hermes-session-key'], posts[0].headers['x-hermes-session-key']);
    assert.equal(posts[2].headers['x-hermes-session-key'], posts[0].headers['x-hermes-session-key']);
    // A retry is a fresh conversation, and its talk turns stay in it.
    assert.equal(posts[3].headers["x-hermes-session-key"], `bragi-review-${session.id}-a2`);
    assert.equal(posts[4].headers["x-hermes-session-key"], posts[3].headers["x-hermes-session-key"]);
    const answered = await (await api(`/api/reviews/${session.id}?target=review-sample`)).json();
    assert.equal(answered.result.state, 'valid');
    assert.equal(answered.turns.length, 2);
    const payload = { findingId: 'f-decision', answer: 'Keep only the verified detail.' };
    const first = await api(`/api/reviews/${session.id}/propose?target=review-sample`, { method: 'POST', body: json(payload) });
    assert.equal(first.status, 200);
    const firstResult = await first.json();
    assert.equal(firstResult.created, true);
    assert.equal(firstResult.proposal.scope, 'draft');
    const second = await api(`/api/reviews/${session.id}/propose?target=review-sample`, { method: 'POST', body: json(payload) });
    assert.equal(second.status, 200);
    assert.equal((await second.json()).created, false);
    const proposals = await (await api('/api/proposals')).json();
    assert.equal(proposals.proposals.length, 1);
    assert.equal(proposals.proposals[0].meta.scope, 'draft');
    const discarded = await api(`/api/reviews/${session.id}/discard?target=review-sample`, { method: 'POST', body: json({ discardAll: true }) });
    assert.equal(discarded.status, 200);
    // The cancelled review is found by its own id too, and must read back as "no review", not as a failed one.
    assert.equal(await (await api(`/api/reviews/session?target=review-sample&sectionId=${section.section_id}`)).json(), null);
    const retry = await api('/api/reviews/start?target=review-sample', { method: 'POST', body: json({ sectionId: section.section_id, baseRevision: draft.revision }) });
    assert.equal(retry.status, 202);
    assert.equal((await retry.json()).attempt, 3);
    assert.equal(posts[6].headers['idempotency-key'], `bragi-review-${session.id}-retry-3`);
  } finally {
    await new Promise(resolve => server.close(resolve)); await new Promise(resolve => hermes.close(resolve)); await rm(tmp, { recursive: true, force: true });
    if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = oldUrl;
    if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = oldKey;
  }
});

test('unconfigured review API reports disabled and refuses a review start', async () => {
  const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
  delete process.env.BRAGI_HERMES_API_URL; delete process.env.BRAGI_HERMES_API_KEY;
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-review-off-'));
  const run = path.join(tmp, 'run'); await cp(fixture, run, { recursive: true });
  const server = await createEditorServer({ run, port: 0 });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  try {
    assert.deepEqual(await (await api('/api/reviews/enabled?target=kawazoi')).json(), { enabled: false, agent: null });
    assert.equal((await api('/api/reviews/start?target=kawazoi', { method: 'POST', body: json({}) })).status, 503);
  } finally {
    await new Promise(resolve => server.close(resolve)); await rm(tmp, { recursive: true, force: true });
    if (oldUrl !== undefined) process.env.BRAGI_HERMES_API_URL = oldUrl;
    if (oldKey !== undefined) process.env.BRAGI_HERMES_API_KEY = oldKey;
  }
});

test('accepting one proposal of three keeps the other two acceptable; a manual edit of a quote still refuses; a reason is kept on discard', async () => {
  const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
  let input = '';
  let quotes = [['Alpha wording.', 'Alpha, clearer.'], ['Beta wording.', 'Beta, clearer.'], ['Gamma wording.', 'Gamma, clearer.']];
  const hermes = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    if (req.method === 'POST' && req.url === '/v1/runs') { input = JSON.parse(Buffer.concat(chunks).toString()).input; res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: 'three-run', status: 'queued' })); return; }
    if (req.method === 'GET' && req.url === '/v1/runs/three-run') {
      const sectionId = input.match(/section_id=(s-[a-f0-9]+)/)[1], sectionSha = input.match(/section_sha=([a-f0-9]{64})/)[1];
      const finding = (n, quote, proposal) => ({ finding_id: `f${n}`, section_id: sectionId, base_revision: sectionSha, anchor: { quote, occurrence: 1 }, category: 'auto', rationale: `理由 ${n}`, proposal, decision_required: false, source_refs: [] });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(json({ run_id: 'three-run', status: 'completed', output: json({ findings: quotes.map(([quote, proposal], index) => finding(index + 1, quote, proposal)) }) })); return;
    }
    res.writeHead(404); res.end();
  });
  const hermesPort = await getFreePort(hermes);
  process.env.BRAGI_HERMES_API_URL = `http://127.0.0.1:${hermesPort}`; process.env.BRAGI_HERMES_API_KEY = FAKE_KEY;
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-review-three-')); const run = path.join(tmp, 'run'); await cp(fixture, run, { recursive: true });
  const listing = JSON.parse(await readFile(path.join(run, 'editor-targets.json'), 'utf8'));
  listing.targets = [{ id: 'three', title: 'Three', medium: 'Synthetic', version: 'test', source: '05_final/three.md' }];
  await writeFile(path.join(run, 'editor-targets.json'), json(listing));
  await writeFile(path.join(run, '05_final/three.md'), '# Three\n\nAlpha wording. Beta wording. Gamma wording.\n');
  const server = await createEditorServer({ run, port: 0 }); const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  try {
    const draft = await (await api('/api/drafts/three')).json();
    const section = reviewSections(draft.state.markdown)[0];
    const session = await (await api('/api/reviews/start?target=three', { method: 'POST', body: json({ sectionId: section.section_id, baseRevision: draft.revision }) })).json();
    assert.ok(session.startedAt, 'a started run records when it began, for the waiting timer');
    await api(`/api/reviews/${session.id}?target=three`);
    assert.equal((await api(`/api/reviews/${session.id}/apply?target=three`, { method: 'POST', body: json({ findingId: 'f1' }) })).status, 200);
    // The writer's own accept is a revision the session follows: the section lookup finds it, not stale.
    const after = await (await api('/api/reviews/sections?target=three')).json();
    const found = await (await api(`/api/reviews/session?target=three&sectionId=${section.section_id}`)).json();
    assert.equal(found.id, session.id);
    assert.equal(found.stale, false);
    assert.equal(found.section_sha, after.sections[0].section_sha);
    assert.equal((await api(`/api/reviews/${session.id}/apply?target=three`, { method: 'POST', body: json({ findingId: 'f2' }) })).status, 200);
    // f3 is rejected with a reason, which is kept.
    const discarded = await (await api(`/api/reviews/${session.id}/discard?target=three`, { method: 'POST', body: json({ findingId: 'f3', reason: '  ここは原文のまま  ' }) })).json();
    assert.equal(discarded.decisions.find(item => item.findingId === 'f3').reason, 'ここは原文のまま');
    const saved = await (await api('/api/drafts/three')).json();
    assert.equal(saved.state.markdown, '# Three\n\nAlpha, clearer. Beta, clearer. Gamma wording.\n');
    // Real stale protection: the writer edits the quote of a still-open proposal by hand, so applying it is refused.
    quotes = [['Gamma wording.', 'Gamma, rewritten.']];
    const second = await (await api('/api/reviews/start?target=three', { method: 'POST', body: json({ sectionId: reviewSections(saved.state.markdown)[0].section_id, baseRevision: saved.revision }) })).json();
    // Cancelling the newest review hides the older settled one too: the lookup never brings it back.
    assert.equal((await api(`/api/reviews/${second.id}/discard?target=three`, { method: 'POST', body: json({ discardAll: true }) })).status, 200);
    assert.equal(await (await api(`/api/reviews/session?target=three&sectionId=${reviewSections(saved.state.markdown)[0].section_id}`)).json(), null);
    const third = await (await api('/api/reviews/start?target=three', { method: 'POST', body: json({ sectionId: reviewSections(saved.state.markdown)[0].section_id, baseRevision: saved.revision }) })).json();
    await api(`/api/reviews/${third.id}?target=three`);
    const edited = saved.state.markdown.replace('Gamma wording.', 'Gamma wording, edited by hand.');
    await api('/api/drafts/three', { method: 'PUT', body: json({ baseRevision: saved.revision, state: { ...saved.state, markdown: edited } }) });
    const refused = await api(`/api/reviews/${third.id}/apply?target=three`, { method: 'POST', body: json({ findingId: 'f1' }) });
    assert.equal(refused.status, 409);
    const refusedBody = await refused.json(); assert.equal(refusedBody.code, 'stale', JSON.stringify(refusedBody));
    assert.equal((await (await api('/api/drafts/three')).json()).state.markdown, edited);
  } finally {
    await new Promise(resolve => server.close(resolve)); await new Promise(resolve => hermes.close(resolve)); await rm(tmp, { recursive: true, force: true });
    if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = oldUrl;
    if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = oldKey;
  }
});

test('going back to an earlier text starts a fresh review, and the newest review is the one the lookup returns', async () => {
  const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
  let input = '';
  let quotes = [['Alpha wording.', 'Alpha, clearer.'], ['Beta wording.', 'Beta, clearer.'], ['Gamma wording.', 'Gamma, clearer.']];
  const hermes = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    if (req.method === 'POST' && req.url === '/v1/runs') { input = JSON.parse(Buffer.concat(chunks).toString()).input; res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: 'undo-run', status: 'queued' })); return; }
    if (req.method === 'GET' && req.url === '/v1/runs/undo-run') {
      const sectionId = input.match(/section_id=(s-[a-f0-9]+)/)[1], sectionSha = input.match(/section_sha=([a-f0-9]{64})/)[1];
      const finding = (n, quote, proposal) => ({ finding_id: `f${n}`, section_id: sectionId, base_revision: sectionSha, anchor: { quote, occurrence: 1 }, category: 'auto', rationale: `理由 ${n}`, proposal, decision_required: false, source_refs: [] });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(json({ run_id: 'undo-run', status: 'completed', output: json({ findings: quotes.map(([quote, proposal], index) => finding(index + 1, quote, proposal)) }) })); return;
    }
    res.writeHead(404); res.end();
  });
  const hermesPort = await getFreePort(hermes);
  process.env.BRAGI_HERMES_API_URL = `http://127.0.0.1:${hermesPort}`; process.env.BRAGI_HERMES_API_KEY = FAKE_KEY;
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-review-undo-')); const run = path.join(tmp, 'run'); await cp(fixture, run, { recursive: true });
  const listing = JSON.parse(await readFile(path.join(run, 'editor-targets.json'), 'utf8'));
  listing.targets = [{ id: 'undo', title: 'Undo', medium: 'Synthetic', version: 'test', source: '05_final/undo.md' }];
  await writeFile(path.join(run, 'editor-targets.json'), json(listing));
  await writeFile(path.join(run, '05_final/undo.md'), '# Undo\n\nAlpha wording. Beta wording. Gamma wording.\n');
  const server = await createEditorServer({ run, port: 0 }); const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  try {
    const original = await (await api('/api/drafts/undo')).json();
    const sectionId = reviewSections(original.state.markdown)[0].section_id;
    const shaOf = markdown => reviewSections(markdown)[0].section_sha;
    const put = async (base, markdown) => (await (await api('/api/drafts/undo', { method: 'PUT', body: json({ baseRevision: base.revision, state: { ...base.state, markdown } }) })).json());
    const start = async draft => { const response = await api('/api/reviews/start?target=undo', { method: 'POST', body: json({ sectionId, baseRevision: draft.revision }) }); return { status: response.status, session: await response.json() }; };
    const lookup = async () => (await api(`/api/reviews/session?target=undo&sectionId=${sectionId}`)).json();
    const sha1 = shaOf(original.state.markdown);
    // R1 at the original text; accepting a proposal moves it to the new text (sha2) under its first id.
    const r1 = (await start(original)).session;
    await api(`/api/reviews/${r1.id}?target=undo`);
    assert.equal((await api(`/api/reviews/${r1.id}/apply?target=undo`, { method: 'POST', body: json({ findingId: 'f1' }) })).status, 200);
    const accepted = await (await api('/api/drafts/undo')).json();
    assert.notEqual(shaOf(accepted.state.markdown), sha1);
    // Undo: the text goes back to the original. A new review must be for that text, not the old session that moved on.
    await put(accepted, original.state.markdown);
    const reverted = await (await api('/api/drafts/undo')).json();
    assert.equal(shaOf(reverted.state.markdown), sha1);
    const again = await start(reverted);
    assert.equal(again.status, 202);
    assert.equal(again.session.section_sha, sha1);
    assert.ok(again.session.createdAt > r1.createdAt, 'a restarted review gets a fresh timestamp');
    const found = await lookup();
    assert.equal(found.section_sha, sha1);
    assert.equal(found.stale, false);
    // Review the other text (sha2) too, then go back once more: the newest review (this one at the original text) wins.
    const edited = await put(reverted, original.state.markdown.replace('Alpha wording.', 'Alpha, by hand.'));
    const draft2 = await (await api('/api/drafts/undo')).json();
    const r2 = (await start(draft2)).session;
    assert.notEqual(r2.id, again.session.id);
    await put(draft2, original.state.markdown);
    const draft3 = await (await api('/api/drafts/undo')).json();
    const third = await start(draft3);
    const last = await lookup();
    assert.equal(last.id, third.session.id);
    assert.equal(last.section_sha, sha1);
  } finally {
    await new Promise(resolve => server.close(resolve)); await new Promise(resolve => hermes.close(resolve)); await rm(tmp, { recursive: true, force: true });
    if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = oldUrl;
    if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = oldKey;
  }
});

test('an accepted proposal that renames the heading answers stale in the same response, with the session', async () => {
  const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
  let input = '';
  let quotes = [['Undo\n\nAlpha wording.', 'Renamed\n\nAlpha, clearer.'], ['Beta wording.', 'Beta, clearer.']];
  const hermes = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    if (req.method === 'POST' && req.url === '/v1/runs') { input = JSON.parse(Buffer.concat(chunks).toString()).input; res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: 'rename-run', status: 'queued' })); return; }
    if (req.method === 'GET' && req.url === '/v1/runs/rename-run') {
      const sectionId = input.match(/section_id=(s-[a-f0-9]+)/)[1], sectionSha = input.match(/section_sha=([a-f0-9]{64})/)[1];
      const finding = (n, quote, proposal) => ({ finding_id: `f${n}`, section_id: sectionId, base_revision: sectionSha, anchor: { quote, occurrence: 1 }, category: 'auto', rationale: `理由 ${n}`, proposal, decision_required: false, source_refs: [] });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(json({ run_id: 'rename-run', status: 'completed', output: json({ findings: quotes.map(([quote, proposal], index) => finding(index + 1, quote, proposal)) }) })); return;
    }
    res.writeHead(404); res.end();
  });
  const hermesPort = await getFreePort(hermes);
  process.env.BRAGI_HERMES_API_URL = `http://127.0.0.1:${hermesPort}`; process.env.BRAGI_HERMES_API_KEY = FAKE_KEY;
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-review-rename-')); const run = path.join(tmp, 'run'); await cp(fixture, run, { recursive: true });
  const listing = JSON.parse(await readFile(path.join(run, 'editor-targets.json'), 'utf8'));
  listing.targets = [{ id: 'rename', title: 'Undo', medium: 'Synthetic', version: 'test', source: '05_final/rename.md' }];
  await writeFile(path.join(run, 'editor-targets.json'), json(listing));
  await writeFile(path.join(run, '05_final/rename.md'), '# Undo\n\nAlpha wording. Beta wording. Gamma wording.\n');
  const server = await createEditorServer({ run, port: 0 }); const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  try {
    const draft = await (await api('/api/drafts/rename')).json();
    const section = reviewSections(draft.state.markdown)[0];
    const session = (await (await api('/api/reviews/start?target=rename', { method: 'POST', body: json({ sectionId: section.section_id, baseRevision: draft.revision }) })).json());
    await api(`/api/reviews/${session.id}?target=rename`);
    const response = await api(`/api/reviews/${session.id}/apply?target=rename`, { method: 'POST', body: json({ findingId: 'f1' }) });
    assert.equal(response.status, 200);
    const body = await response.json();
    // The heading changed, so the section is a different one now: the answer itself says the session is stale.
    assert.equal(body.stale, true);
    assert.equal(body.session.id, session.id);
    assert.match(body.markdown, /^# Renamed/);
  } finally {
    await new Promise(resolve => server.close(resolve)); await new Promise(resolve => hermes.close(resolve)); await rm(tmp, { recursive: true, force: true });
    if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = oldUrl;
    if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = oldKey;
  }
});

test('apply takes the writer\'s edited text: it goes into the draft, is recorded only when it differs, and a bad text is refused', async () => {
  const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
  let input = '';
  const quotes = [['Alpha wording.', 'Alpha, clearer.'], ['Beta wording.', 'Beta, clearer.'], ['Gamma wording.', 'Gamma, clearer.']];
  const agentServer = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    if (req.method === 'POST' && req.url === '/v1/runs') { input = JSON.parse(Buffer.concat(chunks).toString()).input; res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: 'edit-run', status: 'queued' })); return; }
    if (req.method === 'GET' && req.url === '/v1/runs/edit-run') {
      const sectionId = input.match(/section_id=(s-[a-f0-9]+)/)[1], sectionSha = input.match(/section_sha=([a-f0-9]{64})/)[1];
      const finding = (n, quote, proposal) => ({ finding_id: `f${n}`, section_id: sectionId, base_revision: sectionSha, anchor: { quote, occurrence: 1 }, category: 'auto', rationale: `理由 ${n}`, proposal, decision_required: false, source_refs: [] });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(json({ run_id: 'edit-run', status: 'completed', output: json({ findings: quotes.map(([quote, proposal], index) => finding(index + 1, quote, proposal)) }) })); return;
    }
    res.writeHead(404); res.end();
  });
  const agentPort = await getFreePort(agentServer);
  process.env.BRAGI_HERMES_API_URL = `http://127.0.0.1:${agentPort}`; process.env.BRAGI_HERMES_API_KEY = FAKE_KEY;
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-review-edit-')); const run = path.join(tmp, 'run'); await cp(fixture, run, { recursive: true });
  const listing = JSON.parse(await readFile(path.join(run, 'editor-targets.json'), 'utf8'));
  listing.targets = [{ id: 'edit', title: 'Edit', medium: 'Synthetic', version: 'test', source: '05_final/edit.md' }];
  await writeFile(path.join(run, 'editor-targets.json'), json(listing));
  await writeFile(path.join(run, '05_final/edit.md'), '# Edit\n\nAlpha wording. Beta wording. Gamma wording.\n');
  const server = await createEditorServer({ run, port: 0 }); const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  const apply = (id, body) => api(`/api/reviews/${id}/apply?target=edit`, { method: 'POST', body: json(body) });
  try {
    const draft = await (await api('/api/drafts/edit')).json();
    const section = reviewSections(draft.state.markdown)[0];
    const session = await (await api('/api/reviews/start?target=edit', { method: 'POST', body: json({ sectionId: section.section_id, baseRevision: draft.revision }) })).json();
    await api(`/api/reviews/${session.id}?target=edit`);
    // An empty string deletes the quote. Whitespace alone is invalid.
    for (const text of [42, null, '   \n', 'x'.repeat(4001), ['Alpha']]) {
      const refused = await apply(session.id, { findingId: 'f1', text });
      assert.equal(refused.status, 400, JSON.stringify(text));
    }
    assert.equal((await (await api('/api/drafts/edit')).json()).state.markdown, '# Edit\n\nAlpha wording. Beta wording. Gamma wording.\n');
    const edited = await apply(session.id, { findingId: 'f1', text: 'Alpha, in my own words.' });
    assert.equal(edited.status, 200);
    assert.equal((await edited.json()).markdown, '# Edit\n\nAlpha, in my own words. Beta wording. Gamma wording.\n');
    // The same text as the proposal is an ordinary accept: nothing extra is recorded.
    assert.equal((await apply(session.id, { findingId: 'f2', text: 'Beta, clearer.' })).status, 200);
    assert.equal((await apply(session.id, { findingId: 'f3', text: '' })).status, 200);
    const saved = await (await api('/api/drafts/edit')).json();
    assert.equal(saved.state.markdown, '# Edit\n\nAlpha, in my own words. Beta, clearer.\n');
    const record = JSON.parse(await readFile(path.join(run, '05_final/editor/edit/reviews', `${session.id}.json`), 'utf8'));
    assert.deepEqual(record.decisions.map(item => [item.findingId, item.action, item.text ?? null]), [['f1', 'applied', 'Alpha, in my own words.'], ['f2', 'applied', null], ['f3', 'applied', '']]);
    assert.equal('text' in record.decisions[1], false);
  } finally {
    await new Promise(resolve => server.close(resolve)); await new Promise(resolve => agentServer.close(resolve)); await rm(tmp, { recursive: true, force: true });
    if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = oldUrl;
    if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = oldKey;
  }
});
