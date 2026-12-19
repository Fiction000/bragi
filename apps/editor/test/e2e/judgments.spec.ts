// Finish → judgments in the browser (T0): the completion screen shows what the agent read from the writer's edits;
// adopting with 全体 writes one global ledger decision, rejecting marks the proposal, a failure offers a retry.
import { test, expect } from '@playwright/test';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDecision, proposeDecision } from '@wle/core';
import { createEditorServer } from '../../server.mjs';
import { ProviderError } from '../../providers/errors.mjs';

const SOURCE = '## TL;DR\n\n昭和の時刻表を三冊選んで読む。\n\n辞典の説明では、340路線を収めた時刻表とされています。\n\n時刻表は編んだ人の目的で中身が変わる。\n\n単一の完成年に絞ることはできません。\n';
const answer = {
  candidates: [
    { scope: 'medium', kind: 'phrasing', rule: '要点まとめの見出しは「TL;DR」とせず「この記事でわかること」と書く。', why: '見出しを日本語に直していた。', evidence: ['E00'] },
    { scope: 'medium', kind: 'fact-policy', rule: '出典リンクのある事実は、本文で重ねて留保しない。', why: '伝聞調を外していた。', evidence: ['E01'] },
  ],
  recurrence: [{ id: 'P-2026-11-15-no-negation-tail', evidence: ['E02'] }],
};

let tmp, server, origin, led, fail;
test.beforeEach(async () => {
  fail = false;
  tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-e2e-judg-'));
  await cp(path.resolve('../../packages/core/test/fixtures/drafts'), path.join(tmp, 'drafts'), { recursive: true });
  await writeFile(path.join(tmp, 'drafts/editing-sample/editor-run/05_final/e.md'), SOURCE);
  led = path.join(tmp, 'ledger');
  await createDecision(led, { id: 'D-2026-11-16-pages-q01', scope: 'global', kind: 'phrasing', status: 'active', decided_by: '著者', decided_at: '2026-11-16', source: 'synthetic', body: 'ページ番号を本文に書かない。' });
  await proposeDecision(path.join(tmp, 'proposals'), led, { slug: 'no-negation-tail', proposed_by: 'Bragi', scope: 'medium', medium: 'エッセイ', kind: 'phrasing', source: 'synthetic', body: '打ち消しの一文を足さない。' }, '2026-11-15');
  server = await createEditorServer({ draftsRoot: path.join(tmp, 'drafts'), port: 0, github: null, taskNotesDir: null, ledgerDir: led, distill: async () => { await new Promise(r => setTimeout(r, 300)); if (fail) throw new ProviderError('network', 'anthropic'); return JSON.stringify(answer); } });
  origin = `http://127.0.0.1:${server.address().port}`;
});
test.afterEach(async () => { await new Promise(r => server.close(r)); await rm(tmp, { recursive: true, force: true }); });

