import { test } from 'node:test';
import assert from 'node:assert/strict';
import { editPairs, buildDistillPrompt, parseDistillOutput } from '../src/judgments.ts';

test('editPairs: one pair per run of changed blocks, ids in order, unchanged blocks skipped', () => {
  const source = '# 題\n\n## TL;DR\n\n本文はそのまま。\n\n辞典の説明では、340篇とされています。\n\n終わり。\n';
  const final = '# 題\n\n## この記事でわかること\n\n本文はそのまま。\n\n340篇となっています。\n\n終わり。\n\n追記した段落。\n';
  assert.deepEqual(editPairs(source, final), [
    { id: 'E00', before: '## TL;DR', after: '## この記事でわかること' },
    { id: 'E01', before: '辞典の説明では、340篇とされています。', after: '340篇となっています。' },
    { id: 'E02', before: '', after: '追記した段落。' },
  ]);
});

test('editPairs: CRLF text gives the same pairs as LF text', () => {
  const source = 'a\n\nb\n\nc\n', final = 'a\n\nB\n\nc\n';
  const crlf = (s: string) => s.replace(/\n/g, '\r\n');
  assert.deepEqual(editPairs(crlf(source), crlf(final)), editPairs(source, final));
  assert.deepEqual(editPairs(source, final), [{ id: 'E00', before: 'b', after: 'B' }]);
});

test('editPairs: an untouched draft has no pairs', () => {
  assert.deepEqual(editPairs('a\n\nb\n', 'a\n\nb\n'), []);
});

const pairs = [
  { id: 'E00', before: '## TL;DR', after: '## この記事でわかること' },
  { id: 'E01', before: '単一の完成年を1点に絞ることはできません。', after: '' },
];
const known = [{ id: 'P-2026-11-15-no-negation-tail', status: 'pending', scope: 'medium', medium: 'エッセイ', body: '打ち消しの一文を足さない。' }];

test('buildDistillPrompt: carries every pair id, the known judgments and the allowed kinds', () => {
  const prompt = buildDistillPrompt({ pairs, notes: ['見出しは日本語で'], known, slug: 'timetable-hub', medium: 'エッセイ' });
  for (const s of ['[E00]', '[E01]', 'P-2026-11-15-no-negation-tail', 'timetable-hub', 'エッセイ', 'phrasing', 'structure', '見出しは日本語で']) assert.ok(prompt.includes(s), s);
});

test('parseDistillOutput: keeps valid candidates and recurrence, reads JSON inside prose', () => {
  const out = parseDistillOutput('はい。\n```json\n' + JSON.stringify({
    candidates: [{ scope: 'medium', kind: 'phrasing', rule: '「TL;DR」とせず「この記事でわかること」と書く。', why: '見出しを日本語に直していた。', evidence: ['E00'] }],
    recurrence: [{ id: 'P-2026-11-15-no-negation-tail', evidence: ['E01'] }],
  }) + '\n```', { pairIds: ['E00', 'E01'], knownIds: ['P-2026-11-15-no-negation-tail'] });
  assert.equal(out.candidates.length, 1);
  assert.equal(out.candidates[0].kind, 'phrasing');
  assert.deepEqual(out.recurrence, [{ id: 'P-2026-11-15-no-negation-tail', evidence: ['E01'] }]);
});

test('parseDistillOutput: drops what it cannot trust instead of failing the whole result', () => {
  const out = parseDistillOutput(JSON.stringify({
    candidates: [
      { scope: 'global', kind: 'phrasing', rule: 'ok', why: '', evidence: ['E00'] },
      { scope: 'global', kind: 'phrasing', rule: 'made-up evidence', why: '', evidence: ['E99'] },
      { scope: 'global', kind: 'notation', rule: 'unknown kind becomes phrasing', why: '', evidence: ['E01'] },
      { scope: 'draft', kind: 'fact', rule: 'draft scope is not a judgment for the next article', why: '', evidence: ['E00'] },
      { scope: 'medium', kind: 'fact', rule: 'fourth valid one is over the cap', why: '', evidence: ['E00'] },
      { scope: 'medium', kind: 'fact', rule: 'fifth', why: '', evidence: ['E01'] },
    ],
    recurrence: [{ id: 'P-unknown', evidence: ['E00'] }, { id: 'P-2026-11-15-no-negation-tail', evidence: ['E42'] }],
  }), { pairIds: ['E00', 'E01'], knownIds: ['P-2026-11-15-no-negation-tail'] });
  assert.deepEqual(out.candidates.map(c => c.rule), ['ok', 'unknown kind becomes phrasing', 'fourth valid one is over the cap']);
  assert.equal(out.candidates[1].kind, 'phrasing');
  assert.deepEqual(out.recurrence, []);
});

test('parseDistillOutput: output that is not JSON is an error', () => {
  assert.throws(() => parseDistillOutput('I could not find anything.', { pairIds: [], knownIds: [] }), /JSON/);
});
