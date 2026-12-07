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
    assert.equal((await api('/api/drafts/kawazoi', { method: 'PUT', body: json({ state, baseRevision: restored.revision, suggestions: [{ ...suggestions[0], status: 'accepted' }] }) })).status, 400);
    // An opened proposal the writer typed in travels as `adopted` with its words in `current`; the shape is checked.
    for (const bad of [{ status: 'adopted' }, { status: 'adopted', current: '' }, { status: 'adopted', current: 3 }, { status: 'pending', current: 'stray' }, { status: 'invalid', current: 'stray' }]) {
      assert.equal((await api('/api/drafts/kawazoi', { method: 'PUT', body: json({ state, baseRevision: restored.revision, suggestions: [{ ...suggestions[0], ...bad }] }) })).status, 400, JSON.stringify(bad));
    }
    const adopted = [{ ...suggestions[0], status: 'adopted', current: 'my own wording' }, { id: 'legacy-invalid', quote: 'gone', replacement: 'x', status: 'invalid' }];
    const edited = { ...state, markdown: `${state.markdown}\nmy own wording` };
    assert.equal((await api('/api/drafts/kawazoi', { method: 'PUT', body: json({ state: edited, suggestions: adopted, baseRevision: restored.revision }) })).status, 200);
    const reopened = await (await api('/api/drafts/kawazoi')).json();
    assert.deepEqual(reopened.suggestions, adopted);
    assert.deepEqual(JSON.parse(await readFile(path.join(files, 'suggestions.json'), 'utf8')), adopted);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});
