import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { changedSpan } from '../src/changed-span.mjs';
import { proposalEvidence } from '../judgments.mjs';

test('changedSpan marks only the changed middle of a Before/After pair', () => {
  const before = 'この文はとても長いらしい。', after = 'この文はとても長いのだ。';
  const span = changedSpan(before, after);
  assert.ok(span);
  assert.equal(before.slice(span.start, span.beforeEnd), 'らしい');
  assert.equal(after.slice(span.start, span.afterEnd), 'のだ');
});

test('changedSpan gives no span when the two share almost nothing, and handles pure insertions', () => {
  assert.equal(changedSpan('あいう', 'かきく'), null);
  const span = changedSpan('雨が降る日', '雨が静かに降る日');
  assert.ok(span);
  assert.equal('雨が降る日'.slice(span.start, span.beforeEnd), '');
  assert.equal('雨が静かに降る日'.slice(span.start, span.afterEnd), '静かに');
});

test('changedSpan counts in code points, so surrogate pairs are never split', () => {
  const span = changedSpan('𠮷野家の牛丼です', '𠮷野家の親子丼です');
  assert.ok(span);
  assert.equal('𠮷野家の親子丼です'.slice(span.start, span.afterEnd), '親子');
});

test('proposalEvidence returns the Before/After pairs behind a pending proposal, and [] for anything unreadable', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bragi-evidence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'essay', '05_final', 'editor', 'run1');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'judgments.json'), JSON.stringify({
    candidates: [{ proposalId: 'P-1', evidence: [{ before: 'らしい', after: 'のだ' }, { before: 3, after: 'x' }, null] }],
  }));
  const proposal = id => ({ meta: { id, source: 'drafts/essay/run1#E00 (title: 題)' } });
  assert.deepEqual(await proposalEvidence({ draftsRoot: root, proposal: proposal('P-1') }), [{ before: 'らしい', after: 'のだ' }]);
  assert.deepEqual(await proposalEvidence({ draftsRoot: root, proposal: proposal('P-2') }), []);
  assert.deepEqual(await proposalEvidence({ draftsRoot: root, proposal: { meta: { id: 'P-1', source: 'drafts/../x/run1#E00' } } }), []);
  assert.deepEqual(await proposalEvidence({ draftsRoot: undefined, proposal: proposal('P-1') }), []);
  // The run name never climbs out of 05_final/editor/, even to a judgments.json that sits one level up.
  await writeFile(path.join(root, 'essay', '05_final', 'judgments.json'), JSON.stringify({ candidates: [{ proposalId: 'P-1', evidence: [{ before: 'a', after: 'b' }] }] }));
  for (const run of ['..', '.']) assert.deepEqual(await proposalEvidence({ draftsRoot: root, proposal: { meta: { id: 'P-1', source: `drafts/essay/${run}#E00` } } }), [], run);
});
