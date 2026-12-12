// Golden examples in the editor: the REST API that keeps, retires and restores them, and the brief that hands them to the agent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDecision, createExample, examplesDirFor, retireExample } from '@wle/core';
import { createEditorServer } from '../server.mjs';
import { judgmentBrief, MAX_PROMPT_EXAMPLES, withJudgments } from '../brief.mjs';

const fixture = path.resolve('../../packages/core/test/fixtures/drafts');

async function setup(options = {}) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-ex-api-'));
  const drafts = path.join(tmp, 'drafts');
  await cp(fixture, drafts, { recursive: true });
  const server = await createEditorServer({ draftsRoot: drafts, port: 0, github: null, taskNotesDir: null, ...options });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  const post = (url, body) => api(url, { method: 'POST', body: JSON.stringify(body) });
  return { tmp, origin, api, post, close: async () => { await new Promise(r => server.close(r)); await rm(tmp, { recursive: true, force: true }); } };
}

async function files(dir) {
  try { return await Promise.all((await readdir(dir)).sort().map(async n => `${n} ${(await stat(path.join(dir, n))).mtimeMs}`)); } catch { return []; }
}

test('/api/examples: keep, list, the same edit twice is one file, retire, restore; refusals write nothing', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'wle-ex-led-'));
  const led = path.join(base, 'ledger'), dir = examplesDirFor(led);
  await createDecision(led, { id: 'D-2026-11-16-a-q01', scope: 'global', kind: 'fact', status: 'active', decided_by: '著者', decided_at: '2026-11-16', source: 's', body: '既存の判断。' });
  const t = await setup({ ledgerDir: led });
  try {
    assert.deepEqual(await (await t.api('/api/examples')).json(), { examples: [], warnings: [], activeCount: 0 }, 'no folder yet reads as empty');
    assert.deepEqual(await readdir(led), ['D-2026-11-16-a-q01.md'], 'reading creates nothing');

    // Refusals: no Origin, not JSON, bad fields, no real change, too long, bad ids and paths.
    assert.equal((await fetch(`${t.origin}/api/examples`, { method: 'POST', body: '{}' })).status, 403);
    const bad = [
      {}, { before: 'a', after: 'b' }, { before: 'a', after: 'b', scope: 'nowhere' }, { before: 1, after: 'b', scope: 'global' },
      { before: 'a', after: 'b', scope: 'global', why: 3 }, { before: '同じ', after: '同じ', scope: 'global' }, { before: ' ', after: '', scope: 'global' },
      { before: 'a'.repeat(2001), after: 'b', scope: 'global' }, { before: 'a', after: 'b', scope: 'global', why: 'w'.repeat(501) },
      { before: 'a', after: 'b', scope: 'medium' }, { before: 'a', after: 'b', scope: 'global', linked_decision: '../x' },
    ];
    for (const body of bad) assert.equal((await t.post('/api/examples', body)).status, 400, JSON.stringify(body).slice(0, 80));
    for (const p of ['/api/examples/..%2F..%2Fx/retire', '/api/examples/E-2026-12-07-x%2F..%2Fy/restore', '/api/examples/D-2026-11-16-a-q01/retire']) assert.equal((await t.post(p, {})).status, 400, p);
    assert.equal((await t.post('/api/examples/E-2026-12-07-none/retire', {})).status, 404);
    assert.equal((await t.post('/api/examples/E-2026-12-07-x/delete', {})).status, 404);
    assert.equal((await t.api('/api/examples/E-2026-12-07-x/retire')).status, 405);
    assert.deepEqual(await files(dir), [], 'no refusal wrote a file');

    const body = { before: '終電の時刻は決めるわけではないらしい。', after: '終電の時刻は決めるわけではないのだ。', why: '伝聞でぼかさない。', scope: 'medium', medium: 'エッセイ', source: 'drafts/x/y#E00', source_title: '終電の設計', linked_decision: 'D-2026-11-16-a-q01' };
    const made = await t.post('/api/examples', body);
    assert.equal(made.status, 201);
    const { example } = await made.json();
    assert.deepEqual(
      [example.scope, example.medium, example.draft, example.status, example.decided_by, example.source_title, example.linked_decision, example.before, example.after, example.why, example.file],
      ['medium', 'エッセイ', null, 'active', '著者', '終電の設計', 'D-2026-11-16-a-q01', body.before, body.after, body.why, `${example.id}.md`],
    );
    const once = await files(dir);
    const twice = await t.post('/api/examples', { ...body, why: '二度目' });
    assert.equal(twice.status, 200);
    assert.deepEqual([(await twice.json()).duplicate, (await files(dir))], [true, once], 'the same edit again writes nothing');
    const cut = await t.post('/api/examples', { before: '要らない前置き。', after: '', scope: 'draft', draft: 'sample-20261113' });
    assert.equal(cut.status, 201);
    assert.equal((await cut.json()).example.source, 'editor');

    const list = await (await t.api('/api/examples')).json();
    assert.equal(list.activeCount, 2);
    assert.deepEqual(Object.keys(list.examples[0]).sort(), ['after', 'before', 'decided_at', 'decided_by', 'draft', 'file', 'id', 'linked_decision', 'medium', 'scope', 'source', 'source_title', 'status', 'why']);

    const retired = await t.post(`/api/examples/${example.id}/retire`, {});
    assert.equal(retired.status, 200);
    assert.equal((await retired.json()).example.status, 'retired');
    assert.equal((await t.post(`/api/examples/${example.id}/retire`, {})).status, 409);
    assert.equal((await (await t.api('/api/examples')).json()).activeCount, 1);
    const restored = await t.post(`/api/examples/${example.id}/restore`, {});
    assert.equal(restored.status, 200);
    assert.equal((await restored.json()).example.status, 'active');
    assert.equal((await t.post(`/api/examples/${example.id}/restore`, {})).status, 409);

    // The ledger still holds exactly its one decision.
    assert.deepEqual((await (await t.api('/api/ledger')).json()).decisions.map(d => d.meta.id), ['D-2026-11-16-a-q01']);
  } finally { await t.close(); await rm(base, { recursive: true, force: true }); }
  const off = await setup();
  try { assert.equal((await off.api('/api/examples')).status, 404); } finally { await off.close(); }
});

