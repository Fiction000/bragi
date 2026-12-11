import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../server.mjs';
import { slugFor } from '../plain.mjs';
import { openWorkspaceStore, readProposalState, seedProposals } from './store-proposal-seed.mjs';

const runKey = rel => Buffer.from(rel, 'utf8').toString('base64url');
const sha256 = data => createHash('sha256').update(data).digest('hex');
const ARTICLE = '# Title\n\nThe quick brown fox jumps.\n\nA second paragraph waits here.\n\nThe last line stays put.\n';

async function setup(t) {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-pr2b2-')));
  const root = path.join(tmp, 'vault');
  const storeDir = path.join(tmp, 'state');
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, 'post.md'), ARTICLE);
  const server = await createEditorServer({
    draftsRoot: path.join(root, '.bragi', 'runs'), ledgerDir: path.join(root, '.bragi', 'ledger'),
    plainRoot: root, scope: null, storeDir, port: 0, github: null, taskNotesDir: null, distill: null,
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body !== undefined ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  const json = (url, method, body) => api(url, { method, body: JSON.stringify(body) });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const base = `/r/${runKey(`${slugFor('post.md')}/v1`)}`;
  const editorDir = path.join(root, '.bragi', 'runs', slugFor('post.md'), 'v1', '05_final', 'editor', 'text');
  await api('/api/dashboard');
  return { root, storeDir, api, json, base, editorDir };
}

const fileSuggestion = { id: 'file-1', origin: 'inline', quote: 'last line', replacement: 'final line', rationale: '', author: 'ask', status: 'pending', created_at: '2026-12-11T00:00:00.000Z' };

test('pending SQLite text_patch proposals join GET suggestions once, beside suggestions.json, and never reach suggestions.json', async t => {
  const { root, storeDir, api, json, base, editorDir } = await setup(t);
  const { ids: [quick] } = await seedProposals({ root, storeDir, rel: 'post.md', patches: [{ expected_before: 'quick brown', replacement: 'swift red', category: 'style', rationale: 'Livelier.' }] });

  const first = await (await api(`${base}/api/drafts/text`)).json();
  const merged = first.suggestions.find(item => item.id === quick);
  assert.ok(merged, 'the pending store proposal is listed');
  assert.equal(merged.source, 'store_proposal');
  assert.equal(merged.status, 'pending');
  assert.equal(merged.quote, 'quick brown');
  assert.equal(merged.replacement, 'swift red');
  assert.equal(merged.rationale, 'Livelier.');
  assert.equal(merged.category, 'style');
  assert.equal(merged.author_agent, 'review-agent');

  // The editor saves the list it shows: the file one is kept, the store one is filtered out of suggestions.json.
  const put = await json(`${base}/api/drafts/text`, 'PUT', { state: first.state, baseRevision: first.revision, suggestions: [fileSuggestion, merged] });
  assert.equal(put.status, 200);
  const onDisk = JSON.parse(await readFile(path.join(editorDir, 'suggestions.json'), 'utf8'));
  assert.deepEqual(onDisk.map(item => item.id), ['file-1']);

  // A suggestions.json entry with the same id as a store proposal is shown once.
  await writeFile(path.join(editorDir, 'suggestions.json'), JSON.stringify([fileSuggestion, { ...fileSuggestion, id: quick, quote: 'quick brown', replacement: 'swift red' }], null, 2) + '\n');
  const again = await (await api(`${base}/api/drafts/text`)).json();
  assert.deepEqual(again.suggestions.map(item => item.id).sort(), ['file-1', quick].sort());
});

test('accepting and rejecting a store proposal through PUT resolves it in SQLite with an edit event and an outbox event, without touching suggestions.json', async t => {
  const { root, storeDir, api, json, base, editorDir } = await setup(t);
  const { ids: [quick, second] } = await seedProposals({ root, storeDir, rel: 'post.md', patches: [
    { expected_before: 'quick brown', replacement: 'swift red' },
    { expected_before: 'second paragraph', replacement: 'middle paragraph' },
  ] });
  const draft = await (await api(`${base}/api/drafts/text`)).json();
  const item = id => draft.suggestions.find(s => s.id === id);

  // Accept: the editor already put the words in; the decision rides along with the save.
  const acceptedBody = draft.state.markdown.replace('quick brown', 'swift red');
  const put = await json(`${base}/api/drafts/text`, 'PUT', { state: { markdown: acceptedBody, notes: [] }, baseRevision: draft.revision, suggestions: [{ ...item(quick), status: 'accepted' }, item(second)] });
  assert.equal(put.status, 200);
  const putBody = await put.json();
  assert.deepEqual(putBody.proposals, [{ id: quick, decision: 'accepted', resolved: true }]);
  assert.deepEqual(JSON.parse(await readFile(path.join(editorDir, 'suggestions.json'), 'utf8')), []);

  let rows = await readProposalState({ root, storeDir });
  const acceptedRow = rows.proposals.find(r => r.proposal_id === quick);
  assert.equal(acceptedRow.status, 'accepted');
  assert.equal(acceptedRow.resolved_by, 'author');
  assert.ok(acceptedRow.resolved_at);
  assert.equal(acceptedRow.applied_hash, sha256(acceptedBody));
  assert.equal(rows.proposals.find(r => r.proposal_id === second).status, 'pending');
  const acceptEvents = rows.events.filter(e => e.kind === 'accept_patch');
  assert.equal(acceptEvents.length, 1);
  assert.equal(acceptEvents[0].proposal_id, quick);
  assert.equal(acceptEvents[0].after_hash, sha256(acceptedBody));
  assert.equal(rows.events.filter(e => e.kind === 'save').length, 0, 'the accepted change is logged once, as accept_patch');
  const acceptedOutbox = rows.outbox.filter(e => e.event_type === 'proposal.accepted');
  assert.equal(acceptedOutbox.length, 1);
  assert.equal(acceptedOutbox[0].idempotency_key, `proposal:${quick}:accepted`);
  assert.equal(acceptedOutbox[0].payload.data.proposal_id, quick);
  assert.equal(acceptedOutbox[0].payload.actor, 'author');
  assert.doesNotMatch(acceptedOutbox[0].payload_json, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'no local path in the webhook payload');

  // The accepted one is gone from the list; reject the other.
  const after = await (await api(`${base}/api/drafts/text`)).json();
  assert.deepEqual(after.suggestions.map(s => s.id), [second]);
  const reject = await json(`${base}/api/drafts/text`, 'PUT', { state: after.state, baseRevision: after.revision, suggestions: [{ ...after.suggestions[0], status: 'rejected' }] });
  assert.equal(reject.status, 200);
  assert.deepEqual((await reject.json()).proposals, [{ id: second, decision: 'rejected', resolved: true }]);
  rows = await readProposalState({ root, storeDir });
  assert.equal(rows.proposals.find(r => r.proposal_id === second).status, 'rejected');
  assert.equal(rows.events.filter(e => e.kind === 'reject_patch' && e.proposal_id === second).length, 1);
  assert.equal(rows.outbox.filter(e => e.event_type === 'proposal.rejected' && e.idempotency_key === `proposal:${second}:rejected`).length, 1);
  assert.deepEqual(JSON.parse(await readFile(path.join(editorDir, 'suggestions.json'), 'utf8')), []);
  assert.deepEqual((await (await api(`${base}/api/drafts/text`)).json()).suggestions, []);

  // Sending a decision for an already resolved proposal saves the text but resolves nothing again.
  const latest = await (await api(`${base}/api/drafts/text`)).json();
  const replay = await json(`${base}/api/drafts/text`, 'PUT', { state: latest.state, baseRevision: latest.revision, suggestions: [{ ...item(quick), status: 'rejected' }] });
  assert.equal(replay.status, 200);
  const replayBody = await replay.json();
  assert.equal(replayBody.proposals[0].resolved, false);
  assert.equal(replayBody.proposals[0].status, 409);
  rows = await readProposalState({ root, storeDir });
  assert.equal(rows.proposals.find(r => r.proposal_id === quick).status, 'accepted');
  assert.equal(rows.events.filter(e => e.proposal_id === quick).length, 1);
});

test('POST /proposals/:id/resolve applies or drops a store proposal, enforces baseRevision, and refuses to resolve twice', async t => {
  const { root, storeDir, api, json, base } = await setup(t);
  const { ids: [quick, second] } = await seedProposals({ root, storeDir, rel: 'post.md', patches: [
    { expected_before: 'quick brown', replacement: 'swift red' },
    { expected_before: 'second paragraph', replacement: 'middle paragraph' },
  ] });
  const draft = await (await api(`${base}/api/drafts/text`)).json();
  const resolveUrl = id => `${base}/api/drafts/text/proposals/${encodeURIComponent(id)}/resolve`;

  assert.equal((await json(resolveUrl(quick), 'POST', { decision: 'maybe', baseRevision: draft.revision })).status, 400);
  assert.equal((await json(resolveUrl(quick), 'POST', { decision: 'accepted' })).status, 400);
  assert.equal((await api(resolveUrl(quick))).status, 405);
  const stale = await json(resolveUrl(quick), 'POST', { decision: 'accepted', baseRevision: 'stale' });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).revision, draft.revision);
  assert.equal((await json(resolveUrl('tp_unknown'), 'POST', { decision: 'accepted', baseRevision: draft.revision })).status, 409);

  const accept = await json(resolveUrl(quick), 'POST', { decision: 'accepted', baseRevision: draft.revision });
  assert.equal(accept.status, 200);
  const accepted = await accept.json();
  assert.equal(accepted.resolved, true);
  assert.equal(accepted.decision, 'accepted');
  const now = await (await api(`${base}/api/drafts/text`)).json();
  assert.equal(now.state.markdown, ARTICLE.replace('quick brown', 'swift red'));
  assert.equal(now.revision, accepted.revision);
  assert.deepEqual(now.suggestions.map(s => s.id), [second]);

  // Once resolved, never again: whatever the decision.
  assert.equal((await json(resolveUrl(quick), 'POST', { decision: 'rejected', baseRevision: now.revision })).status, 409);

  const reject = await json(resolveUrl(second), 'POST', { decision: 'rejected', baseRevision: now.revision, reason: 'Keep my words.' });
  assert.equal(reject.status, 200);
  assert.equal((await reject.json()).revision, now.revision, 'a rejection leaves the text as it was');
  const rows = await readProposalState({ root, storeDir });
  assert.deepEqual(rows.proposals.map(r => [r.proposal_id, r.status]), [[quick, 'accepted'], [second, 'rejected']]);
  assert.deepEqual(rows.events.map(e => [e.kind, e.proposal_id]), [['accept_patch', quick], ['reject_patch', second]]);
  assert.deepEqual(rows.outbox.map(e => e.event_type), ['proposal.accepted', 'proposal.rejected']);
  assert.equal(rows.outbox[1].payload.data.reason, 'Keep my words.');
});

