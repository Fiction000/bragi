import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createDecision, decisionsByLayer, decisionsFor, getContext, getContextWithMedium, getDraft, listDrafts, loadLedger, renderContext, retireDecision, UnknownDraft, type Decision, type DecisionInput } from '../src/index.ts';

const run = promisify(execFile);
const drafts = path.resolve('test/fixtures/drafts');
const base = { status: 'active' as const, decided_by: '著者', decided_at: '2026-11-16', kind: 'fact' as const, source: 'synthetic#Q', check: { type: 'none' as const } };
const mk = (id: string, over: Partial<DecisionInput>): DecisionInput => ({ ...base, id, scope: 'draft', draft: 'deciding-sample', medium: null, body: `合成の判断 ${id}`, ...over });

async function ledger() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wle-ctx-'));
  const L = path.join(dir, 'ledger');
  await createDecision(L, mk('D-2026-11-16-g-q01', { scope: 'global', draft: null, body: '合成：全体の判断' }));
  await createDecision(L, mk('D-2026-11-16-m-q02', { scope: 'medium', draft: null, medium: '解説記事', body: '合成：解説記事の判断' }));
  await createDecision(L, mk('D-2026-11-16-other-medium', { scope: 'medium', draft: null, medium: '別の媒体', body: '合成：別媒体の判断' }));
  await createDecision(L, mk('D-2026-11-16-d-q03', { body: '合成：deciding-sample だけの判断' }));
  await createDecision(L, mk('D-2026-11-16-other-draft', { draft: 'writing-sample', body: '合成：別記事の判断' }));
  await createDecision(L, mk('D-2026-11-16-old', { scope: 'medium', draft: null, medium: '解説記事', body: '合成：取り消した判断' }));
  await retireDecision(L, 'D-2026-11-16-old', '2026-11-18');
  return { dir, L };
}

