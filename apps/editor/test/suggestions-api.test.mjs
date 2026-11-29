import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEditorServer } from '../server.mjs';

const fixture = fileURLToPath(new URL('./fixtures/run', import.meta.url));
const json = value => JSON.stringify(value);

test('suggestion sidecar round-trips separately from the markdown draft', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-suggestion-api-'));
  const run = path.join(tmp, 'run');
  await cp(fixture, run, { recursive: true });
  const server = await createEditorServer({ run, port: 0 });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  try {
    const draft = await (await api('/api/drafts/kawazoi')).json();
    assert.deepEqual(await (await api('/api/suggestions/kawazoi')).json(), []);
    const suggestions = [{ id: 'suggestion-1', quote: 'unique quote', replacement: 'new wording', status: 'pending' }];
    assert.equal((await api('/api/suggestions/kawazoi', { method: 'PUT', body: json(suggestions) })).status, 200);
    assert.deepEqual(await (await api('/api/suggestions/kawazoi')).json(), suggestions);
    assert.deepEqual((await (await api('/api/drafts/kawazoi')).json()).state, draft.state);
    assert.deepEqual(JSON.parse(await readFile(path.join(run, '05_final/editor/kawazoi/suggestions.json'), 'utf8')), suggestions);
    assert.equal((await api('/api/suggestions/%E0%A4%A')).status, 400);
    assert.equal((await api('/api/suggestions/kawazoi', { method: 'PUT', body: json([{ ...suggestions[0], status: 'accepted' }]) })).status, 400);
    assert.equal((await api('/api/suggestions/kawazoi', { method: 'PUT', body: json([{ ...suggestions[0], id: '' }]) })).status, 400);
    assert.equal((await api('/api/suggestions/kawazoi', { method: 'PUT', body: json([suggestions[0], suggestions[0]]) })).status, 400);
    assert.equal((await api('/api/suggestions/kawazoi', { method: 'PUT', body: json([{ ...suggestions[0], quote: '' }]) })).status, 400);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});