test('a PUT whose accepted proposal cannot be resolved (409 or 503) still logs the writer\'s edit as a save', async t => {
  const { root, storeDir, api, json, base } = await setup(t);
  const { ids: [quick, second] } = await seedProposals({ root, storeDir, rel: 'post.md', patches: [
    { expected_before: 'quick brown', replacement: 'swift red' },
    { expected_before: 'second paragraph', replacement: 'middle paragraph' },
  ] });
  const draft = await (await api(`${base}/api/drafts/text`)).json();
  const item = id => draft.suggestions.find(s => s.id === id);
  const saves = async () => (await readProposalState({ root, storeDir })).events.filter(e => e.kind === 'save');

  // 409: the proposal was resolved elsewhere first. The body still changed, and that edit must be in the log.
  const resolveUrl = `${base}/api/drafts/text/proposals/${encodeURIComponent(quick)}/resolve`;
  assert.equal((await json(resolveUrl, 'POST', { decision: 'rejected', baseRevision: draft.revision })).status, 200);
  const edited = draft.state.markdown.replace('The last line', 'The final line');
  const conflictPut = await json(`${base}/api/drafts/text`, 'PUT', { state: { markdown: edited, notes: [] }, baseRevision: draft.revision, suggestions: [{ ...item(quick), status: 'accepted' }, item(second)] });
  assert.equal(conflictPut.status, 200);
  assert.equal((await conflictPut.json()).proposals[0].status, 409);
  let events = await saves();
  assert.equal(events.length, 1, 'the edit is logged even though its proposal was not resolved');
  assert.equal(events[0].after_hash, sha256(edited));

  // 503: the store cannot take the resolution (its outbox is gone). The proposal stays pending; the save is logged.
  const store = openWorkspaceStore(await realpath(root), storeDir);
  store.db.exec('DROP TABLE state.webhook_outbox');
  store.close();
  const now = await (await api(`${base}/api/drafts/text`)).json();
  const accepted = now.state.markdown.replace('second paragraph', 'middle paragraph');
  const failingPut = await json(`${base}/api/drafts/text`, 'PUT', { state: { markdown: accepted, notes: [] }, baseRevision: now.revision, suggestions: [{ ...now.suggestions.find(s => s.id === second), status: 'accepted' }] });
  assert.equal(failingPut.status, 200);
  assert.deepEqual((await failingPut.json()).proposals.map(p => [p.id, p.resolved, p.status]), [[second, false, 503]]);
  events = await saves();
  assert.equal(events.length, 2);
  assert.equal(events[1].after_hash, sha256(accepted));
  assert.equal((await readProposalState({ root, storeDir })).proposals.find(r => r.proposal_id === second).status, 'pending');
});

