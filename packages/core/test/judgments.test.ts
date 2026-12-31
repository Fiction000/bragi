import { test } from 'node:test';
import assert from 'node:assert/strict';
import { editPairs, buildDistillPrompt, normalizeRuleKey, parseDistillOutput, splitCompoundLayerRule } from '../src/judgments.ts';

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

test('prompt: text from the article is inserted as it is, even with $& or a {placeholder} in it', () => {
  const pairs = editPairs('価格は $& と {notes} を含む。\n', '価格は $$ と {pairs} を含む。\n');
  const prompt = buildDistillPrompt({ pairs, known: [{ id: 'D-1', status: 'active', scope: 'global', medium: null, body: '{slug} は書かない。' }], slug: 's', medium: 'エッセイ', notes: ["$' を残す"] });
  assert.ok(prompt.includes('before: 価格は $& と {notes} を含む。'), 'before');
  assert.ok(prompt.includes('after: 価格は $$ と {pairs} を含む。'), 'after');
  assert.ok(prompt.includes('{slug} は書かない。'), 'known');
  assert.ok(prompt.includes("- $' を残す"), 'notes');
});

test('parse: prose with a brace before the JSON; a repeated recurrence id is kept once', () => {
  const out = parseDistillOutput('見たのは {E00} です。\n{"candidates":[],"recurrence":[{"id":"D-1","evidence":["E00"]},{"id":"D-1","evidence":["E00"]}]}', { pairIds: ['E00'], knownIds: ['D-1'] });
  assert.deepEqual(out.recurrence, [{ id: 'D-1', evidence: ['E00'] }]);
});

test('buildDistillPrompt: review proposals are listed apart (taken vs set aside, with the reason) and are absent without any', () => {
  const base = { pairs: [{ id: 'E00', before: 'a', after: 'b' }], known: [], slug: 's', medium: null };
  assert.equal(buildDistillPrompt({ ...base, reviews: [] }), buildDistillPrompt(base));
  assert.doesNotMatch(buildDistillPrompt(base), /却下/);
  const prompt = buildDistillPrompt({ ...base, reviews: [
    { id: 'R00', status: 'applied', quote: '旧', proposal: '新', rationale: '理由' },
    { id: 'R01', status: 'dismissed', quote: 'X', proposal: 'Y', rationale: '理由2', reason: '残したい' },
  ] });
  assert.match(prompt, /\[R00\] 採った提案（本文に反映済み）\n {2}元の文: 旧\n {2}提案: 新/);
  assert.match(prompt, /\[R01\] 却下した提案（本文には入っていない。書き手が望んだ案ではない）\n {2}元の文: X\n {2}却下された提案: Y/);
  assert.match(prompt, /書き手が見送った理由: 残したい/);
});

test('buildDistillPrompt: a proposal the writer edited before taking it shows the agent\'s proposal and the writer\'s own text apart', () => {
  const base = { pairs: [], known: [], slug: 's', medium: null };
  const prompt = buildDistillPrompt({ ...base, reviews: [
    { id: 'R00', status: 'applied', quote: '旧', proposal: '新', written: '書き手の文', rationale: '理由' },
    { id: 'R01', status: 'applied', quote: '旧2', proposal: '新2', rationale: '理由2' },
  ] });
  assert.match(prompt, /\[R00\] 採った提案（書き手が直してから採った）\n {2}元の文: 旧\n {2}エージェントの提案: 新\n {2}書き手が入れた文: 書き手の文\n {2}提案の理由: 理由/);
  assert.match(prompt, /\[R01\] 採った提案（本文に反映済み）\n {2}元の文: 旧2\n {2}提案: 新2/);
  // The rule must come from the writer's text: the agent's discarded wording is not what they chose.
  assert.match(prompt, /書き手が入れた文」が書き手の判断/);
});

test('buildDistillPrompt: specifies 3 layers (voice/style/audience), atomic split contract, and audience inference guard', () => {
  const prompt = buildDistillPrompt({ pairs, known, slug: 'timetable-hub', medium: 'エッセイ' });
  for (const token of ['voice', 'style', 'audience', '原子分割', '1 ルール = 1 層', '重複', 'observed', 'inferred', 'evidence_source', 'evidence_date']) {
    assert.ok(prompt.includes(token), `prompt missing ${token}`);
  }
});

test('parseDistillOutput: atomic split keeps 2+ single-layer rules from one mixed edit and blocks cross-layer duplication', () => {
  const out = parseDistillOutput(JSON.stringify({
    candidates: [
      { scope: 'global', kind: 'phrasing', layer: 'voice', rule: '文末の「〜かもしれません」を削って言い切る。', why: '口調を引き締めていた。', evidence: ['E00'], evidence_status: null, evidence_source: null, evidence_date: null },
      { scope: 'global', kind: 'fact-policy', layer: 'style', rule: '実測値のない性能主張は本文に書かない。', why: '根拠のない断言を削除していた。', evidence: ['E00'], evidence_status: null, evidence_source: null, evidence_date: null },
      // Cross-layer duplicate of the first rule (different punctuation/spacing) must be dropped.
      { scope: 'global', kind: 'structure', layer: 'style', rule: '文末の「〜かもしれません」を削って言い切る', why: '重複', evidence: ['E00'], evidence_status: null, evidence_source: null, evidence_date: null },
    ],
    recurrence: [],
  }), { pairIds: ['E00'], knownIds: [] });

  assert.equal(out.candidates.length, 2);
  assert.deepEqual(out.candidates.map(c => c.layer), ['voice', 'style']);
  assert.deepEqual(out.candidates.map(c => c.evidence), [['E00'], ['E00']]);
  assert.equal(normalizeRuleKey('テスト。'), normalizeRuleKey('  テスト  '));
});

