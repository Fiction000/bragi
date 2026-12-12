import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { hermesApiConfig, proxyRunsEvents as proxyAgentEvents } from '../providers/adapters/hermes-runs.mjs';
import { applyFinding, rebaseFindings, readReviewSession, REVIEW_INSTRUCTION, reviewSections, STRUCTURAL_OVERCOMPLETION_KINDS, updateReviewSession, validateReviewResult, writeReviewSession } from '../review.mjs';

const FAKE_KEY = 'fake-test-key';

const hash = text => createHash('sha256').update(text).digest('hex');

test('sections follow ATX headings and hash only section content', () => {
  const sections = reviewSections('preface\n\n# One\nbody\n## Two\nnext');
  assert.deepEqual(sections.map(section => section.heading), ['本文', '# One', '## Two']);
  assert.deepEqual(sections.map(section => section.content), ['preface', '# One\nbody', '## Two\nnext']);
  assert.equal(sections[1].section_sha, hash('# One\nbody'));
  assert.match(sections[1].section_id, /^s-/);
});

test('headings inside a longer fenced block do not start sections', () => {
  const sections = reviewSections('## A\nintro\n````md\n```\n# not a section\n````\n## B\nnext');
  assert.deepEqual(sections.map(section => section.heading), ['## A', '## B']);
  assert.match(sections[0].content, /# not a section/);
});

test('finding validator accepts only anchored proposals for the reviewed section and revision', () => {
  const section = reviewSections('# One\nCurrent wording.')[0];
  const result = { findings: [{ finding_id: 'f1', section_id: section.section_id, base_revision: section.section_sha, anchor: { quote: 'Current wording.', occurrence: 1 }, category: 'auto', rationale: 'Clarify.', proposal: 'Clear wording.', decision_required: false, source_refs: [] }] };
  assert.deepEqual(validateReviewResult(result, section), { valid: true, findings: result.findings });
  assert.equal(validateReviewResult({ findings: [{ ...result.findings[0], section_id: 'wrong' }] }, section).valid, false);
  assert.equal(validateReviewResult({ findings: [{ ...result.findings[0], anchor: { quote: 'Current wording.', occurrence: 0 } }] }, section).valid, false);
  assert.equal(validateReviewResult({ ...result, extra: true }, section).valid, false);
});

test('agent endpoint configuration requires HTTP loopback and both values', () => {
  assert.equal(hermesApiConfig({}), null);
  assert.equal(hermesApiConfig({ BRAGI_HERMES_API_URL: 'http://127.0.0.1:9121', BRAGI_HERMES_API_KEY: FAKE_KEY }).base, 'http://127.0.0.1:9121');
  assert.throws(() => hermesApiConfig({ BRAGI_HERMES_API_URL: 'http://example.com', BRAGI_HERMES_API_KEY: FAKE_KEY }), { status: 503 });
  assert.throws(() => hermesApiConfig({ BRAGI_HERMES_API_URL: 'https://localhost', BRAGI_HERMES_API_KEY: FAKE_KEY }), { status: 503 });
});

test('parallel session updates serialize and preserve every decision', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wle-review-queue-'));
  const session = { id: '0123456789abcdef0123456789abcdef', decisions: [], counter: 0 };
  try {
    await writeReviewSession(root, 'target', session);
    await Promise.all(Array.from({ length: 32 }, (_, index) => updateReviewSession(root, 'target', session.id, current => {
      current.counter += 1;
      current.decisions.push({ findingId: `f${index}` });
      return current;
    })));
    const saved = await readReviewSession(root, 'target', session.id);
    assert.equal(saved.counter, 32);
    assert.equal(saved.decisions.length, 32);
    assert.equal(new Set(saved.decisions.map(item => item.findingId)).size, 32);
  } finally { await rm(root, { recursive: true, force: true }); }
});


test('SSE proxy aborts on client close and destroys a response when the upstream fails after headers', async () => {
  const originalFetch = globalThis.fetch;
  let signal;
  const response = () => Object.assign(new EventEmitter(), {
    headersSent: false, writableEnded: false, destroyed: false,
    writeHead() { this.headersSent = true; },
    write() { return false; },
    end() { this.writableEnded = true; },
    destroy() { this.destroyed = true; },
  });
  try {
    globalThis.fetch = async (_url, options) => {
      signal = options.signal;
      return { ok: true, status: 200, body: { async *[Symbol.asyncIterator]() { yield Buffer.from('event'); } } };
    };
    const client = response();
    const pending = proxyAgentEvents({ base: 'http://127.0.0.1', key: FAKE_KEY }, 'run-1', undefined, client);
    await new Promise(resolve => setImmediate(resolve));
    client.emit('close');
    assert.equal((await pending).status, 200);
    assert.equal(signal.aborted, true);
    assert.equal(client.destroyed, true);

    const failed = response();
    failed.write = () => true;
    globalThis.fetch = async () => ({ ok: true, status: 200, body: { async *[Symbol.asyncIterator]() { yield Buffer.from('event'); throw new Error('upstream failed'); } } });
    assert.equal((await proxyAgentEvents({ base: 'http://127.0.0.1', key: FAKE_KEY }, 'run-2', undefined, failed)).status, 200);
    assert.equal(failed.destroyed, true);
  } finally { globalThis.fetch = originalFetch; }
});
test('proposal replacement requires a unique exact quote in the unchanged section', () => {
  const markdown = '# One\nCurrent wording.\n\n# Two\nOther paragraph.';
  const section = reviewSections(markdown)[0];
  const finding = { section_id: section.section_id, base_revision: section.section_sha, anchor: { quote: 'Current wording.', occurrence: 1 }, proposal: 'Clear wording.' };
  assert.equal(applyFinding(markdown, finding).markdown, '# One\nClear wording.\n\n# Two\nOther paragraph.');
  assert.throws(() => applyFinding(markdown.replace('Current wording.', 'Changed wording.'), finding), { status: 409, code: 'stale' });
  assert.throws(() => applyFinding('# One\nCurrent wording. Current wording.', finding), { status: 409, code: 'stale' });
});