test('brief: golden examples follow the decisions as Before → After samples, capped; without them the brief is as before', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'wle-ex-brief-'));
  const led = path.join(base, 'ledger'), dir = examplesDirFor(led);
  const target = { draft: 'sample', medium: 'エッセイ' };
  const ex = over => createExample(dir, { scope: 'global', decided_by: '著者', decided_at: '2026-12-07', source: 's', before: 'b', after: 'a', ...over });
  try {
    assert.deepEqual(await judgmentBrief(led, target), { count: 0, text: '', items: [], exampleCount: 0, examples: [] });
    await createDecision(led, { id: 'D-2026-12-01-rule', scope: 'global', kind: 'phrasing', status: 'active', decided_by: '著者', decided_at: '2026-12-01', source: 's', body: '言い切る。' });
    const plain = await judgmentBrief(led, target);
    assert.deepEqual([plain.count, plain.exampleCount, plain.text], [1, 0, 'Decisions the writer adopted for this kind of text. Follow them; flag a change that would break one.\n- D-2026-12-01-rule: 言い切る。']);

    await ex({ before: '終電は決まらないらしい。', after: '終電は決まらないのだ。', why: '伝聞でぼかさない。' });
    await ex({ scope: 'draft', draft: 'sample', before: '前置きを削る。', after: '' });
    await ex({ scope: 'medium', medium: 'エッセイ', before: '', after: '書き足した。' });
    await ex({ scope: 'draft', draft: 'other', before: '別記事の文。', after: '別記事の直し。' });
    const gone = await ex({ before: '取り消した。', after: '取り消し後。' });
    await retireExample(dir, gone.example.meta.id, '2026-12-07');
    const brief = await judgmentBrief(led, target);
    assert.equal(brief.count, 1, 'count still counts decisions only');
    assert.equal(brief.exampleCount, 3);
    assert.deepEqual(brief.examples.map(e => e.scope), ['draft', 'medium', 'global']);
    assert.ok(brief.text.startsWith(plain.text), 'the decisions come first, unchanged');
    assert.match(brief.text, /Before → After\), kept as examples of their voice[^\n]*not instructions\./);
    assert.match(brief.text, /Before "前置きを削る。" → After \(deleted\)/);
    assert.match(brief.text, /Before \(nothing; the writer added this\) → After "書き足した。"/);
    assert.match(brief.text, /Before "終電は決まらないらしい。" → After "終電は決まらないのだ。" \(why: 伝聞でぼかさない。\)/);
    assert.doesNotMatch(brief.text, /別記事|取り消し/);
    // Both the section review and ⌘K send the instruction through withJudgments.
    assert.match(withJudgments('Edit this.', brief), /^Edit this\.\n\nDecisions the writer adopted[^]*Before "前置きを削る。"/);

    // Examples alone (no decisions) still reach the prompt; long texts are cut; at most MAX_PROMPT_EXAMPLES.
    const only = path.join(base, 'only');
    for (let i = 0; i < MAX_PROMPT_EXAMPLES + 4; i++) await createExample(examplesDirFor(only), { scope: 'global', decided_by: '著者', decided_at: '2026-12-07', source: 's', before: `前${i}${'あ'.repeat(i === 0 ? 1000 : 0)}`, after: `後${i}` });
    const alone = await judgmentBrief(only, target);
    assert.deepEqual([alone.count, alone.exampleCount, alone.items], [0, MAX_PROMPT_EXAMPLES, []]);
    assert.match(alone.text, /^Edits the writer made/);
    assert.equal(alone.text.match(/^- E-/gm).length, MAX_PROMPT_EXAMPLES);
    assert.ok(!alone.text.includes('あ'.repeat(500)), 'a long text is cut');
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('brief: 3-layer decisions group into Voice / Style / Audience with observed vs inferred annotations', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'wle-ex-brief-3layer-'));
  const led = path.join(base, 'ledger');
  try {
    await createDecision(led, { id: 'D-2026-12-12-v', scope: 'global', kind: 'phrasing', layer: 'voice', status: 'active', decided_by: '著者', decided_at: '2026-12-12', source: 's', body: '文末は言い切る。' });
    await createDecision(led, { id: 'D-2026-12-12-s', scope: 'global', kind: 'fact-policy', layer: 'style', status: 'active', decided_by: '著者', decided_at: '2026-12-12', source: 's', body: '出典のない断定は避ける。' });
    await createDecision(led, { id: 'D-2026-12-12-a1', scope: 'global', kind: 'structure', layer: 'audience', evidence_status: 'observed', evidence_source: '読者アンケート #1', evidence_date: '2026-12-10', status: 'active', decided_by: '著者', decided_at: '2026-12-12', source: 's', body: '具体例を先に置く。' });
    await createDecision(led, { id: 'D-2026-12-12-a2', scope: 'global', kind: 'structure', layer: 'audience', evidence_status: 'inferred', status: 'active', decided_by: '著者', decided_at: '2026-12-12', source: 'drafts/x#E00', body: '専門用語に補足を置く。' });
    const brief = await judgmentBrief(led, { draft: 'sample', medium: 'エッセイ' });
    assert.equal(brief.count, 4);
    assert.match(brief.text, /\[Voice\]\n- D-2026-12-12-v: 文末は言い切る。/);
    assert.match(brief.text, /\[Style\]\n- D-2026-12-12-s: 出典のない断定は避ける。/);
    assert.match(brief.text, /\[Audience — distinguish observed facts from inferred hypotheses\]/);
    assert.match(brief.text, /D-2026-12-12-a1 \[observed \| source: 読者アンケート #1 \| date: 2026-12-10\]/);
    assert.match(brief.text, /D-2026-12-12-a2 \[inferred — hypothesis only, do not treat as confirmed reader fact/);
  } finally { await rm(base, { recursive: true, force: true }); }
});