test('parseDistillOutput: splits explicitly tagged compound multi-layer rules and rejects invalid non-atomic layer tags', () => {
  const split = splitCompoundLayerRule('[voice] 文末は言い切る。[style] 根拠のない比較は書かない。');
  assert.deepEqual(split, [
    { layer: 'voice', rule: '文末は言い切る。' },
    { layer: 'style', rule: '根拠のない比較は書かない。' },
  ]);
  assert.equal(splitCompoundLayerRule('文体（voice）を整える。'), null);

  const out = parseDistillOutput(JSON.stringify({
    candidates: [
      // Explicit compound rule packed into one candidate -> automatically split into 2 atomic single-layer rules.
      { scope: 'global', kind: 'phrasing', layer: 'voice', rule: 'voice: 冗長な接続詞を削る。 / style: 未検証の主張は載せない。', why: '混在修正', evidence: ['E00'], evidence_status: null, evidence_source: null, evidence_date: null },
      // Non-atomic multi-layer value in `layer` -> rejected.
      { scope: 'global', kind: 'phrasing', layer: 'voice+style', rule: 'これは混在レイヤーなので弾く。', why: '不正', evidence: ['E00'], evidence_status: null, evidence_source: null, evidence_date: null },
      { scope: 'global', kind: 'phrasing', layer: ['voice', 'style'], rule: '配列レイヤーも弾く。', why: '不正', evidence: ['E00'], evidence_status: null, evidence_source: null, evidence_date: null },
    ],
    recurrence: [],
  }), { pairIds: ['E00'], knownIds: [] });

  assert.equal(out.candidates.length, 2);
  assert.deepEqual(out.candidates.map(c => [c.layer, c.kind, c.rule]), [
    ['voice', 'phrasing', '冗長な接続詞を削る。'],
    ['style', 'structure', '未検証の主張は載せない。'],
  ]);
});

test('parseDistillOutput: audience guard demotes unbacked observed claims to inferred and allows observed only with valid source + date', () => {
  const out = parseDistillOutput(JSON.stringify({
    candidates: [
      // Claiming observed with missing source/date -> MUST be demoted to inferred.
      { scope: 'global', kind: 'structure', layer: 'audience', rule: '初学者は専門用語で離脱するため補足を足す。', why: '補足を足していた。', evidence: ['E00'], evidence_status: 'observed', evidence_source: null, evidence_date: null },
      // Claiming observed with edit-pair id / draft-diff anchor -> MUST be demoted to inferred.
      { scope: 'global', kind: 'structure', layer: 'audience', rule: '前提知識がない読者向けに手順を省略しない。', why: '手順を詳しくしていた。', evidence: ['E00'], evidence_status: 'observed', evidence_source: 'drafts/sample/run/v1#E00', evidence_date: '2026-12-10' },
      // Valid external reader observation with concrete source + YYYY-MM-DD date -> preserved as observed.
      { scope: 'global', kind: 'structure', layer: 'audience', rule: '読者は設定例を先に見たがるため冒頭に置く。', why: 'メモに読者アンケートの記載があった。', evidence: ['E01'], evidence_status: 'observed', evidence_source: '2026-12 読者アンケート #12', evidence_date: '2026-12-10' },
    ],
    recurrence: [],
  }), { pairIds: ['E00', 'E01'], knownIds: [] });

  assert.equal(out.candidates.length, 3);
  assert.equal(out.candidates[0].evidence_status, 'inferred');
  assert.equal(out.candidates[1].evidence_status, 'inferred');
  assert.equal(out.candidates[2].evidence_status, 'observed');
  assert.equal(out.candidates[2].evidence_source, '2026-12 読者アンケート #12');
  assert.equal(out.candidates[2].evidence_date, '2026-12-10');
});

test('distillation scopes tone edits to a register or example and never widens invalid restrictions', () => {
  const prompt = buildDistillPrompt({ pairs, known, slug: 'sample', medium: 'x' });
  for (const word of ['register', '〜だな〜', '〜んだよね', '感情', 'Golden Example', 'r1-reflection', 'r6-official']) assert.ok(prompt.includes(word), word);
  assert.match(prompt, /global[^。\n]*(?:しない|禁止)/);
  const base = { scope: 'medium', kind: 'phrasing', rule: '語尾を残す。', evidence: ['E00'] };
  const out = parseDistillOutput(JSON.stringify({ candidates: [
    { ...base, register: 'r1-reflection' }, { ...base, register: ['r2-builder', 'r5-essay'] },
    { ...base, rule: '不正な指定。', register: { scope: 'global' } },
  ] }), { pairIds: ['E00'], knownIds: [] });
  assert.deepEqual(out.candidates.map(c => c.register), ['r1-reflection', ['r2-builder', 'r5-essay']]);
});