test('after an accepted proposal the remaining proposals follow the new section text, and only those whose own quote changed stay behind', () => {
  const markdown = '# One\nAlpha wording. Beta wording. Gamma wording.';
  const section = reviewSections(markdown)[0];
  const make = (id, quote, proposal) => ({ finding_id: id, section_id: section.section_id, base_revision: section.section_sha, anchor: { quote, occurrence: 1 }, proposal });
  const findings = [make('a', 'Alpha wording.', 'Alpha, clearer.'), make('b', 'Beta wording.', 'Beta, clearer.'), make('c', 'Beta wording. Gamma', 'Gamma, clearer.')];
  const applied = applyFinding(markdown, findings[0]);
  const rebased = rebaseFindings(findings, [{ findingId: 'a', action: 'applied' }], applied.section);
  assert.equal(rebased[0].base_revision, section.section_sha, 'a handled proposal is left as it was');
  assert.equal(rebased[1].base_revision, applied.section.section_sha);
  assert.equal(rebased[2].base_revision, applied.section.section_sha);
  // The second can now be accepted against the new text; the first text change did not touch its quote.
  assert.equal(applyFinding(applied.markdown, rebased[1]).markdown, '# One\nAlpha, clearer. Beta, clearer. Gamma wording.');
  // A proposal whose quote the accepted edit destroyed keeps its old revision and still refuses to apply.
  const clash = [make('a', 'Alpha wording. Beta', 'Alpha and Beta, clearer'), make('b', 'Beta wording.', 'Beta, clearer.')];
  const clashed = applyFinding(markdown, clash[0]);
  const after = rebaseFindings(clash, [{ findingId: 'a', action: 'applied' }], clashed.section);
  assert.equal(after[1].base_revision, section.section_sha);
  assert.throws(() => applyFinding(clashed.markdown, after[1]), { status: 409, code: 'stale' });
});

test('a proposal the writer edited before accepting replaces the quote with their text, not the agent\'s', () => {
  const markdown = '# One\nCurrent wording.\n\n# Two\nOther paragraph.';
  const section = reviewSections(markdown)[0];
  const finding = { section_id: section.section_id, base_revision: section.section_sha, anchor: { quote: 'Current wording.', occurrence: 1 }, proposal: 'Clear wording.' };
  assert.equal(applyFinding(markdown, finding, 'My own wording.').markdown, '# One\nMy own wording.\n\n# Two\nOther paragraph.');
  assert.equal(applyFinding(markdown, finding, undefined).markdown, '# One\nClear wording.\n\n# Two\nOther paragraph.');
});

test('structural overcompletion: review prompt checks all 5 aspects first, and validator accepts 5 kinds, null, and legacy findings without structural_kind', () => {
  for (const kind of STRUCTURAL_OVERCOMPLETION_KINDS) assert.ok(REVIEW_INSTRUCTION.includes(kind), `prompt missing ${kind}`);
  assert.ok(REVIEW_INSTRUCTION.indexOf('Step 1') < REVIEW_INSTRUCTION.indexOf('Step 2'));

  const section = reviewSections('# One\nここが重要なポイントです。')[0];
  const base = {
    finding_id: 'f1', section_id: section.section_id, base_revision: section.section_sha,
    anchor: { quote: 'ここが重要なポイントです。', occurrence: 1 },
    category: 'auto', rationale: '議論のメタ実況を削ります。', proposal: '結論だけを書きます。',
    decision_required: false, source_refs: [],
  };
  // Legacy finding omitting structural_kind stays valid and untouched.
  assert.deepEqual(validateReviewResult({ findings: [base] }, section), { valid: true, findings: [base] });
  // Explicit null is valid.
  assert.equal(validateReviewResult({ findings: [{ ...base, structural_kind: null }] }, section).valid, true);
  // Every one of the 5 structural overcompletion kinds is valid.
  for (const kind of STRUCTURAL_OVERCOMPLETION_KINDS) {
    assert.equal(validateReviewResult({ findings: [{ ...base, structural_kind: kind }] }, section).valid, true, kind);
  }
  // Invalid structural_kind values are refused.
  for (const bad of ['made_up', '', 123, ['argument_self_commentary']]) {
    assert.equal(validateReviewResult({ findings: [{ ...base, structural_kind: bad }] }, section).valid, false, JSON.stringify(bad));
  }
});