test('context: global + the medium + the draft, active only; another draft, another medium and retired ones stay out', async () => {
  const { dir, L } = await ledger();
  try {
    const { decisions } = await loadLedger(L);
    const g = decisionsFor(decisions, { draft: 'deciding-sample', medium: '解説記事' });
    assert.deepEqual([g.global, g.medium, g.draft].map((l) => l.map((d) => d.meta.id)), [['D-2026-11-16-g-q01'], ['D-2026-11-16-m-q02'], ['D-2026-11-16-d-q03']]);
    const other = decisionsFor(decisions, { draft: 'writing-sample', medium: '解説記事' });
    assert.deepEqual([other.global.length, other.medium.length, other.draft.map((d) => d.meta.id)], [1, 1, ['D-2026-11-16-other-draft']]);
    // A draft with no known medium gets no medium decisions at all.
    assert.equal(decisionsFor(decisions, { draft: 'x', medium: null }).medium.length, 0);
    const md = renderContext(decisions, { draft: 'deciding-sample', medium: '解説記事' });
    assert.match(md, /有効なルール 3件（共通 1・掲載先 1・この原稿 1）/);
    assert.ok(md.includes('合成：全体の判断') && md.includes('合成：解説記事の判断') && md.includes('合成：deciding-sample だけの判断'));
    assert.ok(!md.includes('別記事') && !md.includes('別媒体') && !md.includes('取り消した'));
    assert.match(renderContext([], { draft: 'x', medium: null }), /この原稿に適用されるルールはありません/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('service: list / get / context read the fixture drafts and the ledger; an unknown draft is an error that names the known ones', async () => {
  const { dir, L } = await ledger();
  try {
    const o = { draftsRoot: drafts, ledgerDir: L, taskNotesDir: null };
    const list = await listDrafts(o);
    assert.equal(list.drafts.length, 9);
    assert.deepEqual(list.drafts.find((d) => d.slug === 'deciding-sample')?.stage, 'awaiting-decision');
    assert.equal((await getDraft(o, 'deciding-sample')).medium, '解説記事');
    const md = await getContext(o, 'deciding-sample');
    assert.match(md, /有効なルール 3件/);
    await assert.rejects(getContext(o, 'nope'), (e: Error) => e instanceof UnknownDraft && /deciding-sample/.test(e.message));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('bragi context <draft> prints the same Markdown; an unknown draft exits 1 with a message', async () => {
  const { dir, L } = await ledger();
  try {
    const args = ['--drafts-root', drafts, '--ledger', L, '--tasknotes', path.join(dir, 'none')];
    const ok = await run('node', ['src/bragi.ts', 'context', 'deciding-sample', ...args]);
    assert.match(ok.stdout, /^# スタイルルール：deciding-sample に適用されるルール/);
    assert.match(ok.stdout, /共通 1・掲載先 1・この原稿 1/);
    await assert.rejects(run('node', ['src/bragi.ts', 'context', 'nope', ...args]), (e: { code: number; stderr: string }) => e.code === 1 && /unknown draft "nope"/.test(e.stderr));
    await assert.rejects(run('node', ['src/bragi.ts']), (e: { code: number }) => e.code === 2);
    const list = await run('node', ['src/bragi.ts', 'list', ...args]);
    assert.equal(list.stdout.trim().split('\n').length, 9);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('service: context reads a ledger with Vault metadata, and a refused file is listed with its reason', async () => {
  const { dir, L } = await ledger();
  try {
    await cp(path.resolve('test/fixtures/ledger-vault/D-2026-11-16-vault-q01.md'), path.join(L, 'D-2026-11-16-vault-q01.md'));
    const o = { draftsRoot: drafts, ledgerDir: L, taskNotesDir: null };
    const md = await getContext(o, 'deciding-sample');
    assert.match(md, /有効なルール 4件/);
    assert.match(md, /Vault のメタデータが付いた判断/);
    assert.doesNotMatch(md, /読み込めなかった/);
    await writeFile(path.join(L, 'D-2026-11-16-bad.md'), '---\nid: D-2026-11-16-bad\nsurprise: 1\n---\nx\n');
    const bad = await getContext(o, 'deciding-sample');
    assert.match(bad, /読み込めなかったルールのファイル 1件\n> - D-2026-11-16-bad\.md：.*unknown key surprise/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('context: organizes active decisions into Voice / Style / Audience layers, handles legacy fallback, and distinguishes observed vs inferred audience entries', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wle-ctx-3layer-'));
  const L = path.join(dir, 'ledger');
  try {
    // Legacy entries (no `layer`): phrasing -> voice, fact-policy -> style
    await createDecision(L, mk('D-2026-12-10-legacy-phrasing', { scope: 'global', draft: null, kind: 'phrasing', body: 'レガシー言い回しルール。' }));
    await createDecision(L, mk('D-2026-12-10-legacy-fact', { scope: 'global', draft: null, kind: 'fact-policy', body: 'レガシー事実規律ルール。' }));
    // Explicit 3-layer entries
    await createDecision(L, mk('D-2026-12-12-voice', { scope: 'medium', draft: null, medium: '解説記事', kind: 'phrasing', layer: 'voice', body: '語尾を言い切る。' }));
    await createDecision(L, mk('D-2026-12-12-style', { scope: 'draft', draft: 'deciding-sample', kind: 'structure', layer: 'style', body: 'ネタバレ境界を冒頭で明示する。' }));
    await createDecision(L, mk('D-2026-12-12-aud-obs', {
      scope: 'global', draft: null, kind: 'structure', layer: 'audience',
      evidence_status: 'observed', evidence_source: '読者アンケート 2026-12', evidence_date: '2026-12-10',
      body: '読者は設定例を先に求める。',
    }));
    await createDecision(L, mk('D-2026-12-12-aud-inf', {
      scope: 'global', draft: null, kind: 'structure', layer: 'audience',
      evidence_status: 'inferred', source: 'drafts/deciding-sample/editor-run/v1#E00',
      body: '読者は用語の前提がないかもしれない。',
    }));

    const { decisions } = await loadLedger(L);
    const byLayer = decisionsByLayer(decisions, { draft: 'deciding-sample', medium: '解説記事' });
    assert.deepEqual(byLayer.voice.map(d => d.meta.id), ['D-2026-12-10-legacy-phrasing', 'D-2026-12-12-voice']);
    assert.deepEqual(byLayer.style.map(d => d.meta.id), ['D-2026-12-10-legacy-fact', 'D-2026-12-12-style']);
    assert.deepEqual(byLayer.audience.map(d => d.meta.id), ['D-2026-12-12-aud-inf', 'D-2026-12-12-aud-obs']);

    const md = renderContext(decisions, { draft: 'deciding-sample', medium: '解説記事' });
    assert.match(md, /層別: Voice 2・Style 2・Audience 2/);
    const vPos = md.indexOf('## Voice（');
    const sPos = md.indexOf('## Style（');
    const aPos = md.indexOf('## Audience（');
    assert.ok(vPos > 0 && sPos > vPos && aPos > sPos, 'sections must appear in Voice -> Style -> Audience order');
    assert.match(md, /観測事実（observed）と推測（inferred）を区別して扱うこと/);
    assert.match(md, /D-2026-12-12-aud-obs[^]*観測事実 \/ observed[^]*出典: 読者アンケート 2026-12　観測日: 2026-12-10/);
    assert.match(md, /D-2026-12-12-aud-inf[^]*推測 \/ inferred[^]*推測（inferred・未観測の仮説。確定事実として扱わない）/);

    // Defense-in-depth: even a tampered Decision bypassing schema validation cannot render as observed without valid source + date.
    const tampered: Decision = {
      file: '/x/D-2026-12-12-tampered.md',
      body: '未検証の推測。',
      meta: {
        id: 'D-2026-12-12-tampered', scope: 'global', medium: null, draft: null, kind: 'structure', layer: 'audience',
        evidence_status: 'observed', evidence_source: 'E00', evidence_date: '2026-12-12',
        status: 'active', decided_by: '著者', decided_at: '2026-12-12', source: 'drafts/x#E00', check: { type: 'none' },
      },
    };
    const tamperedMd = renderContext([tampered], { draft: 'deciding-sample', medium: '解説記事' });
    assert.match(tamperedMd, /D-2026-12-12-tampered（共通・structure・推測 \/ inferred）/);
    assert.doesNotMatch(tamperedMd, /D-2026-12-12-tampered（[^）]*観測事実/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('context: decisionsFor matches SNS（X @sample_writer） and X（@sample_writer） in both directions while keeping distinct media isolated', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wle-ctx-medium-alias-'));
  const L = path.join(dir, 'ledger');
  try {
    await createDecision(L, mk('D-2026-12-10-sns-x', { scope: 'medium', draft: null, medium: 'SNS（X @sample_writer）', body: 'X投稿は1段落を短く切る。' }));
    await createDecision(L, mk('D-2026-12-11-plain-x', { scope: 'medium', draft: null, medium: 'X（@sample_writer）', body: '冒頭1文目で論点を置く。' }));
    await createDecision(L, mk('D-2026-12-11-zenn', { scope: 'medium', draft: null, medium: 'Zenn', body: 'Zenn向けコード例を載せる。' }));
    await createDecision(L, mk('D-2026-12-11-kotori', { scope: 'medium', draft: null, medium: 'Kotori', body: 'Kotori向けトーン。' }));
    await createDecision(L, mk('D-2026-12-11-journal', { scope: 'medium', draft: null, medium: '文芸誌', body: '文芸誌向けトーン。' }));
    await createDecision(L, mk('D-2026-12-11-site', { scope: 'medium', draft: null, medium: 'example.dev', body: 'example.dev向けトーン。' }));

    const { decisions } = await loadLedger(L);
    const snsTarget = decisionsFor(decisions, { draft: 'x-post', medium: 'SNS（X @sample_writer）' });
    assert.deepEqual(snsTarget.medium.map((d) => d.meta.id), ['D-2026-12-10-sns-x', 'D-2026-12-11-plain-x']);

    const xTarget = decisionsFor(decisions, { draft: 'x-post', medium: 'X（@sample_writer）' });
    assert.deepEqual(xTarget.medium.map((d) => d.meta.id), ['D-2026-12-10-sns-x', 'D-2026-12-11-plain-x']);

    assert.deepEqual(decisionsFor(decisions, { draft: 'z', medium: 'Zenn' }).medium.map((d) => d.meta.id), ['D-2026-12-11-zenn']);
    assert.deepEqual(decisionsFor(decisions, { draft: 'k', medium: 'Kotori' }).medium.map((d) => d.meta.id), ['D-2026-12-11-kotori']);
    assert.deepEqual(decisionsFor(decisions, { draft: 'p', medium: '文芸誌' }).medium.map((d) => d.meta.id), ['D-2026-12-11-journal']);
    assert.deepEqual(decisionsFor(decisions, { draft: 'd', medium: 'example.dev' }).medium.map((d) => d.meta.id), ['D-2026-12-11-site']);

    const md = renderContext(decisions, { draft: 'x-post', medium: 'X（@sample_writer）' });
    assert.match(md, /有効なルール 2件（共通 0・掲載先 2・この原稿 0）/);
    assert.ok(md.includes('D-2026-12-10-sns-x') && md.includes('D-2026-12-11-plain-x'));
    assert.ok(!md.includes('D-2026-12-11-zenn') && !md.includes('D-2026-12-11-kotori') && !md.includes('D-2026-12-11-journal'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('getContextWithMedium(allowUnknownDraft): rejects missing/unmounted draftsRoot parent while allowing missing drafts/ under an existing vault', async () => {
  const { dir, L } = await ledger();
  try {
    // 1. Explicit --drafts-root whose parent does NOT exist -> must throw ENOENT instead of silently returning 未登録原稿.
    const unmountedDrafts = path.join(dir, 'unmounted-parent', 'drafts');
    await assert.rejects(
      () => getContextWithMedium({ draftsRoot: unmountedDrafts, ledgerDir: L, taskNotesDir: null }, 'planned-post', { allowUnknownDraft: true }),
      (e: NodeJS.ErrnoException) => e.code === 'ENOENT',
    );

    // 2. Parent vault exists, drafts/ folder not created yet -> succeeds with pre-draft global context.
    const existingVault = path.join(dir, 'empty-vault');
    await mkdir(existingVault, { recursive: true });
    const ok = await getContextWithMedium(
      { draftsRoot: path.join(existingVault, 'drafts'), ledgerDir: L, taskNotesDir: null },
      'planned-post',
      { allowUnknownDraft: true, medium: '解説記事' },
    );
    assert.match(ok.text, /planned-post（未登録原稿・事前コンテキスト）/);
    assert.match(ok.text, /D-2026-11-16-g-q01/);
    assert.match(ok.text, /D-2026-11-16-m-q02/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('getContextWithMedium(allowUnknownDraft): brand-new plain vault without .bragi/ succeeds, nonexistent plain vault still throws, and blank slug requires allowUnknownDraft', async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'wle-ctx-plain-')));
  const prevEnv = {
    BRAGI_CONFIG: process.env.BRAGI_CONFIG,
    BRAGI_VAULT: process.env.BRAGI_VAULT,
    BRAGI_DRAFTS: process.env.BRAGI_DRAFTS,
    BRAGI_LEDGER: process.env.BRAGI_LEDGER,
  };
  const restoreEnv = () => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    delete process.env.BRAGI_VAULT;
    delete process.env.BRAGI_DRAFTS;
    delete process.env.BRAGI_LEDGER;

    // 1. Brand-new empty plain vault (no .bragi/ directory at all yet) -> succeeds with 0 rules.
    const plainVault = path.join(dir, 'fresh-plain');
    await mkdir(plainVault, { recursive: true });
    const cfg = path.join(dir, 'bragi.config.json');
    await writeFile(cfg, JSON.stringify({ layout: 'plain', vault: plainVault }));
    process.env.BRAGI_CONFIG = cfg;

    const ok = await getContextWithMedium({}, 'planned-draft', { allowUnknownDraft: true, medium: 'blog' });
    assert.match(ok.text, /planned-draft（未登録原稿・事前コンテキスト）/);
    assert.equal(ok.medium, 'blog');
    assert.match(ok.text, /有効なルール 0件/);

    // 2. Nonexistent plain vault -> still throws ENOENT (never masked as pre-draft context).
    const missingCfg = path.join(dir, 'bragi-missing.config.json');
    await writeFile(missingCfg, JSON.stringify({ layout: 'plain', vault: path.join(dir, 'no-such-vault') }));
    process.env.BRAGI_CONFIG = missingCfg;
    await assert.rejects(
      () => getContextWithMedium({}, 'planned-draft', { allowUnknownDraft: true, medium: 'blog' }),
      (e: NodeJS.ErrnoException) => e.code === 'ENOENT',
    );

    // 3. Omitted / blank slug without allowUnknownDraft -> throws UnknownDraft.
    process.env.BRAGI_CONFIG = cfg;
    await assert.rejects(() => getContextWithMedium({}, undefined), UnknownDraft);
    await assert.rejects(() => getContextWithMedium({}, '   '), UnknownDraft);
  } finally {
    restoreEnv();
    await rm(dir, { recursive: true, force: true });
  }
});