test('POST /proposals/:id/resolve: a malformed id is 400, and a store that cannot be read is 503, not "not pending"', async t => {
  const { root, storeDir, api, json, base } = await setup(t);
  const { ids: [quick] } = await seedProposals({ root, storeDir, rel: 'post.md', patches: [{ expected_before: 'quick brown', replacement: 'swift red' }] });
  const draft = await (await api(`${base}/api/drafts/text`)).json();

  const malformed = await json(`${base}/api/drafts/text/proposals/%E0%A4%A/resolve`, 'POST', { decision: 'accepted', baseRevision: draft.revision });
  assert.equal(malformed.status, 400);

  // The proposals table cannot be read: a passing store failure, so the client keeps the decision and may try again.
  const store = openWorkspaceStore(await realpath(root), storeDir);
  store.db.exec('ALTER TABLE state.proposals RENAME TO proposals_away');
  store.close();
  const unreadable = await json(`${base}/api/drafts/text/proposals/${encodeURIComponent(quick)}/resolve`, 'POST', { decision: 'rejected', baseRevision: draft.revision });
  assert.equal(unreadable.status, 503);
  const back = openWorkspaceStore(await realpath(root), storeDir);
  back.db.exec('ALTER TABLE state.proposals_away RENAME TO proposals');
  back.close();
  assert.equal((await json(`${base}/api/drafts/text/proposals/${encodeURIComponent(quick)}/resolve`, 'POST', { decision: 'rejected', baseRevision: draft.revision })).status, 200);
});

