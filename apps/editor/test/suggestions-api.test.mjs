import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEditorServer } from '../server.mjs';

const fixture = fileURLToPath(new URL('./fixtures/run', import.meta.url));
const json = value => JSON.stringify(value);

test('draft save carries suggestions and a revision conflict writes neither file', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-suggestion-api-'));
  const run = path.join(tmp, 'run');
  await cp(fixture, run, { recursive: true });
  const server = await createEditorServer({ run, port: 0 });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  try {
    const draft = await (await api('/api/drafts/kawazoi')).json();
    assert.deepEqual(draft.suggestions, []);
    const suggestions = [{ id: 'suggestion-1', quote: 'unique quote', replacement: 'new wording', status: 'pending' }];
    const state = { ...draft.state, markdown: `${draft.state.markdown}\\nChanged` };
    const saved = await api('/api/drafts/kawazoi', { method: 'PUT', body: json({ state, suggestions, baseRevision: draft.revision }) });
    assert.equal(saved.status, 200);
    const restored = await (await api('/api/drafts/kawazoi')).json();
    assert.deepEqual(restored.state, state);
    assert.deepEqual(restored.suggestions, suggestions);
    const files = path.join(run, '05_final/editor/kawazoi');
    const before = await Promise.all(['nat-final.md', 'suggestions.json'].map(file => readFile(path.join(files, file))));
    const stale = await api('/api/drafts/kawazoi', { method: 'PUT', body: json({ state: { ...state, markdown: 'stale' }, suggestions: [], baseRevision: draft.revision }) });
    assert.equal(stale.status, 409);
    assert.deepEqual(await Promise.all(['nat-final.md', 'suggestions.json'].map(file => readFile(path.join(files, file)))), before);
    assert.equal((await api('/api/suggestions/kawazoi')).status, 404);
    const accepted = await api('/api/drafts/kawazoi', { method: 'PUT', body: json({ state, baseRevision: restored.revision, suggestions: [{ ...suggestions[0], origin: 'review', session_id: '0123456789abcdef0123456789abcdef', finding_id: 'finding-1', status: 'accepted' }] }) });
    assert.equal(accepted.status, 200);
    const afterAccepted = await (await api('/api/drafts/kawazoi')).json();
    assert.equal(afterAccepted.suggestions[0].status, 'accepted');
    assert.equal((await api('/api/drafts/kawazoi', { method: 'PUT', body: json({ state, baseRevision: afterAccepted.revision, suggestions: [{ ...suggestions[0], status: 'discarded' }] }) })).status, 400);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});