async function editAndFinish(page) {
  const run = (await (await fetch(`${origin}/api/dashboard`)).json()).drafts.find(d => d.slug === 'editing-sample').editorRuns[0];
  const base = `${origin}/r/${run.key}`;
  const first = await (await fetch(`${base}/api/drafts/editing-v1`)).json();
  const markdown = SOURCE.replace('## TL;DR', '## この記事でわかること').replace('辞典の説明では、340路線を収めた時刻表とされています。', '340路線を収めた時刻表となっています。').replace('\n\n単一の完成年に絞ることはできません。', '').trimEnd();
  const put = await fetch(`${base}/api/drafts/editing-v1`, { method: 'PUT', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ state: { markdown, notes: [] }, baseRevision: first.revision }) });
  expect(put.status).toBe(200);
  await page.goto(`${base}/`);
  await page.getByRole('button', { name: '編集を完了' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
}

test('the completion screen lists the judgments; 採る with 全体 writes a global decision, 捨てる marks the proposal', async ({ page }) => {
  await editAndFinish(page);
  await expect(page.getByText('直した内容からルール案を探しています…')).toBeVisible();
  await expect(page.getByRole('heading', { name: /この直しから見つかったルール案\s*3 件/ })).toBeVisible();
  const first = page.locator('article.judgment').first();
  await expect(first.getByRole('radio', { name: 'エッセイ' })).toHaveAttribute('aria-checked', 'true');
  await first.getByRole('button', { name: /元になった直し 1 か所/ }).click();
  await expect(first.locator('del')).toHaveText('## TL;DR');
  await expect(first.locator('ins')).toHaveText('## この記事でわかること');
  await first.getByRole('radio', { name: '共通' }).click();
  await first.getByRole('button', { name: 'ルールに追加' }).click();
  await expect(first.getByText(/ルールに追加しました/)).toBeVisible();
  await page.locator('article.judgment').nth(1).getByRole('button', { name: '使わない' }).click();
  await expect(page.getByText('使わないことにしました')).toBeVisible();
  await expect(page.locator('article.judgment').nth(2)).toContainText('打ち消しの一文を足さない。');
  const decisions = (await (await fetch(`${origin}/api/ledger`)).json()).decisions.map(d => [d.meta.scope, d.meta.medium, d.body]);
  expect(decisions).toContainEqual(['global', null, '要点まとめの見出しは「TL;DR」とせず「この記事でわかること」と書く。']);
  expect(decisions).toHaveLength(2);
});

test('a failing agent shows the error and 再試行 brings the judgments', async ({ page }) => {
  fail = true;
  await editAndFinish(page);
  await expect(page.getByRole('alert')).toContainText('Anthropic API に届きませんでした。接続を確かめてください。');
  await expect(page.getByText('編集内容は保存済みです。')).toBeVisible();
  fail = false;
  await page.getByRole('button', { name: '再試行' }).click();
  await expect(page.getByRole('heading', { name: /この直しから見つかったルール案\s*3 件/ })).toBeVisible();
});

test('a finish without judgments offers ルール案を探す instead of waiting forever', async ({ page }) => {
  // As if starting had failed right after the finish: the first read finds nothing, and the file is gone when ルール案を探す is pressed.
  let first = true;
  await page.route('**/api/drafts/editing-v1/judgments', async route => {
    if (route.request().method() === 'GET' && first) { first = false; return route.fulfill({ json: { status: 'none' } }); }
    if (route.request().method() === 'POST') await rm(path.join(tmp, 'drafts/editing-sample/editor-run/05_final/editor/editing-v1/judgments.json'), { force: true });
    return route.continue();
  });
  await editAndFinish(page);
  await expect(page.getByText('この原稿では、まだルール案を探していません。')).toBeVisible();
  const file = path.join(tmp, 'drafts/editing-sample/editor-run/05_final/editor/editing-v1/judgments.json');
  await expect.poll(async () => JSON.parse(await readFile(file, 'utf8').catch(() => '{}')).status).toBe('done');
  await page.getByRole('button', { name: 'ルール案を探す' }).click();
  await expect(page.getByRole('heading', { name: /この直しから見つかったルール案\s*3 件/ })).toBeVisible();
});

test('a read that fails offers 再読み込み, which reads again instead of starting a new run', async ({ page }) => {
  let failures = 1;
  await page.route('**/api/drafts/editing-v1/judgments', async route => {
    if (route.request().method() === 'GET' && failures > 0) { failures--; return route.abort(); }
    return route.continue();
  });
  await editAndFinish(page);
  await expect(page.getByRole('alert')).toContainText('読み込めませんでした');
  const file = path.join(tmp, 'drafts/editing-sample/editor-run/05_final/editor/editing-v1/judgments.json');
  await expect.poll(async () => JSON.parse(await readFile(file, 'utf8').catch(() => '{}')).status).toBe('done');
  await page.getByRole('button', { name: '再読み込み' }).click();
  await expect(page.getByRole('heading', { name: /この直しから見つかったルール案\s*3 件/ })).toBeVisible();
});