test('without a sidecar store, suggestions.json behaves as before and the resolve endpoint is not there', async t => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-pr2b2-nostore-')));
  const root = path.join(tmp, 'vault');
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, 'post.md'), ARTICLE);
  const server = await createEditorServer({ draftsRoot: path.join(root, '.bragi', 'runs'), ledgerDir: path.join(root, '.bragi', 'ledger'), plainRoot: root, scope: null, port: 0, github: null, taskNotesDir: null, distill: null });
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await rm(tmp, { recursive: true, force: true }); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const base = `${origin}/r/${runKey(`${slugFor('post.md')}/v1`)}`;
  await fetch(`${origin}/api/dashboard`);
  const draft = await (await fetch(`${base}/api/drafts/text`)).json();
  const put = body => fetch(`${base}/api/drafts/text`, { method: 'PUT', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) });
  const saved = await put({ state: draft.state, baseRevision: draft.revision, suggestions: [fileSuggestion] });
  assert.equal(saved.status, 200);
  const { revision } = await saved.json();
  assert.deepEqual((await (await fetch(`${base}/api/drafts/text`)).json()).suggestions.map(s => s.id), ['file-1']);
  assert.equal((await put({ state: draft.state, baseRevision: draft.revision, suggestions: [] })).status, 409, 'the CAS still holds');
  assert.equal((await put({ state: draft.state, baseRevision: revision, suggestions: [{ ...fileSuggestion, status: 'accepted' }] })).status, 400, 'accepted is not a suggestions.json status');
  const resolve = await fetch(`${base}/api/drafts/text/proposals/x/resolve`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ decision: 'accepted', baseRevision: revision }) });
  assert.equal(resolve.status, 404);
});
