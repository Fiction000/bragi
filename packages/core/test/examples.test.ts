import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createDecision, createExample, examplesDirFor, examplesFor, getContext, loadExamples, loadLedger, parseExample, renderContext,
  restoreExample, retireExample, serializeExample, MAX_CONTEXT_EXAMPLES, MAX_GLOBAL_FALLBACK_EXAMPLES, type ExampleInput, type NewExample,
} from '../src/index.ts';

const drafts = path.resolve('test/fixtures/drafts');
const base = { status: 'active' as const, decided_by: '著者', decided_at: '2026-12-07', source: 'drafts/sample/x#E00', scope: 'global' as const };
const ex = (over: Partial<ExampleInput> = {}): ExampleInput => ({ ...base, id: 'E-2026-12-07-one', before: '終電の時刻は決めるわけではないらしい。', after: '終電の時刻は決めるわけではないのだ。', ...over });
const add = (over: Partial<NewExample> = {}): NewExample => ({ ...base, before: '前の文。', after: '後の文。', ...over });

async function tmp() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wle-ex-'));
  return { dir, L: path.join(dir, 'ledger'), E: examplesDirFor(path.join(dir, 'ledger')) };
}

test('round trip: headings, blank lines, code fences, a deletion and an addition read back exactly', () => {
  const tricky = '### 見出しに見える行\n\n空行のあと\n\n```js\nconst a = 1;\n```\n\n````\n四つの`も\n````\n### After\n---';
  const cases: [string, string, string | null][] = [
    [tricky, '書き直した。', '見出しも残す'],
    ['削った前置き。', '', null],
    ['', '書き足した一文。', null],
    ['　字下げのある段落。', '字下げのない段落。', '### Why に見える理由\n二行目'],
    ['`x`', tricky, null],
  ];
  for (const [before, after, why] of cases) {
    const text = serializeExample(ex({ before, after, why }));
    const back = parseExample(text, '/x/E-2026-12-07-one.md');
    assert.deepEqual([back.before, back.after, back.why], [before, after, why], text);
    assert.equal(serializeExample({ ...back.meta, before: back.before, after: back.after, why: back.why }), text, 'serialize(parse(x)) is x');
  }
  // CRLF from a Windows checkout reads the same.
  const crlf = serializeExample(ex({ before: 'a\n\nb', after: 'c' })).replace(/\n/g, '\r\n');
  assert.deepEqual([parseExample(crlf, '/x/E-2026-12-07-one.md').before], ['a\n\nb']);
});

test('the file reads like the design note: frontmatter in a fixed order, then Before / After / Why', () => {
  const text = serializeExample(ex({ scope: 'medium', medium: 'essay', why: '伝聞でぼかさない。', source_title: '終電の設計', linked_decision: 'D-2026-12-06-no-hearsay' }));
  assert.equal(text, [
    '---', 'id: E-2026-12-07-one', 'scope: medium', 'medium: essay', 'draft: null', 'status: active', 'decided_by: 著者', 'decided_at: 2026-12-07',
    'source: drafts/sample/x#E00', 'source_title: 終電の設計', 'linked_decision: D-2026-12-06-no-hearsay', '---', '',
    '### Before', '', '```', '終電の時刻は決めるわけではないらしい。', '```', '', '### After', '', '```', '終電の時刻は決めるわけではないのだ。', '```', '',
    '### Why', '', '伝聞でぼかさない。', '',
  ].join('\n'));
});

