import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createDecision, createExample, examplesDirFor, retireDecision, retireExample } from '@wle/core';

const mcpPkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
const server = path.resolve('src/server.ts');
const fixtureDrafts = path.resolve('../../packages/core/test/fixtures/drafts');
const text = (r: any) => r.content[0].text as string;

async function connect(args: string[], env?: Record<string, string>) {
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StdioClientTransport({ command: 'node', args: [server, ...args], env, stderr: 'pipe' }));
  return client;
}
async function snapshot(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...await snapshot(p));
    else { const s = await stat(p); out.push(`${p} ${s.size} ${s.mtimeMs}`); }
  }
  return out.sort();
}

test('mcp over stdio: the five reads plus propose_decision (the only write); results come from the files', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wle-mcp-'));
  try {
    await cp(fixtureDrafts, path.join(dir, 'drafts'), { recursive: true });
    const L = path.join(dir, 'ledger');
    const d = (id: string, over: object) => createDecision(L, { id, scope: 'draft', draft: 'deciding-sample', medium: null, kind: 'fact', status: 'active', decided_by: '著者', decided_at: '2026-11-16', source: 's', body: `合成 ${id}`, ...over } as never);
    await d('D-2026-11-16-m-q02', { scope: 'medium', draft: null, medium: '解説記事' });
    await d('D-2026-11-16-d-q01', {});
    await d('D-2026-11-16-x-q01', { draft: 'writing-sample' });
    await d('D-2026-11-16-old', { scope: 'medium', draft: null, medium: '解説記事' });
    await retireDecision(L, 'D-2026-11-16-old', '2026-11-18');
    const before = await snapshot(dir);

    const client = await connect(['--drafts-root', path.join(dir, 'drafts'), '--ledger', L, '--tasknotes', path.join(dir, 'none')]);
    try {
      assert.deepEqual(client.getServerVersion(), { name: 'writing-local-editor', version: mcpPkg.version });
      const tools = (await client.listTools()).tools;
      assert.deepEqual(tools.map(t => t.name).sort(), ['get_candidates', 'get_context', 'get_draft', 'get_recurrence', 'list_drafts', 'propose_decision', 'submit_draft']);
      assert.ok(tools.filter(t => t.name !== 'propose_decision' && t.name !== 'submit_draft').every(t => t.annotations?.readOnlyHint === true), 'the five reads stay read-only');
      assert.equal(tools.find(t => t.name === 'propose_decision')!.annotations?.readOnlyHint, false);
      assert.equal(tools.find(t => t.name === 'submit_draft')!.annotations?.readOnlyHint, false);

      const list = JSON.parse(text(await client.callTool({ name: 'list_drafts', arguments: {} })));
      assert.equal(list.drafts.length, 9);
      assert.equal(list.drafts.find((x: any) => x.slug === 'deciding-sample').stage, 'awaiting-decision');

      const draft = JSON.parse(text(await client.callTool({ name: 'get_draft', arguments: { slug: 'deciding-sample' } })));
      assert.deepEqual([draft.slug, draft.medium, draft.openDecisions], ['deciding-sample', '解説記事', 3]);

      const ctx = text(await client.callTool({ name: 'get_context', arguments: { slug: 'deciding-sample' } }));
      assert.match(ctx, /有効なルール 2件（共通 0・掲載先 1・この原稿 1）/);
      assert.ok(ctx.includes('D-2026-11-16-m-q02') && ctx.includes('D-2026-11-16-d-q01'));
      assert.ok(!ctx.includes('x-q01') && !ctx.includes('D-2026-11-16-old'));

      const cand = text(await client.callTool({ name: 'get_candidates', arguments: { slug: 'deciding-sample' } }));
      assert.match(cand, /質問 3件：ルールに未追加で回答あり 0・未追加で回答なし 3・ルールに追加済み 0/);
      assert.ok(['Q01', 'Q02', 'Q03'].every((q) => cand.includes(`## ${q}（未追加・回答なし）`)));
      const rec = text(await client.callTool({ name: 'get_recurrence', arguments: {} }));
      assert.match(rec, /^# 再発の数/);
      assert.match(rec, /有効な判断 3件と照合/);
      const recOne = await client.callTool({ name: 'get_recurrence', arguments: { slug: 'nope' } });
      assert.deepEqual([recOne.isError, /unknown draft "nope"/.test(text(recOne))], [true, true]);
      assert.equal(((await client.callTool({ name: 'get_candidates', arguments: { slug: 'nope' } })) as any).isError, true);

      const preDraft = await client.callTool({ name: 'get_context', arguments: { slug: 'nope' } });
      assert.ok(!(preDraft as any).isError, text(preDraft));
      assert.match(text(preDraft), /事前コンテキスト/);
      assert.equal(((await client.callTool({ name: 'get_draft', arguments: {} })) as any).isError, true);
    } finally { await client.close(); }
    assert.deepEqual(await snapshot(dir), before, 'serving reads changed nothing');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('propose_decision over stdio: writes one candidate in the proposals folder only; the ledger and every read are unchanged; duplicates and bad input write nothing; there is no way to adopt', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wle-mcp-prop-'));
  try {
    await cp(fixtureDrafts, path.join(dir, 'drafts'), { recursive: true });
    const L = path.join(dir, 'ledger');
    const P = path.join(dir, 'proposals');
    await createDecision(L, { id: 'D-2026-11-16-d-q01', scope: 'draft', draft: 'deciding-sample', medium: null, kind: 'fact', status: 'active', decided_by: '著者', decided_at: '2026-11-16', source: 's', body: '既存の判断。' } as never);
    const ledgerBefore = await snapshot(L);
    const args = { slug: 'no-feelings', proposed_by: 'mcp-test-agent', draft: 'deciding-sample', kind: 'fact', source: 'drafts/deciding-sample/copy-review-report-sample.md#Q01', body: '確認表にない心情は書かない。' };
    const client = await connect(['--drafts-root', path.join(dir, 'drafts'), '--ledger', L, '--tasknotes', path.join(dir, 'none')]);
    try {
      const ctxBefore = text(await client.callTool({ name: 'get_context', arguments: { slug: 'deciding-sample' } }));
      const names = (await client.listTools()).tools.map(t => t.name);
      assert.ok(!names.some(n => /adopt|reject|retire|ledger|decide/.test(n.replace('propose_decision', ''))), `no tool adopts, rejects or writes the ledger: ${names}`);

      const r = await client.callTool({ name: 'propose_decision', arguments: args });
      assert.ok(!(r as any).isError, text(r));
      assert.match(text(r), /ルール案を作りました：P-\d{4}-\d{2}-\d{2}-no-feelings（pending、draft deciding-sample/);
      const written = await readdir(P);
      assert.equal(written.length, 1);
      const file = await readFile(path.join(P, written[0]), 'utf8');
      assert.match(file, /^proposed_by: mcp-test-agent$/m);
      assert.match(file, /^status: pending$/m);
      assert.match(file, /^scope: draft$/m);
      assert.deepEqual(await snapshot(L), ledgerBefore, 'the ledger folder is untouched');
      assert.equal(text(await client.callTool({ name: 'get_context', arguments: { slug: 'deciding-sample' } })), ctxBefore, 'the proposal is not in the brief context');

      // same wording (any slug, agent): the existing proposal comes back, no new file
      const dup = await client.callTool({ name: 'propose_decision', arguments: { ...args, slug: 'again', proposed_by: 'someone-else' } });
      assert.match(text(dup), /同じ内容のルール案が既にあります.*P-\d{4}-\d{2}-\d{2}-no-feelings/);
      assert.deepEqual(await readdir(P), written);

      // refused: scope=draft without an article, an unknown article, a medium scope without a medium, an empty text
      for (const bad of [{ draft: undefined }, { draft: 'no-such-article' }, { scope: 'medium', draft: undefined }, { slug: 'empty', body: ' ' }, { slug: 'Bad Slug' }]) {
        const e = await client.callTool({ name: 'propose_decision', arguments: { ...args, slug: 'refused', body: '別の文言。', ...bad } });
        assert.equal((e as any).isError, true, JSON.stringify(bad));
      }
      assert.deepEqual(await readdir(P), written, 'nothing was written by the refused calls');
      assert.deepEqual(await snapshot(L), ledgerBefore);

      // a medium-scope proposal is possible when asked for explicitly
      const m = await client.callTool({ name: 'propose_decision', arguments: { ...args, slug: 'medium-one', scope: 'medium', draft: undefined, medium: '解説記事', body: '媒体への提案。' } });
      assert.ok(!(m as any).isError, text(m));
      assert.equal((await readdir(P)).length, 2);
    } finally { await client.close(); }
    assert.deepEqual(await snapshot(L), ledgerBefore);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('get_context over stdio: golden examples for the article follow the decisions; none (or no folder) leaves the text as it was; a bad file never fails the call', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wle-mcp-ex-'));
  try {
    await cp(fixtureDrafts, path.join(dir, 'drafts'), { recursive: true });
    const L = path.join(dir, 'ledger'), E = examplesDirFor(L);
    await createDecision(L, { id: 'D-2026-11-16-d-q01', scope: 'draft', draft: 'deciding-sample', medium: null, kind: 'fact', status: 'active', decided_by: '著者', decided_at: '2026-11-16', source: 's', body: '既存の判断。' } as never);
    const client = await connect(['--drafts-root', path.join(dir, 'drafts'), '--ledger', L, '--tasknotes', path.join(dir, 'none')]);
    const ctx = async () => text(await client.callTool({ name: 'get_context', arguments: { slug: 'deciding-sample' } }));
    try {
      const plain = await ctx();
      assert.doesNotMatch(plain, /Golden|事例/);
      const ex = (over: object) => createExample(E, { scope: 'global', decided_by: '著者', decided_at: '2026-12-07', source: 's', before: 'b', after: 'a', ...over } as never);
      await ex({ scope: 'draft', draft: 'writing-sample', before: '別記事の文。', after: '別記事の直し。' });
      const gone = await ex({ before: '取り消した文。', after: '取り消した直し。' });
      await retireExample(E, gone.example.meta.id, '2026-12-07');
      assert.equal(await ctx(), plain, 'examples for another article, and retired ones, change nothing');

      await ex({ scope: 'draft', draft: 'deciding-sample', before: '前置きを削る。', after: '', source_title: '合成の記事', why: '要らない。' });
      await ex({ scope: 'medium', medium: '解説記事', before: 'らしい。', after: 'のだ。' });
      const withExamples = await ctx();
      assert.ok(withExamples.startsWith(plain.trimEnd()), 'the decisions part is unchanged');
      assert.match(withExamples, /## 具体的な修正例（Golden Examples: Before → After）/);
      assert.match(withExamples, /実例 2件（この原稿 1・掲載先 1・共通 0）/);
      assert.match(withExamples, /原稿: 合成の記事\n\nBefore:\n> 前置きを削る。\n\nAfter:\n> （削除）\n\nWhy: 要らない。/);
      assert.doesNotMatch(withExamples, /別記事|取り消した/);

      await writeFile(path.join(E, 'E-2026-12-07-broken.md'), 'not an example');
      const r = await client.callTool({ name: 'get_context', arguments: { slug: 'deciding-sample' } });
      assert.ok(!(r as any).isError);
      assert.match(text(r), /読み込めなかった修正例のファイル 1件/);
    } finally { await client.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('MCP get_context & propose_decision: 3-layer output with Audience observed/inferred distinction and promotion guard', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wle-mcp-3layer-'));
  try {
    await cp(fixtureDrafts, path.join(dir, 'drafts'), { recursive: true });
    const L = path.join(dir, 'ledger');
    await createDecision(L, { id: 'D-2026-12-12-v1', scope: 'global', draft: null, medium: null, kind: 'phrasing', layer: 'voice', status: 'active', decided_by: '著者', decided_at: '2026-12-12', source: 's', body: '文末は言い切る。' } as never);
    await createDecision(L, { id: 'D-2026-12-12-s1', scope: 'global', draft: null, medium: null, kind: 'fact-policy', layer: 'style', status: 'active', decided_by: '著者', decided_at: '2026-12-12', source: 's', body: '根拠のない比較は書かない。' } as never);
    await createDecision(L, { id: 'D-2026-12-12-a1', scope: 'global', draft: null, medium: null, kind: 'structure', layer: 'audience', evidence_status: 'observed', evidence_source: '読者アンケート 2026-12', evidence_date: '2026-12-10', status: 'active', decided_by: '著者', decided_at: '2026-12-12', source: 's', body: '読者は設定例を先に見たがる。' } as never);
    await createDecision(L, { id: 'D-2026-12-12-a2', scope: 'global', draft: null, medium: null, kind: 'structure', layer: 'audience', evidence_status: 'inferred', status: 'active', decided_by: '著者', decided_at: '2026-12-12', source: 'drafts/deciding-sample/run/v1#E00', body: '初学者は専門用語に詰まりやすい想定。' } as never);

    const client = await connect(['--drafts-root', path.join(dir, 'drafts'), '--ledger', L, '--tasknotes', path.join(dir, 'none')]);
    try {
      const ctx = text(await client.callTool({ name: 'get_context', arguments: { slug: 'deciding-sample' } }));
      assert.match(ctx, /層別: Voice 1・Style 1・Audience 2/);
      assert.match(ctx, /## Voice（/);
      assert.match(ctx, /## Style（/);
      assert.match(ctx, /## Audience（/);
      assert.match(ctx, /D-2026-12-12-a1[^]*観測事実 \/ observed[^]*出典: 読者アンケート 2026-12　観測日: 2026-12-10/);
      assert.match(ctx, /D-2026-12-12-a2[^]*推測 \/ inferred/);

      // Proposing an unbacked observed audience rule over MCP is refused.
      const refused = await client.callTool({
        name: 'propose_decision',
        arguments: {
          slug: 'bad-observed', proposed_by: 'mcp-agent', scope: 'global', kind: 'structure', layer: 'audience',
          evidence_status: 'observed', evidence_source: '推測', evidence_date: '2026-12-12',
          source: 'drafts/deciding-sample/run/v1#E00', body: '読者は長い前置きを嫌う。',
        },
      });
      assert.equal((refused as any).isError, true);

      // Proposing an inferred audience rule over MCP succeeds.
      const ok = await client.callTool({
        name: 'propose_decision',
        arguments: {
          slug: 'ok-inferred', proposed_by: 'mcp-agent', scope: 'global', kind: 'structure', layer: 'audience',
          evidence_status: 'inferred', source: 'drafts/deciding-sample/run/v1#E00', body: '読者は長い前置きを嫌う想定。',
        },
      });
      assert.ok(!(ok as any).isError, text(ok));
    } finally { await client.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('MCP get_context works without an existing slug (omitted or unknown slug + optional medium) while keeping known slugs unchanged', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wle-mcp-predraft-'));
  try {
    await cp(fixtureDrafts, path.join(dir, 'drafts'), { recursive: true });
    const L = path.join(dir, 'ledger');
    const E = examplesDirFor(L);
    await createDecision(L, { id: 'D-2026-12-19-g1', scope: 'global', draft: null, medium: null, kind: 'phrasing', status: 'active', decided_by: '著者', decided_at: '2026-12-19', source: 's', body: '全体ルール：結論を先に出す。' } as never);
    await createDecision(L, { id: 'D-2026-12-19-m1', scope: 'medium', draft: null, medium: 'Zenn', kind: 'structure', status: 'active', decided_by: '著者', decided_at: '2026-12-19', source: 's', body: 'Zennルール：最小再現コードを載せる。' } as never);
    await createDecision(L, { id: 'D-2026-12-19-m2', scope: 'medium', draft: null, medium: 'Blog', kind: 'structure', status: 'active', decided_by: '著者', decided_at: '2026-12-19', source: 's', body: 'Blog専用ルール。' } as never);
    await createDecision(L, { id: 'D-2026-12-19-d1', scope: 'draft', draft: 'deciding-sample', medium: null, kind: 'fact', status: 'active', decided_by: '著者', decided_at: '2026-12-19', source: 's', body: '既存原稿専用ルール。' } as never);
    await createExample(E, { scope: 'global', medium: null, draft: null, decided_by: '著者', decided_at: '2026-12-19', source: 's', before: '冗長な前置き。', after: '結論から入る。' } as never);
    await createExample(E, { scope: 'medium', medium: 'Zenn', draft: null, decided_by: '著者', decided_at: '2026-12-19', source: 's', before: '説明だけ。', after: 'コード例付き。' } as never);

    const client = await connect(['--drafts-root', path.join(dir, 'drafts'), '--ledger', L, '--tasknotes', path.join(dir, 'none')]);
    try {
      // 1. Omitted slug -> global rules + global golden examples, pre-draft header
      const globalOnly = await client.callTool({ name: 'get_context', arguments: {} });
      assert.ok(!(globalOnly as any).isError, text(globalOnly));
      const gText = text(globalOnly);
      assert.match(gText, /共通ルール（事前コンテキスト）/);
      assert.match(gText, /D-2026-12-19-g1/);
      assert.match(gText, /結論から入る。/);
      assert.doesNotMatch(gText, /D-2026-12-19-m1|D-2026-12-19-d1/);

      // 2. Omitted slug + medium -> global + medium-matched rules & golden examples
      const withMedium = await client.callTool({ name: 'get_context', arguments: { medium: 'Zenn' } });
      assert.ok(!(withMedium as any).isError, text(withMedium));
      const mText = text(withMedium);
      assert.match(mText, /共通ルール（事前コンテキスト）/);
      assert.match(mText, /D-2026-12-19-g1/);
      assert.match(mText, /D-2026-12-19-m1/);
      assert.match(mText, /コード例付き。/);
      assert.doesNotMatch(mText, /D-2026-12-19-m2|D-2026-12-19-d1/);

      // 3. Unknown (planned) slug + medium -> pre-draft header naming planned slug, global + medium rules
      const planned = await client.callTool({ name: 'get_context', arguments: { slug: 'future-zenn-post', medium: 'Zenn' } });
      assert.ok(!(planned as any).isError, text(planned));
      const pText = text(planned);
      assert.match(pText, /future-zenn-post（未登録原稿・事前コンテキスト）/);
      assert.match(pText, /D-2026-12-19-g1/);
      assert.match(pText, /D-2026-12-19-m1/);
      assert.doesNotMatch(pText, /unknown draft/i);

      // 4. Known slug keeps exact existing header and behavior
      const known = await client.callTool({ name: 'get_context', arguments: { slug: 'deciding-sample' } });
      assert.ok(!(known as any).isError, text(known));
      const kText = text(known);
      assert.match(kText, /^# スタイルルール：deciding-sample に適用されるルール/m);
      assert.match(kText, /D-2026-12-19-d1/);
    } finally { await client.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('MCP get_context filters rules and examples by register before a draft exists', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wle-mcp-register-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ledger = path.join(dir, 'ledger');
  const common = { scope: 'medium', medium: 'SNS（X @sample_writer）', decided_by: '著者', decided_at: '2026-12-01', source: 'synthetic' } as const;
  for (const register of ['r1-reflection', 'r3-discovery'] as const) {
    await createDecision(ledger, { ...common, register, id: 'D-2026-12-01-' + register, status: 'active', kind: 'phrasing', body: 'rule-' + register });
    await createExample(examplesDirFor(ledger), { ...common, register: [register], before: 'before', after: 'example-' + register });
  }
  const config = path.join(dir, 'bragi.config.json');
  await writeFile(config, JSON.stringify({ mediumAliases: { 'x-personal': ['x', 'X（@sample_writer）'] } }));
  const client = await connect(['--drafts-root', fixtureDrafts, '--ledger', ledger], { BRAGI_CONFIG: config });
  try {
    const response = await client.callTool({ name: 'get_context', arguments: { medium: 'x', register: 'r1-reflection' } });
    assert.ok(!response.isError, text(response));
    assert.match(text(response), /rule-r1-reflection[^]*example-r1-reflection/);
    assert.doesNotMatch(text(response), /r3-discovery/);
  } finally { await client.close(); }
});
