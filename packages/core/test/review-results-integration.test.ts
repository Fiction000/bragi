// Reviews an agent recorded with record_review_result (state.review_results) count like copy-review reports: in the
// article's stage and 未決 count, and in recurrence. Given nothing, both behave exactly as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { countRecurrence, getRecurrence, loadLedger, scanDrafts, type ScanOptions } from '../src/index.ts';

type Results = NonNullable<ScanOptions['reviewResults']>;
const ledger = path.resolve('test/fixtures/recurrence/ledger');
const drafts = path.resolve('test/fixtures/recurrence/drafts');

const result = (over: Partial<Results extends ReadonlyMap<string, readonly (infer R)[]> ? R : never> = {}) => ({
  review_result_id: 'rr_01JXAMPLE0000000000000000A', status: 'needs_input' as const, created_at: '2026-12-11T00:00:00.000Z',
  findings: [], questions: [{ id: 'Q01' }, { id: 'Q02' }], ...over,
});

async function oneArticle() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bragi-rr-'));
  await mkdir(path.join(root, 'kiji'));
  await writeFile(path.join(root, 'kiji', 'brief.md'), '# brief\n');
  return root;
}

test('scanDrafts: a needs_input review result holds the article at awaiting-decision with its questions as 未決', async () => {
  const root = await oneArticle();
  try {
    const before = (await scanDrafts(root, { indexFile: null })).drafts[0];
    assert.equal(before.stage, 'writing');
    assert.equal(before.openDecisions, null);
    const after = (await scanDrafts(root, { indexFile: null, reviewResults: new Map([['kiji', [result()]]]) })).drafts[0];
    assert.equal(after.stage, 'awaiting-decision');
    assert.equal(after.openDecisions, 2);
    assert.ok(after.reasons.some((r) => r.includes('review_results/rr_01JXAMPLE0000000000000000A')));
    // A newer ok result answers it; a result filed under another article changes nothing here.
    const answered = (await scanDrafts(root, { indexFile: null, reviewResults: new Map([['kiji', [result(), result({ review_result_id: 'rr_01JXAMPLE0000000000000000B', status: 'ok', created_at: '2026-12-11T01:00:00.000Z', questions: [] })]]]) })).drafts[0];
    assert.equal(answered.stage, 'writing');
    const elsewhere = (await scanDrafts(root, { indexFile: null, reviewResults: new Map([['other', [result()]]]) })).drafts[0];
    assert.equal(elsewhere.stage, 'writing');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('countRecurrence: findings_json counts by decision_ref and by the check regex, never in the decision\'s own article', async () => {
  const { decisions } = await loadLedger(ledger);
  const reviewResults: Results = new Map([
    ['fourth-sample', [result({ findings: [
      { id: 'E01', category: 'decision', message: '見出しが重なる', decision_ref: 'D-2026-11-16-first-id' },
      { id: 'E02', category: 'auto', message: '最上級をやめる', patch: { expected_before: '極限まで削った', replacement: '削った' } },
    ] })]],
    ['first-sample', [result({ findings: [{ id: 'E09', category: 'auto', message: 'x', decision_ref: 'D-2026-11-16-first-id' }] })]],
  ]);
  const none = countRecurrence([], decisions);
  assert.ok(none.every((r) => r.count === 0));
  const rows = countRecurrence([], decisions, undefined, reviewResults);
  const byId = Object.fromEntries(rows.map((r) => [r.decision, r]));
  assert.deepEqual(byId['D-2026-11-16-first-id'].articles, ['fourth-sample']);
  assert.equal(byId['D-2026-11-16-first-id'].hits[0].rule, 'id');
  assert.deepEqual(byId['D-2026-11-16-first-check'].articles, ['fourth-sample']);
  assert.deepEqual(byId['D-2026-11-16-first-check'].hits[0], { slug: 'fourth-sample', report: 'review_results/rr_01JXAMPLE0000000000000000A', finding: 'E02', klass: 'auto', rule: 'check', via: '極限まで' });
});

test('getRecurrence: a slug known only from review results is answered, and the reports still count beside them', async () => {
  const opts = { draftsRoot: drafts, ledgerDir: ledger, taskNotesDir: null };
  const plain = await getRecurrence(opts);
  const reviewResults: Results = new Map([['fourth-sample', [result({ findings: [{ id: 'E01', category: 'decision', message: '重複', decision_ref: 'D-2026-11-16-first-id' }] })]]]);
  const withResults = await getRecurrence({ ...opts, reviewResults }, 'fourth-sample');
  assert.ok(withResults.articles.includes('fourth-sample'));
  assert.ok(plain.articles.every((a) => withResults.articles.includes(a)));
  assert.ok(withResults.rows.some((r) => r.decision === 'D-2026-11-16-first-id' && r.articles.includes('fourth-sample')));
});
