// Tests for mtime-cached judgmentBrief, revision-keyed server context cache,
// client selection lookahead invalidation, and zero-LLM-call /prefetch routes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDecision, createExample, examplesDirFor, loadExamples, loadLedger, retireDecision } from '@wle/core';
import { clearBriefCache, createBriefCache, judgmentBrief } from '../brief.mjs';
import { createContextCache } from '../context-cache.mjs';
import { articleWindow } from '../ask.mjs';
import { createEditorServer } from '../server.mjs';
import { createLookaheadController } from '../src/prefetch.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, 'fixtures/run');
const json = value => JSON.stringify(value);
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const ENV_KEYS = ['BRAGI_AGENT', 'BRAGI_HERMES_API_URL', 'BRAGI_HERMES_API_KEY', 'BRAGI_ANTHROPIC_API_KEY', 'BRAGI_ANTHROPIC_BASE_URL', 'BRAGI_AGENT_MODEL'];

test('judgmentBrief mtime cache hits on unchanged files and invalidates immediately on ledger or example mutations', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-brief-cache-'));
  try {
    const ledgerDir = path.join(tmp, 'ledger');
    const exDir = examplesDirFor(ledgerDir);
    await createDecision(ledgerDir, {
      id: 'D-2026-01-01-tone',
      scope: 'global',
      kind: 'phrasing',
      status: 'active',
      decided_by: 'author',
      decided_at: '2026-01-01',
      source: 'test',
      body: 'Keep sentences concise.',
    });
    await createExample(exDir, {
      scope: 'global',
      decided_by: 'author',
      decided_at: '2026-01-01',
      source: 'test',
      before: 'Very long verbose sentence.',
      after: 'Concise sentence.',
      why: 'Cut filler',
    });

    let ledgerLoads = 0;
    let exampleLoads = 0;
    const cache = createBriefCache({
      loadLedgerImpl: async dir => { ledgerLoads++; return loadLedger(dir); },
      loadExamplesImpl: async dir => { exampleLoads++; return loadExamples(dir); },
    });

    const target = { draft: 'sample', medium: 'essay' };
    const first = await cache.judgmentBrief(ledgerDir, target);
    assert.equal(first.count, 1);
    assert.equal(first.exampleCount, 1);
    assert.equal(ledgerLoads, 1);
    assert.equal(exampleLoads, 1);

    // Mutating caller's returned arrays/objects must not poison cache.
    first.items.push({ id: 'mutated', scope: 'global', statement: 'nope' });

    // Second call with identical mtimes/sizes hits cache completely.
    const second = await cache.judgmentBrief(ledgerDir, target);
    assert.equal(second.count, 1);
    assert.equal(second.items.length, 1);
    assert.equal(ledgerLoads, 1, 'cached ledger should not reload from disk');
    assert.equal(exampleLoads, 1, 'cached examples should not reload from disk');

    // Different target filters from cached parsed arrays without disk reload.
    const otherTarget = await cache.judgmentBrief(ledgerDir, { draft: 'other', medium: 'essay' });
    assert.equal(otherTarget.count, 1);
    assert.equal(ledgerLoads, 1);
    assert.equal(exampleLoads, 1);

    // Adding a decision invalidates ledger only, not examples.
    await createDecision(ledgerDir, {
      id: 'D-2026-01-02-voice',
      scope: 'global',
      kind: 'phrasing',
      status: 'active',
      decided_by: 'author',
      decided_at: '2026-01-02',
      source: 'test',
      body: 'Prefer active verbs.',
    });
    const afterLedgerAdd = await cache.judgmentBrief(ledgerDir, target);
    assert.equal(afterLedgerAdd.count, 2);
    assert.equal(ledgerLoads, 2, 'ledger change reloads ledger');
    assert.equal(exampleLoads, 1, 'examples stay cached when only ledger changed');

    // Retiring a decision (atomic rename) invalidates ledger immediately.
    await retireDecision(ledgerDir, 'D-2026-01-01-tone', '2026-01-03');
    const afterRetire = await cache.judgmentBrief(ledgerDir, target);
    assert.equal(afterRetire.count, 1);
    assert.equal(afterRetire.items[0].id, 'D-2026-01-02-voice');
    assert.equal(ledgerLoads, 3);
    assert.equal(exampleLoads, 1);

    // Adding an example invalidates examples only, not ledger.
    await createExample(exDir, {
      scope: 'global',
      decided_by: 'author',
      decided_at: '2026-01-03',
      source: 'test',
      before: 'It was written by me.',
      after: 'I wrote it.',
      why: 'Active voice',
    });
    const afterExAdd = await cache.judgmentBrief(ledgerDir, target);
    assert.equal(afterExAdd.exampleCount, 2);
    assert.equal(ledgerLoads, 3, 'ledger stays cached when only examples changed');
    assert.equal(exampleLoads, 2, 'examples change reloads examples');

    // Default singleton judgmentBrief also reflects create/delete on disk.
    clearBriefCache();
    const live1 = await judgmentBrief(ledgerDir, target);
    assert.equal(live1.count, 1);
    await rm(path.join(ledgerDir, 'D-2026-01-02-voice.md'));
    const live2 = await judgmentBrief(ledgerDir, target);
    assert.equal(live2.count, 0);
    assert.equal(live2.exampleCount, 2);
  } finally {
    clearBriefCache();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('server context cache caches sections/windows per revision and invalidates immediately on revision change or TTL', async () => {
  let clock = 1000;
  const cache = createContextCache({ now: () => clock, ttlMs: 5000 });
  const md1 = `# Title\n\n${'Intro text. '.repeat(200)}\n\n## Section A\n\nTarget passage here.\n`;
  const md2 = md1.replace('Target passage here.', 'Edited passage here.');
  let windowCalls = 0;
  const spyWindow = (md, focus) => { windowCalls++; return articleWindow(md, focus); };

  const target = { id: 'doc-1', medium: 'essay' };
  const prep = await cache.prepare({
    runDir: '/run/a',
    target,
    currentDraft: async () => ({ revision: 'rev-1', state: { markdown: md1 } }),
    briefFor: async () => ({ count: 3, text: 'rules' }),
    revision: 'rev-1',
    focusText: 'Target passage here.',
    includeSections: true,
    buildWindow: spyWindow,
  });
  assert.deepEqual(prep, { warmed: true, stale: false, revision: 'rev-1', judgments: 3, sections: 2 });
  assert.equal(windowCalls, 1);

  // Cache hit for matching revision & focus offset.
  const focusOffset = md1.indexOf('Target passage here.');
  const w1 = cache.windowFor('/run/a', 'doc-1', 'rev-1', md1, focusOffset, spyWindow);
  assert.equal(windowCalls, 1, 'articleWindow should hit pre-warmed cache');
  assert.match(w1, /Target passage here/);
  const sec1 = cache.sectionsFor('/run/a', 'doc-1', 'rev-1', md1);
  assert.equal(sec1.length, 2);

  // Revision mismatch immediately invalidates and recomputes from new markdown.
  const w2 = cache.windowFor('/run/a', 'doc-1', 'rev-2', md2, md2.indexOf('Edited passage'), spyWindow);
  assert.equal(windowCalls, 2, 'revision change must invalidate cached window');
  assert.match(w2, /Edited passage here/);
  assert.equal(cache.get('/run/a', 'doc-1', 'rev-1'), null);

  // Explicit invalidation drops cached entry.
  cache.invalidate('/run/a', 'doc-1');
  assert.equal(cache.get('/run/a', 'doc-1', 'rev-2'), null);

  // TTL expiry drops cached entry.
  cache.sectionsFor('/run/a', 'doc-1', 'rev-2', md2);
  assert.ok(cache.get('/run/a', 'doc-1', 'rev-2'));
  clock += 6000;
  assert.equal(cache.get('/run/a', 'doc-1', 'rev-2'), null, 'expired entry must be evicted');
});

test('client lookahead controller debounces selection settle, caches target, and aborts/invalidates on selection or doc change', async () => {
  const controller = createLookaheadController({ settleMs: 30 });
  const doc1 = { id: 'doc-1' };
  const doc2 = { id: 'doc-2' };
  const selA = { doc: doc1, from: 10, to: 20, isNode: false };
  const selB = { doc: doc1, from: 30, to: 45, isNode: false };
  const selAfterEdit = { doc: doc2, from: 30, to: 45, isNode: false };

  let inlineComputes = 0;
  let askComputes = 0;
  let warmCalls = 0;
  const abortedSignals = [];

  // Rapid selection change cancels the first timer before it fires.
  controller.scheduleSelection(selA, {
    computeInline: () => { inlineComputes++; return { kind: 'text', quote: 'A' }; },
    computeAsk: () => { askComputes++; return { quote: 'A' }; },
    warmKey: 'ask:doc:r1:A',
    warm: () => { warmCalls++; },
  });
  controller.scheduleSelection(selB, {
    computeInline: () => { inlineComputes++; return { kind: 'text', quote: 'B' }; },
    computeAsk: () => { askComputes++; return { quote: 'B' }; },
    warmKey: 'ask:doc:r1:B',
    warm: signal => new Promise(resolve => {
      warmCalls++;
      signal.addEventListener('abort', () => { abortedSignals.push('B'); resolve(); }, { once: true });
    }),
  });

  await new Promise(r => setTimeout(r, 60));
  assert.equal(inlineComputes, 1, 'only settled selection B should compute');
  assert.equal(askComputes, 1);
  assert.equal(warmCalls, 1);
  assert.equal(controller.hasCachedInline(selB), true);
  assert.equal(controller.hasCachedAsk(selB), true);

  // Reading target for identical doc + selection hits cache with zero recomputation.
  const hitInline = controller.getInlineTarget(selB, () => { inlineComputes++; return { kind: 'text', quote: 'recomputed' }; });
  assert.deepEqual(hitInline, { kind: 'text', quote: 'B' });
  assert.equal(inlineComputes, 1);

  // Document edit immediately invalidates cached target and aborts in-flight prewarm.
  controller.invalidate({ docChanged: true });
  assert.equal(controller.hasCachedInline(selB), false);
  assert.equal(controller.hasCachedAsk(selB), false);
  assert.deepEqual(abortedSignals, ['B'], 'in-flight prefetch must abort immediately on doc edit');

  // After edit, new doc reference computes fresh target even at same offsets.
  const fresh = controller.getInlineTarget(selAfterEdit, () => { inlineComputes++; return { kind: 'text', quote: 'edited' }; });
  assert.deepEqual(fresh, { kind: 'text', quote: 'edited' });
  assert.equal(inlineComputes, 2);

  controller.dispose();
});

test('/api/edits/prefetch and /api/asks/prefetch warm local context with zero upstream LLM API calls', async () => {
  const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  let llmRequests = 0;
  const fakeApi = http.createServer(async (req, res) => {
    llmRequests++;
    for await (const _ of req);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(json({ content: [{ type: 'text', text: json({ answer: 'ok' }) }], stop_reason: 'end_turn' }));
  });
  const apiPort = await listen(fakeApi);
  Object.assign(process.env, {
    BRAGI_AGENT: 'anthropic',
    BRAGI_ANTHROPIC_API_KEY: 'fake',
    BRAGI_ANTHROPIC_BASE_URL: `http://127.0.0.1:${apiPort}`,
  });

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-prefetch-api-'));
  const run = path.join(tmp, 'run');
  const ledgerDir = path.join(tmp, 'ledger');
  await cp(fixture, run, { recursive: true });
  await mkdir(ledgerDir, { recursive: true });
  await createDecision(ledgerDir, {
    id: 'D-2026-01-05-short',
    scope: 'global',
    kind: 'phrasing',
    status: 'active',
    decided_by: 'author',
    decided_at: '2026-01-05',
    source: 'test',
    body: 'Avoid filler adverbs.',
  });
  const server = await createEditorServer({ run, port: 0, ledgerDir });
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const target = (await (await fetch(`${origin}/api/targets`)).json())[0].id;
    const draft = await (await fetch(`${origin}/api/drafts/${target}`)).json();

    const editPrefetch = await fetch(`${origin}/api/edits/prefetch?target=${target}&revision=${draft.revision}`);
    assert.equal(editPrefetch.status, 200);
    const editBody = await editPrefetch.json();
    assert.equal(editBody.warmed, true);
    assert.equal(editBody.stale, false);
    assert.equal(editBody.judgments, 1);

    const askPrefetch = await fetch(`${origin}/api/asks/prefetch?target=${target}&revision=${draft.revision}&focus=${encodeURIComponent('夕方')}`);
    assert.equal(askPrefetch.status, 200);
    const askBody = await askPrefetch.json();
    assert.equal(askBody.warmed, true);
    assert.equal(askBody.stale, false);
    assert.equal(askBody.judgments, 1);
    assert.ok(askBody.sections >= 1);

    // Core invariant: prefetch NEVER fires paid LLM API requests.
    assert.equal(llmRequests, 0, 'prefetch routes must never call any LLM API');

    // Editing the draft invalidates cached revision immediately (reported as stale for old revision).
    const put = await fetch(`${origin}/api/drafts/${target}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin },
      body: json({ state: { ...draft.state, markdown: `${draft.state.markdown}\nUpdated line.\n` }, baseRevision: draft.revision }),
    });
    assert.equal(put.status, 200);
    const stalePrefetch = await (await fetch(`${origin}/api/asks/prefetch?target=${target}&revision=${draft.revision}`)).json();
    assert.equal(stalePrefetch.stale, true);
    assert.notEqual(stalePrefetch.revision, draft.revision);
    assert.equal(llmRequests, 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => fakeApi.close(resolve));
    await rm(tmp, { recursive: true, force: true });
    for (const key of ENV_KEYS) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
});
