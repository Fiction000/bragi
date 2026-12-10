// One library with everything the wave 3 checks look at: the drafts fixture, a ledger holding every kind in every scope (one
// retired), examples (one with Markdown marks), waiting proposals, and an article with a long title, two protected blocks,
// several sections and notes in the right margin.
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDecision, createExample, examplesDirFor, proposalsDirFor, proposeDecision } from '@wle/core';
// @ts-expect-error a plain .mjs module without types
import { createEditorServer } from '../../server.mjs';

export const ARTICLE = [
  '# 終電の設計',
  '',
  '最初の段落です。駅へ向かう道で、終電の時刻を確かめる人の背中を見ていました。',
  '',
  '<!-- 編集メモ：ここは触らない -->',
  '',
  '## 時刻表の読み方',
  '',
  '二つ目の段落です。時刻表は編んだ人の目的で中身が変わります。',
  '',
  '> [!NOTE]',
  '> 注記のブロックはそのまま残ります。',
  '',
  '三つ目の段落です。'.repeat(6),
  '',
  '## 乗り換え',
  '',
  '四つ目の段落です。'.repeat(8),
  '',
  '五つ目の段落です。'.repeat(8),
  '',
  '### 帰り道',
  '',
  '六つ目の段落です。'.repeat(8),
  '',
  '七つ目の段落です。'.repeat(8),
  '',
].join('\n');

const KINDS = ['phrasing', 'structure', 'fact', 'fact-policy', 'tag-policy'] as const;

export type Library = { origin: string; led: string; tmp: string; editor: string; close: () => Promise<void> };

export async function openLibrary(): Promise<Library> {
  // A review endpoint is configured (never reached here), so the section actions are offered.
  const env = { url: process.env.BRAGI_HERMES_API_URL, key: process.env.BRAGI_HERMES_API_KEY };
  process.env.BRAGI_HERMES_API_URL = 'http://127.0.0.1:9'; process.env.BRAGI_HERMES_API_KEY = 'fake';
  const restoreEnv = () => {
    if (env.url === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = env.url;
    if (env.key === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = env.key;
  };
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-wave3-'));
  const drafts = path.join(tmp, 'drafts');
  await cp(path.resolve(import.meta.dirname, '../../../../packages/core/test/fixtures/drafts'), drafts, { recursive: true });
  await writeFile(path.join(drafts, 'editing-sample/editor-run/05_final/e.md'), ARTICLE);
  await writeFile(path.join(drafts, 'editing-sample/editor-run/editor-targets.json'), JSON.stringify({ targets: [{ id: 'editing-v1', title: 'AIと一緒に書いた記事を、最後に人が読み直すための長い題名', medium: 'エッセイ', version: '第1稿', source: '05_final/e.md' }] }));
  const led = path.join(tmp, 'ledger');
  const base = { status: 'active' as const, decided_by: '著者', decided_at: '2026-11-16' };
  let n = 0;
  for (const kind of KINDS) {
    for (const scope of ['global', 'medium', 'draft'] as const) {
      n += 1;
      await createDecision(led, { ...base, id: `D-2026-11-16-w${n}`, scope, medium: scope === 'medium' ? 'エッセイ' : null, ...(scope === 'draft' ? { draft: 'editing-sample' } : {}), kind, source: `synthetic#Q${n}`, body: `合成${n}：「らしい」で逃げずに言い切る。理由まで一文で書くと、次のレビューが同じ直しを繰り返さずに済む。` } as never);
    }
  }
  await createDecision(led, { ...base, status: 'retired', retired_at: '2026-11-20', id: 'D-2026-11-16-old', scope: 'global', medium: null, kind: 'phrasing', source: 'synthetic#Q99', body: '合成：取り消した判断。' } as never);
  const examples = examplesDirFor(led);
  const example = (over: Record<string, unknown>) => createExample(examples, { scope: 'global', decided_by: '著者', decided_at: '2026-12-07', source: 'drafts/editing-sample/editor-run/editing-v1#E00', source_title: '終電の設計', before: '前の文。', after: '後の文。', ...over } as never);
  await example({ before: '#### 参照中の修正事例', after: '- **言い切る**形に直した', why: '見出しを文にする。' });
  await example({ scope: 'medium', medium: 'エッセイ', before: '辞典の説明では、340路線を収めた時刻表とされています。', after: '340路線を収めた時刻表です。' });
  await example({ scope: 'draft', draft: 'editing-sample', before: '単一の完成年に絞ることはできません。', after: '' });
  const prop = proposalsDirFor(led);
  for (const [i, kind] of (['fact', 'phrasing', 'structure'] as const).entries()) {
    await proposeDecision(prop, led, { slug: `cand-${i}`, proposed_by: 'e2e-agent', draft: 'editing-sample', kind, source: `synthetic#P${i}`, body: `合成の候補${i}：範囲を選んで採る候補。` } as never, '2026-11-21');
  }
  const server = await createEditorServer({ draftsRoot: drafts, port: 0, github: async () => ({}), taskNotesDir: null, ledgerDir: led, distill: null });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const dash = await (await fetch(`${origin}/api/dashboard`)).json();
  const editor = `${origin}/r/${dash.drafts.find((d: { slug: string }) => d.slug === 'editing-sample').editorRuns[0].key}`;
  return { origin, led, tmp, editor, close: async () => { await new Promise<void>(r => server.close(() => r())); restoreEnv(); await rm(tmp, { recursive: true, force: true }); } };
}

/** Writes notes beside the given paragraphs (block indexes) through the editor's own save. */
export async function addNotes(lib: Library, blocks: number[]) {
  const url = `${lib.editor}/api/drafts/editing-v1`;
  const first = await (await fetch(url)).json();
  const md: string = first.state.markdown;
  const paragraphs = md.split(/\n\n+/);
  const notes = blocks.map((blockIndex, i) => ({ id: `n${i}`, anchor: { blockIndex, text: paragraphs[blockIndex]?.replace(/^#+\s*/, '').slice(0, 20) ?? '' }, body: `理由のメモ${i}：ここは言い切った。` }));
  const put = await fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json', origin: lib.origin }, body: JSON.stringify({ state: { markdown: md, notes }, baseRevision: first.revision }) });
  if (put.status !== 200) throw new Error(`notes not saved: ${put.status} ${await put.text()}`);
}

/** A second version of the article, so the switcher has somewhere else to go (one version offers no switcher). */
export async function addVersion(lib: Library) {
  const run = path.join(lib.tmp, 'drafts/editing-sample/editor-run');
  await writeFile(path.join(run, '05_final/f.md'), ARTICLE);
  await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify({ targets: [
    { id: 'editing-v1', title: 'AIと一緒に書いた記事を、最後に人が読み直すための長い題名', medium: 'エッセイ', version: '第1稿', source: '05_final/e.md' },
    { id: 'editing-v2', title: '二つ目の版', medium: 'エッセイ', version: '第2稿', source: '05_final/f.md' },
  ] }));
}
