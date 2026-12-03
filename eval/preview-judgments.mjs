// Local preview of the finish-judgments screen with a fake agent (no network, no real vault).
// node eval/preview-judgments.mjs <port>
import { cp, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDecision, proposeDecision } from '@wle/core';
import { createEditorServer } from '../apps/editor/server.mjs';

const port = Number(process.argv[2] ?? 4391);
const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-preview-'));
const drafts = path.join(tmp, 'drafts'), led = path.join(tmp, 'ledger'), prop = path.join(tmp, 'proposals');
await cp(path.resolve('packages/core/test/fixtures/drafts'), drafts, { recursive: true });
await writeFile(path.join(drafts, 'editing-sample/editor-run/05_final/e.md'), '## TL;DR\n\n明治の訳詩集を三冊選んで読む。\n\n辞典の説明では、66人の詩人による340篇を収めた訳詩集とされています。\n\n訳詩集は編んだ人の目的で中身が大きく変わる。\n\n篇数の多さで優劣を比べるよりも、編んだ目的に目を向けるほうが、役割をつかみやすくなります。\n');
await createDecision(led, { id: 'D-2026-11-16-pages-q01', scope: 'global', kind: 'phrasing', status: 'active', decided_by: '著者', decided_at: '2026-11-16', source: 'synthetic', body: 'ページ番号を本文に書かない。' });
await proposeDecision(prop, led, { slug: 'no-negation-tail', proposed_by: 'Bragi', scope: 'medium', medium: 'エッセイ', kind: 'phrasing', source: 'synthetic', body: '事実を示したあとに「〜に絞ることはできません」のような打ち消しの一文を足さない。' }, '2026-11-15');
const answer = {
  candidates: [
    { scope: 'medium', kind: 'phrasing', rule: '記事冒頭の要点まとめの見出しは「TL;DR」とせず、「この記事でわかること」のように日本語で書く。', why: '英語の略語の見出しを、読者に中身が伝わる日本語の見出しに直していました。', evidence: ['E00'] },
    { scope: 'medium', kind: 'fact-policy', rule: '出典リンクを付けた事実は、「辞典の説明では〜とされています」と本文で重ねて留保せず、事実として書く。', why: '本文の出典への言及と伝聞調を外して言い切りに直していました。', evidence: ['E01'] },
  ],
  recurrence: [{ id: 'P-2026-11-15-no-negation-tail', evidence: ['E02'] }],
};
const delay = Number(process.env.PREVIEW_DELAY ?? 2500);
const server = await createEditorServer({ draftsRoot: drafts, port, github: null, taskNotesDir: null, ledgerDir: led, distill: async () => { await new Promise(r => setTimeout(r, delay)); if (process.env.PREVIEW_FAIL) throw new Error('エージェントにつながりません'); return JSON.stringify(answer); } });
console.log(`ready http://127.0.0.1:${server.address().port}/ ${tmp}`);