test('schema: strict keys, scope rules, retired_at, same or empty texts refused; Vault keys pass through', () => {
  const refused: [Partial<ExampleInput>, RegExp][] = [
    [{ scope: 'medium' }, /scope=medium needs medium/],
    [{ scope: 'draft' }, /scope=draft needs draft/],
    [{ medium: 'essay' }, /medium only goes with scope=medium/],
    [{ draft: 'a' }, /draft only goes with scope=draft/],
    [{ status: 'retired' }, /needs retired_at/],
    [{ retired_at: '2026-12-08' }, /active example has no retired_at/],
    [{ id: 'D-2026-12-07-one' }, /E-YYYY-MM-DD/],
    [{ id: 'E-2026-12-07-../x' }, /E-YYYY-MM-DD/],
    [{ linked_decision: 'P-2026-12-07-x' }, /linked_decision/],
    [{ source: '' }, /source/],
    [{ before: '同じ', after: '同じ' }, /the same/],
    [{ before: '同じ', after: '同じ\n\n' }, /the same/],
    [{ before: ' ', after: '' }, /both empty/],
  ];
  for (const [over, re] of refused) assert.throws(() => serializeExample(ex(over)), re, JSON.stringify(over));
  const text = serializeExample(ex());
  assert.throws(() => parseExample(text.replace('status: active', 'status: active\nsurprise: 1'), '/x/E-2026-12-07-one.md'), /surprise/);
  assert.throws(() => parseExample(text, '/x/E-2026-12-07-two.md'), /file name must be E-2026-12-07-one\.md/);
  const vault = text.replace('---\n', '---\ntags: [bragi]\ncreated: 2026-12-07\nagent_generated: false\n');
  assert.equal(parseExample(vault, '/x/E-2026-12-07-one.md').after, ex().after);
  assert.throws(() => parseExample(text.replace('### After', '### Later'), '/x/E-2026-12-07-one.md'), /### After/);
  assert.throws(() => parseExample(text.replace(/```\n\n### After/, '\n\n### After'), '/x/E-2026-12-07-one.md'), /not closed|### After/);
});

test('load: a missing folder is empty, a bad file is a warning, the ledger never sees the examples folder', async () => {
  const { dir, L, E } = await tmp();
  try {
    assert.deepEqual(await loadExamples(E), { examples: [], warnings: [] });
    await createDecision(L, { id: 'D-2026-12-07-rule', scope: 'global', kind: 'phrasing', status: 'active', decided_by: '著者', decided_at: '2026-12-07', source: 's', body: '言い切る。' });
    await createExample(E, add());
    await writeFile(path.join(E, 'E-2026-12-07-bad.md'), '---\nid: E-2026-12-07-bad\n---\n');
    await writeFile(path.join(E, '.hidden.md'), 'x');
    const read = await loadExamples(E);
    assert.equal(read.examples.length, 1);
    assert.deepEqual(read.warnings.map(w => w.file), ['E-2026-12-07-bad.md']);
    const ledger = await loadLedger(L);
    assert.deepEqual([ledger.decisions.map(d => d.meta.id), ledger.problems], [['D-2026-12-07-rule'], []]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('create: the folder is made on first write, never overwrites, and the same edit twice (or at once) is one file', async () => {
  const { dir, E } = await tmp();
  try {
    const first = await createExample(E, add({ before: '前の文。', after: '後の文。' }));
    assert.equal(first.created, true);
    assert.match(first.example.meta.id, /^E-2026-12-07-ex-[0-9a-f]{10}$/);
    // Spacing and width do not make it new.
    const again = await createExample(E, add({ before: '前の文。 ', after: '後の文。\n' }));
    assert.deepEqual([again.created, again.example.meta.id], [false, first.example.meta.id]);
    // Kept again on another day (another id), or under another name: still the same example.
    const nextDay = await createExample(E, add({ before: '前の文。', after: '後の文。', decided_at: '2026-12-09', slug: 'renamed' }));
    assert.deepEqual([nextDay.created, nextDay.example.meta.id], [false, first.example.meta.id]);
    // Two clicks at once still leave one file.
    const both = await Promise.all([createExample(E, add({ before: 'x', after: 'y' })), createExample(E, add({ before: 'x', after: 'y' }))]);
    assert.equal(both.filter(r => r.created).length, 1);
    assert.equal(both[0].example.meta.id, both[1].example.meta.id);
    // Another scope is another example; an explicit slug names the file; a taken slug moves on to -2.
    assert.equal((await createExample(E, add({ scope: 'medium', medium: 'essay' }))).created, true);
    const named = await createExample(E, add({ before: 'a', after: 'b', slug: 'mine' }));
    assert.equal(named.example.meta.id, 'E-2026-12-07-mine');
    assert.equal((await createExample(E, add({ before: 'c', after: 'd', slug: 'mine' }))).example.meta.id, 'E-2026-12-07-mine-2');
    assert.deepEqual((await readdir(E)).filter(n => !n.endsWith('.md')), [], 'no temporary file is left');
    assert.equal((await readdir(E)).length, 5);
    await assert.rejects(createExample(E, add({ before: 'z', after: 'z' })), /the same/);
    await assert.rejects(createExample(E, add({ slug: '../up', before: 'q', after: 'r' })), /slug/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('retire and restore: status lines only; restore gives back the same bytes; a retired one no longer blocks a new copy', async () => {
  const { dir, E } = await tmp();
  try {
    const { example } = await createExample(E, add());
    const id = example.meta.id, file = path.join(E, `${id}.md`);
    const original = await readFile(file, 'utf8');
    const retired = await retireExample(E, id, '2026-12-08');
    assert.deepEqual([retired.meta.status, retired.meta.retired_at], ['retired', '2026-12-08']);
    const retiredText = await readFile(file, 'utf8');
    assert.equal(retiredText, original.replace('status: active', 'status: retired\nretired_at: 2026-12-08'));
    await assert.rejects(retireExample(E, id, '2026-12-08'), (e: { status: number }) => e.status === 409);
    // While retired, the same edit can be kept again (as a new file) — the retired one is history.
    const copy = await createExample(E, add());
    assert.equal(copy.created, true);
    assert.notEqual(copy.example.meta.id, id);
    const restored = await restoreExample(E, id);
    assert.equal(restored.meta.status, 'active');
    assert.equal(await readFile(file, 'utf8'), original, 'retire then restore is byte-identical');
    await assert.rejects(restoreExample(E, id), (e: { status: number }) => e.status === 409);
    await assert.rejects(retireExample(E, '../etc', '2026-12-08'), (e: { status: number }) => e.status === 400);
    await assert.rejects(restoreExample(E, 'E-2026-12-07-none'), (e: { status: number }) => e.status === 404);
    // A file edited by hand with retired_at first in the frontmatter still restores, and no retired_at is left behind.
    await retireExample(E, id, '2026-12-08');
    const moved = (await readFile(file, 'utf8')).replace('\nretired_at: 2026-12-08', '').replace('---\n', '---\nretired_at: 2026-12-08\n');
    await writeFile(file, moved);
    assert.equal((await restoreExample(E, id)).meta.retired_at, undefined);
    assert.equal(await readFile(file, 'utf8'), original);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('examplesFor: active only, draft / medium / global, each newest first', async () => {
  const { dir, E } = await tmp();
  try {
    const mk = async (slug: string, at: string, over: Partial<NewExample>) => (await createExample(E, add({ slug, decided_at: at, before: slug, after: `${slug}!`, ...over }))).example.meta.id;
    await mk('g-old', '2026-12-01', {});
    await mk('g-new', '2026-12-05', {});
    await mk('m', '2026-12-02', { scope: 'medium', medium: 'essay' });
    await mk('m-other', '2026-12-02', { scope: 'medium', medium: 'news' });
    await mk('d', '2026-12-03', { scope: 'draft', draft: 'sample' });
    await mk('d-other', '2026-12-03', { scope: 'draft', draft: 'other' });
    const gone = await mk('g-gone', '2026-12-06', {});
    await retireExample(E, gone, '2026-12-07');
    const { examples } = await loadExamples(E);
    const g = examplesFor(examples, { draft: 'sample', medium: 'essay' });
    assert.deepEqual([g.draft, g.medium, g.global].map(l => l.map(e => e.meta.id)), [['E-2026-12-03-d'], ['E-2026-12-02-m'], ['E-2026-12-05-g-new', 'E-2026-12-01-g-old']]);
    assert.equal(examplesFor(examples, { draft: 'x', medium: null }).medium.length, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('context: with no examples the Markdown is exactly as before; with examples a Before → After section follows, draft first, capped', async () => {
  const { dir, L, E } = await tmp();
  try {
    await createDecision(L, { id: 'D-2026-12-07-rule', scope: 'global', kind: 'phrasing', status: 'active', decided_by: '著者', decided_at: '2026-12-07', source: 's', body: '言い切る。' });
    const o = { draftsRoot: drafts, ledgerDir: L, taskNotesDir: null };
    const without = await getContext(o, 'deciding-sample');
    const { decisions } = await loadLedger(L);
    assert.equal(without, renderContext(decisions, { draft: 'deciding-sample', medium: '解説記事' }));
    assert.doesNotMatch(without, /Golden|事例/);
    // An empty examples folder, and an example for another article, change nothing.
    await mkdir(E, { recursive: true });
    await createExample(E, add({ scope: 'draft', draft: 'writing-sample', before: '別', after: '別記事' }));
    assert.equal(await getContext(o, 'deciding-sample'), without);

    await createExample(E, add({ before: '前置きを削る。', after: '', source_title: '終電の設計', why: '要らない前置き。', linked_decision: 'D-2026-12-07-rule' }));
    await createExample(E, add({ scope: 'draft', draft: 'deciding-sample', before: '', after: '書き足した一文。' }));
    await createExample(E, add({ scope: 'medium', medium: '解説記事', before: 'らしい。', after: 'のだ。', decided_at: '2026-12-06' }));
    const md = await getContext(o, 'deciding-sample');
    assert.ok(md.startsWith(without.trimEnd()), 'the decisions part is unchanged');
    const section = md.slice(without.trimEnd().length);
    assert.match(section, /\n## 具体的な修正例（Golden Examples: Before → After）\n/);
    assert.match(section, /実例 3件（この原稿 1・掲載先 1・全体 1）/);
    assert.ok(section.indexOf('（この原稿）') < section.indexOf('（掲載先：解説記事）') && section.indexOf('（掲載先：解説記事）') < section.indexOf('（全体）'));
    assert.match(section, /Before:\n> 前置きを削る。\n\nAfter:\n> （削除）/);
    assert.match(section, /Before:\n> （なし・書き足し）\n\nAfter:\n> 書き足した一文。/);
    assert.match(section, /記事: 終電の設計/);
    assert.match(section, /関連するルール: D-2026-12-07-rule\n\nWhy: 要らない前置き。/);
    assert.doesNotMatch(section, /別記事/);

    // No decisions at all, examples still reach the agent.
    assert.match(renderContext([], { draft: 'deciding-sample', medium: null }, (await loadExamples(E)).examples), /ルールはありません。\n\n## 具体的な修正例/);

    // A bad file is named, the rest still read.
    await writeFile(path.join(E, 'E-2026-12-07-bad.md'), 'nope');
    assert.match(await getContext(o, 'deciding-sample'), /> 読み込めなかった修正例のファイル 1件\n> - E-2026-12-07-bad\.md：frontmatter/);
    await rm(path.join(E, 'E-2026-12-07-bad.md'));

    for (let i = 0; i < MAX_CONTEXT_EXAMPLES + 3; i++) {
      await createExample(E, add({ scope: 'medium', medium: '解説記事', before: `b${i}`, after: `a${i}`, decided_at: '2026-12-01' }));
    }
    const many = await getContext(o, 'deciding-sample');
    assert.equal(many.match(/^### E-/gm)!.length, MAX_CONTEXT_EXAMPLES);
    assert.match(many, /新しい順に 12件まで/);
    assert.ok(many.includes('（この原稿）'), 'the cap keeps the draft examples');
    const long = 'あ'.repeat(2000);
    await createExample(E, add({ scope: 'draft', draft: 'deciding-sample', before: long, after: 'い' }));
    assert.ok(!(await getContext(o, 'deciding-sample')).includes(long), 'a long text is cut for the prompt');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('examplesFor: matches SNS（X @sample_writer） and X（@sample_writer） in both directions while keeping distinct media isolated', async () => {
  const { dir, E } = await tmp();
  try {
    const mk = async (slug: string, at: string, medium: string) =>
      (await createExample(E, add({ scope: 'medium', medium, slug, decided_at: at, before: slug, after: `${slug}!` }))).example.meta.id;
    await mk('sns-x', '2026-12-04', 'SNS（X @sample_writer）');
    await mk('plain-x', '2026-12-05', 'X（@sample_writer）');
    await mk('zenn', '2026-12-06', 'Zenn');
    await mk('kotori', '2026-12-06', 'Kotori');
    await mk('journal', '2026-12-06', '文芸誌');

    const { examples } = await loadExamples(E);
    assert.deepEqual(
      examplesFor(examples, { draft: 'p', medium: 'SNS（X @sample_writer）' }).medium.map((e) => e.meta.id),
      ['E-2026-12-05-plain-x', 'E-2026-12-04-sns-x'],
    );
    assert.deepEqual(
      examplesFor(examples, { draft: 'p', medium: 'X（@sample_writer）' }).medium.map((e) => e.meta.id),
      ['E-2026-12-05-plain-x', 'E-2026-12-04-sns-x'],
    );
    assert.deepEqual(examplesFor(examples, { draft: 'z', medium: 'Zenn' }).medium.map((e) => e.meta.id), ['E-2026-12-06-zenn']);
    assert.deepEqual(examplesFor(examples, { draft: 'k', medium: 'Kotori' }).medium.map((e) => e.meta.id), ['E-2026-12-06-kotori']);
    assert.deepEqual(examplesFor(examples, { draft: 's', medium: '文芸誌' }).medium.map((e) => e.meta.id), ['E-2026-12-06-journal']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('renderContext: caps global fallback examples at MAX_GLOBAL_FALLBACK_EXAMPLES while letting draft+medium use up to MAX_CONTEXT_EXAMPLES', async () => {
  assert.equal(MAX_GLOBAL_FALLBACK_EXAMPLES, 3);
  const { dir, E } = await tmp();
  try {
    // 12 global examples with distinct dates so newest-first ordering is unambiguous.
    for (let i = 1; i <= 12; i++) {
      const day = String(i).padStart(2, '0');
      await createExample(E, add({ scope: 'global', slug: `g-${day}`, decided_at: `2026-12-${day}`, before: `gb-${day}`, after: `ga-${day}` }));
    }
    // 10 medium examples for Kotori, 12 medium examples for 文芸誌, 0 for Zenn.
    for (let i = 1; i <= 10; i++) {
      const day = String(i).padStart(2, '0');
      await createExample(E, add({ scope: 'medium', medium: 'Kotori', slug: `k-${day}`, decided_at: `2026-11-${day}`, before: `kb-${day}`, after: `ka-${day}` }));
    }
    for (let i = 1; i <= 12; i++) {
      const day = String(i).padStart(2, '0');
      await createExample(E, add({ scope: 'medium', medium: '文芸誌', slug: `p-${day}`, decided_at: `2026-10-${day}`, before: `pb-${day}`, after: `pa-${day}` }));
    }

    const { examples } = await loadExamples(E);

    // 0 medium examples (Zenn): only the 3 newest global examples are included, never 12.
    const zennMd = renderContext([], { draft: 'zenn-post', medium: 'Zenn' }, examples);
    const zennIds = [...zennMd.matchAll(/^### (E-[^\s（]+)/gm)].map((m) => m[1]);
    assert.deepEqual(zennIds, ['E-2026-12-12-g-12', 'E-2026-12-11-g-11', 'E-2026-12-10-g-10']);
    assert.match(zennMd, /実例 3件（この原稿 0・掲載先 0・全体 12、全体は新しい順に 3件まで）/);

    // 10 medium examples (Kotori): all 10 medium + min(3, 12 - 10) = 2 newest global = 12 total.
    const kotoriMd = renderContext([], { draft: 'kotori-post', medium: 'Kotori' }, examples);
    const kotoriIds = [...kotoriMd.matchAll(/^### (E-[^\s（]+)/gm)].map((m) => m[1]);
    assert.equal(kotoriIds.length, MAX_CONTEXT_EXAMPLES);
    assert.equal(kotoriIds.filter((id) => id.includes('-k-')).length, 10);
    assert.deepEqual(kotoriIds.slice(10), ['E-2026-12-12-g-12', 'E-2026-12-11-g-11']);
    assert.match(kotoriMd, /実例 12件（この原稿 0・掲載先 10・全体 12、新しい順に 12件まで）/);

    // 12 medium examples (文芸誌): all 12 medium + 0 global = 12 total.
    const journalMd = renderContext([], { draft: 'journal-post', medium: '文芸誌' }, examples);
    const journalIds = [...journalMd.matchAll(/^### (E-[^\s（]+)/gm)].map((m) => m[1]);
    assert.equal(journalIds.length, MAX_CONTEXT_EXAMPLES);
    assert.equal(journalIds.filter((id) => id.includes('-p-')).length, 12);
    assert.equal(journalIds.filter((id) => id.includes('-g-')).length, 0);
    assert.match(journalMd, /実例 12件（この原稿 0・掲載先 12・全体 12、新しい順に 12件まで）/);

    // 9 medium examples + 12 global: 9 medium + 3 global = 12 total (both caps hit).
    const nineKotori = examples.filter((e) => e.meta.id !== 'E-2026-11-01-k-01');
    const nineMd = renderContext([], { draft: 'kotori-post', medium: 'Kotori' }, nineKotori);
    const nineIds = [...nineMd.matchAll(/^### (E-[^\s（]+)/gm)].map((m) => m[1]);
    assert.equal(nineIds.length, MAX_CONTEXT_EXAMPLES);
    assert.equal(nineIds.filter((id) => id.includes('-k-')).length, 9);
    assert.deepEqual(nineIds.slice(9), ['E-2026-12-12-g-12', 'E-2026-12-11-g-11', 'E-2026-12-10-g-10']);
    assert.match(nineMd, /実例 12件（この原稿 0・掲載先 9・全体 12、新しい順に 12件まで・全体は 3件まで）/);

    // <= 3 global examples with 0 medium: all included, no cap note.
    const twoGlobal = examples.filter((e) => e.meta.id === 'E-2026-12-12-g-12' || e.meta.id === 'E-2026-12-11-g-11');
    const smallMd = renderContext([], { draft: 'zenn-post', medium: 'Zenn' }, twoGlobal);
    assert.match(smallMd, /実例 2件（この原稿 0・掲載先 0・全体 2）。/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
