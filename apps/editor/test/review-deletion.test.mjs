import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import review from '@wle/core/contracts/review.schema.json' with { type: 'json' };
import { applyFinding, parseStructuredOutput, readReviewSession, reviewSections, writeReviewSession } from '../review.mjs';
import { parseEditResult, parseMultiEditResult } from '../edits.mjs';

const quote = '画像を一枚追加する手順について説明します。';
const next = '操作するボタンと、その周りが見える範囲で画面を切り取ります。';
const instruction = `この文を削除し、「${next}」から節を始める。`;
const markdown = `## 画像を追加する\n\n${quote}\n\n${next}\n`;
const section = reviewSections(markdown)[0];
const finding = (proposal, id = 'first') => ({
  finding_id: id, section_id: section.section_id, base_revision: section.section_sha, anchor: { quote, occurrence: 1 },
  category: 'auto', structural_kind: null, rationale: '見出しと重複します。', proposal, decision_required: false, source_refs: [],
});
const parse = (...findings) => parseStructuredOutput(JSON.stringify({ findings }), section);

test('review schema and parser accept an explicit deletion, never missing or blank prose', () => {
  const validate = new Ajv2020().compile(review);
  for (const proposal of ['', ' ', '\n', null, undefined]) {
    const result = { findings: [finding(proposal)] };
    assert.equal(validate(result), proposal === '', JSON.stringify(proposal));
    assert.equal(parse(...result.findings).valid, proposal === '', JSON.stringify(proposal));
  }
});

test('an unusable suggestion cannot turn into a clean review or hide a valid sibling', () => {
  const good = { ...finding('', 'second'), anchor: { quote: next, occurrence: 1 } };
  assert.equal(parse(finding(instruction)).valid, false);
  assert.deepEqual(parse(finding(instruction), good), { valid: true, findings: [good] });
});

test('pending instructions saved by older versions are unavailable on reload and apply', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bragi-old-review-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = 'a'.repeat(32);
  await writeReviewSession(root, 'example', { id, decisions: [], result: { state: 'valid', findings: [finding(instruction)] } });
  assert.equal((await readReviewSession(root, 'example', id)).result.state, 'invalid');
});

for (const [label, valid, samples] of [
  ['reject editorial instructions', false, [
    instruction, '削除する', 'この一文を削除してください。', 'この段落を削除。', 'この文を削除して、次の文から始める。', '「次の文」から節を始める。', '「新しい文」に書き換える。',
    'Delete this sentence.', 'Delete this sentence. Start with the next one.', 'Remove this paragraph and start with the next one.', 'Rewrite this sentence as "Example".',
    'Start the section with “Example”.',
  ]],
  ['keep article prose verbatim', true, [
    'この設定を削除すると初期化されます。', '古いファイルを削除してから再実行します。', '不要な行を削除するコマンドです。',
    'この文を削除すると意味が変わります。', '「この文を削除する」と彼は書いた。', '設定を「有効」に書き換える。',
    'Delete this file and try again.', 'Delete this line and restart the service.', 'Delete this sentence only if the test passes.', 'This command deletes a paragraph.',
  ]],
]) {
  test(`review and both inline parsers ${label}`, () => {
    for (const replacement of samples) {
      const result = parse(finding(replacement));
      const single = parseEditResult(JSON.stringify({ quote, replacement, rationale: '理由' }), quote);
      const multi = parseMultiEditResult(JSON.stringify({ spans: [next, replacement], rationale: '理由' }), [next, quote]);
      for (const answer of [result, single, multi]) assert.equal(answer.valid, valid, replacement);
      if (valid) {
        assert.equal(result.findings[0].proposal, replacement);
        assert.equal(single.replacement, replacement);
        assert.equal(multi.spans[1].replacement, replacement);
      }
    }
  });
}

test('deleting a sentence or paragraph cleans only the adjacent separators', () => {
  for (const [source, expected] of [
    [markdown, `## 画像を追加する\n\n${next}\n`],
    ['Cut.\n\nKeep.\n', 'Keep.\n'], ['# A\n\nCut.\n\n# B\nKeep.', '# A\n\n# B\nKeep.'],
    ['Keep.\n\nCut.\n', 'Keep.\n'], ['Keep.\n\nCut.', 'Keep.'], ['Cut.\n', ''],
    ['# A\r\n\r\n  Cut.  \r\n\r\nKeep.\r\n', '# A\r\n\r\nKeep.\r\n'],
    ['A. Cut. B.', 'A. B.'], ['Cut. B.', 'B.'], ['A. Cut.\n', 'A.\n'],
    ['前。Cut.次。', '前。次。'], ['A.\nCut.\nB.\n\n\nC.', 'A.\nB.\n\n\nC.'],
    ['A.\n\nCut.\n\n    code\n', 'A.\n\n    code\n'],
  ]) {
    const current = reviewSections(source)[0];
    const item = { ...finding(''), section_id: current.section_id, base_revision: current.section_sha, anchor: { quote: source === markdown ? quote : 'Cut.', occurrence: 1 } };
    assert.equal(applyFinding(source, item).markdown, expected, source);
    assert.equal(applyFinding(source, { ...item, proposal: 'other' }, '').markdown, expected, source);
  }
});
