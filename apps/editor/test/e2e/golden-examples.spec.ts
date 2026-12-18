// Golden examples in the browser: kept in one click from the finish screen (with undo), listed in the Judgments tab's
// 修正事例 view (filter, add by hand, retire with undo), and shown in the editor's margin for the article they apply to.
import { test, expect, type Page } from '@playwright/test';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createDecision, createExample, examplesDirFor } from '@wle/core';
import { createEditorServer } from '../../server.mjs';

const FAKE_KEY = 'e2e-fake-key';
const SOURCE = '## TL;DR\n\n昭和の時刻表を三冊選んで読む。\n\n辞典の説明では、340路線を収めた時刻表とされています。\n\n時刻表は編んだ人の目的で中身が変わる。\n\n単一の完成年に絞ることはできません。\n';
const answer = { candidates: [{ scope: 'medium', kind: 'phrasing', rule: '要点まとめの見出しは「TL;DR」とせず「この記事でわかること」と書く。', why: '見出しを日本語に直していた。', evidence: ['E00'] }], recurrence: [] };

// What the distillation agent was asked, and what it answers (a test may swap the answer).
const prompts: string[] = [];
let reply: unknown = answer;
let tmp: string, server: { close: (cb: () => void) => void; address: () => { port: number } }, origin: string, led: string;
test.beforeEach(async () => {
  prompts.length = 0; reply = answer;
  tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-e2e-golden-'));
  await cp(path.resolve('../../packages/core/test/fixtures/drafts'), path.join(tmp, 'drafts'), { recursive: true });
  await writeFile(path.join(tmp, 'drafts/editing-sample/editor-run/05_final/e.md'), SOURCE);
  led = path.join(tmp, 'ledger');
  await createDecision(led, { id: 'D-2026-11-16-pages-q01', scope: 'global', kind: 'phrasing', status: 'active', decided_by: '著者', decided_at: '2026-11-16', source: 'synthetic', body: 'ページ番号を本文に書かない。' });
  server = await createEditorServer({ draftsRoot: path.join(tmp, 'drafts'), port: 0, github: null, taskNotesDir: null, ledgerDir: led, distill: async (prompt: string) => { prompts.push(prompt); return JSON.stringify(reply); } });
  origin = `http://127.0.0.1:${server.address().port}`;
});
test.afterEach(async () => { await new Promise<void>(r => server.close(() => r())); await rm(tmp, { recursive: true, force: true }); });

const evidence = async () => { const dir = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results'); await mkdir(dir, { recursive: true }); return dir; };
// Screenshots wait for every running animation and transition (theme changes included) to finish.
const settled = async (page: Page) => { for (let i = 0; i < 2; i++) { await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => null)))); await page.waitForTimeout(120); } };
const shot = async (page: Page, name: string, fullPage = false) => { await settled(page); await page.screenshot({ path: path.join(await evidence(), name), fullPage }); };
const overflow = (page: Page) => page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, viewport: innerWidth }));
const exampleFiles = async () => { try { return (await readdir(examplesDirFor(led))).filter(n => n.endsWith('.md')).sort(); } catch { return []; } };
const editorBase = async () => `${origin}/r/${(await (await fetch(`${origin}/api/dashboard`)).json()).drafts.find((d: { slug: string }) => d.slug === 'editing-sample').editorRuns[0].key}`;
const seed = (over: Record<string, unknown>) => createExample(examplesDirFor(led), { scope: 'global', decided_by: '著者', decided_at: '2026-12-07', source: 'drafts/editing-sample/editor-run/editing-v1#E00', source_title: '終電の設計', before: '前の文。', after: '後の文。', ...over } as never);

async function editAndFinish(page: Page) {
  const base = await editorBase();
  const first = await (await fetch(`${base}/api/drafts/editing-v1`)).json();
  const markdown = SOURCE.replace('## TL;DR', '## この記事でわかること').replace('辞典の説明では、340路線を収めた時刻表とされています。', '340路線を収めた時刻表となっています。').replace('\n\n単一の完成年に絞ることはできません。', '').trimEnd();
  const put = await fetch(`${base}/api/drafts/editing-v1`, { method: 'PUT', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ state: { markdown, notes: [] }, baseRevision: first.revision }) });
  expect(put.status).toBe(200);
  await page.goto(`${base}/`);
  await page.getByRole('button', { name: '編集を完了' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await expect(page.getByRole('heading', { name: '編集が完了しました' })).toBeVisible();
}

test('finish screen: 事例として残す keeps one edit with the scope and reason picked, 取り消す retires it, and it can be kept again', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await editAndFinish(page);
  const row = page.getByTestId('diff-passage').first();
  const save = row.getByTestId('example-save');
  await expect(save.getByRole('button', { name: '修正例に追加' })).toBeVisible();
  await save.getByRole('button', { name: '修正例に追加' }).click();
  // The scope defaults to the article's medium; the bar opens under the row without moving the next step below the fold.
  await expect(save.getByRole('radio', { name: 'エッセイ' })).toHaveAttribute('aria-checked', 'true');
  await expect(save.getByRole('radio', { name: 'この原稿' })).toBeVisible();
  await expect(save.getByRole('radio', { name: 'すべて' })).toBeVisible();
  await expect(page.locator('.completion .btn-primary')).toBeInViewport();
  const cta = (await page.locator('.completion .btn-primary').boundingBox())!;
  expect(cta.y + cta.height).toBeLessThanOrEqual(900);
  await save.getByRole('radio', { name: 'この原稿' }).click();
  await save.getByRole('textbox', { name: '直した理由（任意）' }).fill('見出しは日本語で言い切る。');
  await page.emulateMedia({ colorScheme: 'dark' });
  await shot(page, 'finish-save-example-dark-1440.png');
  await page.emulateMedia({ colorScheme: 'light' });
  await save.getByRole('button', { name: '追加', exact: true }).click();
  await expect(save.getByRole('status')).toHaveText(/修正例に追加しました/);
  await expect(save.locator('.judgment-check')).toBeVisible();
  await shot(page, 'finish-save-example-light-1440.png');
  expect(await overflow(page)).toEqual({ scroll: 1440, viewport: 1440 });

  const files = await exampleFiles();
  expect(files).toHaveLength(1);
  const raw = await readFile(path.join(examplesDirFor(led), files[0]), 'utf8');
  expect(raw).toMatch(/^scope: draft$/m);
  expect(raw).toMatch(/^draft: editing-sample$/m);
  expect(raw).toMatch(/^source_title: 合成データ：直し中の記事$/m);
  expect(raw).toContain('## TL;DR');
  expect(raw).toContain('## この記事でわかること');
  expect(raw).toContain('見出しは日本語で言い切る。');

  // 取り消す retires it at once and offers the button again.
  await save.getByRole('button', { name: '元に戻す' }).click();
  await expect(save.getByRole('button', { name: '修正例に追加' })).toBeFocused();
  expect(await readFile(path.join(examplesDirFor(led), files[0]), 'utf8')).toMatch(/^status: retired$/m);
  // Kept again: a new active file; the retired one stays as history.
  await save.getByRole('button', { name: '修正例に追加' }).click();
  await save.getByRole('button', { name: '追加', exact: true }).click();
  await expect(save.getByRole('status')).toHaveText(/修正例に追加しました/);
  const list = (await (await fetch(`${origin}/api/examples`)).json()).examples;
  expect(list.map((e: { status: string; scope: string }) => [e.scope, e.status]).sort()).toEqual([['draft', 'active'], ['draft', 'retired']]);
});

test('finish screen: an edit already kept says so without an error, and a failed save is a calm inline alert', async ({ page }) => {
  await seed({ scope: 'medium', medium: 'エッセイ', before: '辞典の説明では、340路線を収めた時刻表とされています。', after: '340路線を収めた時刻表となっています。' });
  await page.setViewportSize({ width: 390, height: 844 });
  await editAndFinish(page);
  const rows = page.getByTestId('diff-passage');
  const second = rows.filter({ hasText: '340路線' }).getByTestId('example-save');
  await second.getByRole('button', { name: '修正例に追加' }).click();
  await second.getByRole('button', { name: '追加', exact: true }).click();
  await expect(second.getByRole('status')).toHaveText(/すでに修正例にあります/);
  await expect(second.getByRole('alert')).toHaveCount(0);
  expect(await exampleFiles()).toHaveLength(1);

  await page.route('**/api/examples', route => route.abort());
  const first = rows.first().getByTestId('example-save');
  await first.getByRole('button', { name: '修正例に追加' }).click();
  await first.getByRole('button', { name: '追加', exact: true }).click();
  await expect(first.getByRole('alert')).toHaveText('修正例に追加できませんでした（通信できません）');
  await expect(first.getByRole('button', { name: '追加', exact: true })).toBeEnabled();
  expect(await overflow(page)).toEqual({ scroll: 390, viewport: 390 });
});

test('判断 tab: rules by default, 修正事例 lists the cards, filters by scope, adds by hand with validation, and 取り消す can be undone', async ({ page }) => {
  await seed({ scope: 'medium', medium: 'エッセイ', before: '終電の時刻は、始発から順に積み上げて決めるわけではないらしい。', after: '終電の時刻は、始発から順に積み上げて決めるわけではないのだ。', why: '伝聞で語尾をぼかさず、言い切って次の段落の主張につなげる。' });
  await seed({ scope: 'global', before: '要らない前置きの一文。', after: '', why: null, source_title: null, source: 'editor:finish' });
  await seed({ scope: 'draft', draft: 'editing-sample', before: '## TL;DR', after: '## この記事でわかること' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/#/ledger`);
  await expect(page.getByRole('heading', { name: 'スタイルルール', level: 1 })).toBeVisible();
  await expect(page.locator('.decision-table tr[data-id="D-2026-11-16-pages-q01"]')).toBeVisible();
  await expect(page.getByRole('tab', { name: /ルール/ })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tab', { name: /修正例/ })).toContainText('3');
  await page.getByRole('tab', { name: /修正例/ }).click();
  expect(new URL(page.url()).hash).toBe('#/ledger/examples');
  const cards = page.locator('article.example-card');
  await expect(cards).toHaveCount(3);
  const medium = cards.filter({ hasText: '終電の時刻' });
  // F17: the whole Before reads as plain text; only the changed words are marked, never the full passage struck through.
  await expect(medium.locator('.example-before p')).toHaveText('終電の時刻は、始発から順に積み上げて決めるわけではないらしい。');
  await expect(medium.locator('.example-before del')).toHaveText('らしい');
  await expect(medium.locator('.example-after ins')).toHaveText('のだ');
  await expect(medium.locator('.example-after p')).toHaveText('終電の時刻は、始発から順に積み上げて決めるわけではないのだ。');
  await expect(medium.locator('.example-why')).toHaveText('伝聞で語尾をぼかさず、言い切って次の段落の主張につなげる。');
  await expect(medium.locator('.example-meta')).toContainText('掲載先：エッセイ');
  await expect(medium.locator('.example-meta')).toContainText('「終電の設計」から');
  await expect(cards.filter({ hasText: '要らない前置き' }).locator('.example-after')).toContainText('削除');
  // The article is named by the list's title, never by a path; no middots anywhere in the metadata.
  await expect(cards.filter({ hasText: 'TL;DR' }).locator('.example-meta')).toContainText('この原稿：合成データ：直し中の記事');
  for (const text of await page.locator('.example-meta').allTextContents()) { expect(text).not.toContain('・'); expect(text).not.toContain('/'); expect(text).not.toContain(tmp); }
  // A reload lands on the same view.
  await page.reload();
  await expect(page.getByRole('tab', { name: /修正例/ })).toHaveAttribute('aria-selected', 'true');

  for (const [scheme, width, height] of [['light', 1440, 900], ['dark', 1440, 900], ['light', 1180, 780], ['dark', 820, 1180], ['light', 390, 844]] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width, height });
    await expect(cards).toHaveCount(3);
    expect(await overflow(page), `${scheme} ${width}`).toEqual({ scroll: width, viewport: width });
    if (width === 1440) await shot(page, `ledger-examples-${scheme}-1440.png`);
    if (width === 390) await shot(page, 'ledger-examples-390.png', true);
  }
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 1440, height: 900 });

  // Filter by scope.
  await page.locator('.ledger-tools').getByRole('radiogroup', { name: '適用範囲', exact: true }).getByRole('radio', { name: '掲載先' }).click();
  await expect(cards).toHaveCount(1);
  await page.locator('.ledger-tools').getByRole('radiogroup', { name: '適用範囲', exact: true }).getByRole('radio', { name: 'すべて' }).first().click();
  await expect(cards).toHaveCount(3);

  // Add by hand, with the two refusals first.
  await page.getByRole('button', { name: '＋ 修正例を追加' }).click();
  const form = page.getByRole('form', { name: '＋ 修正例を追加' });
  await form.getByRole('button', { name: '追加', exact: true }).click();
  await expect(form.getByRole('alert')).toHaveText('どちらか一方を入力してください');
  await form.getByLabel('直す前').fill('同じ文。');
  await form.getByLabel('直した後').fill('同じ文。');
  await form.getByRole('button', { name: '追加', exact: true }).click();
  await expect(form.getByRole('alert')).toHaveText('直す前と直した後が同じです');
  await form.getByLabel('直した後').fill('違う文。');
  await form.getByLabel('直した理由（任意）').fill('手で足した。');
  await form.getByRole('radio', { name: '掲載先' }).click();
  await expect(form.getByRole('combobox', { name: '掲載先' })).toHaveValue('エッセイ');
  await form.getByRole('button', { name: '追加', exact: true }).click();
  await expect(page.getByText('修正例を追加しました')).toBeVisible();
  await expect(cards).toHaveCount(4);
  await expect(cards.filter({ hasText: '違う文。' }).locator('.example-meta')).toContainText('掲載先：エッセイ');

  // 取り消す asks in a dialog, folds the card away, and 元に戻す brings it back.
  const target = cards.filter({ hasText: '違う文。' });
  const id = await target.getAttribute('data-id');
  await target.getByRole('button', { name: /^この修正例を無効にする：/ }).click();
  await page.getByRole('dialog', { name: 'この修正例を無効にしますか？' }).getByRole('button', { name: '無効にする', exact: true }).click();
  await expect(page.locator(`article.example-card[data-id="${id}"]`)).toHaveCount(0);
  await expect(page.getByText('修正例を無効にしました')).toBeVisible();
  expect(await readFile(path.join(examplesDirFor(led), `${id}.md`), 'utf8')).toMatch(/^status: retired$/m);
  await page.getByRole('button', { name: '元に戻す' }).click();
  await expect(page.locator(`article.example-card[data-id="${id}"]`)).toBeVisible();
  expect(await readFile(path.join(examplesDirFor(led), `${id}.md`), 'utf8')).toMatch(/^status: active$/m);
});

test('判断 tab: with no examples, two calm lines say how to build them and offer the add button', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${origin}/#/ledger/examples`);
  await expect(page.getByText('編集完了画面の「変更した箇所」から 1 クリックで追加できます。')).toBeVisible();
  await expect(page.getByText('この画面から直接追加することもできます。')).toBeVisible();
  await expect(page.getByRole('button', { name: '＋ 修正例を追加' })).toBeVisible();
  expect(await overflow(page)).toEqual({ scroll: 390, viewport: 390 });
});

test('editor: the margin lists the examples in force under the decisions, and one leads to the examples view', async ({ page }) => {
  await seed({ scope: 'global', before: '辞典の説明では、と前置きする。', after: '前置きせずに書く。' });
  await seed({ scope: 'medium', medium: 'コラム', before: 'コラムだけの事例。', after: '出ない。' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(`${await editorBase()}/`);
  // Plan 2 (A+C): right inspector is closed by default and opens via the top-bar toggle.
  await expect(page.getByTestId('judgments-rail')).toHaveCount(0);
  await page.getByTestId('inspector-toggle').click();
  const rail = page.getByTestId('judgments-rail');
  await expect(rail.getByRole('heading', { name: /適用中のルール/ })).toBeVisible();
  const examples = rail.getByTestId('rail-examples');
  await expect(examples.getByRole('heading')).toHaveText('使用中の修正例1');
  await expect(examples.locator('li')).toHaveCount(1);
  await expect(examples).not.toContainText('コラムだけ');
  await expect(examples.locator('del')).toHaveText('辞典の説明では、と前置きする。');
  await expect(examples.locator('ins')).toHaveText('前置きせずに書く。');
  const box = (await rail.boundingBox())!, shell = (await page.locator('.editor-shell').boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(shell.x + shell.width - 1);
  expect(box.x + box.width).toBeLessThanOrEqual(1440 + 1);
  expect(await overflow(page)).toEqual({ scroll: 1440, viewport: 1440 });
  await shot(page, 'editor-rail-examples-dark-1440.png');
  await page.emulateMedia({ colorScheme: 'light' });
  await examples.getByRole('link').first().click();
  await expect(page.getByRole('tab', { name: /修正例/ })).toHaveAttribute('aria-selected', 'true');
  expect(new URL(page.url()).hash).toBe('#/ledger/examples');

  // Narrower: the same inspector toggle opens the overlay drawer on the right.
  await page.setViewportSize({ width: 820, height: 1180 });
  await page.goto(`${await editorBase()}/`);
  await expect(page.locator('.ProseMirror')).toBeVisible();
  if ((await page.getByTestId('judgments-rail').count()) === 0) await page.getByTestId('inspector-toggle').click();
  const pop = page.getByTestId('judgments-rail');
  await expect(pop.getByTestId('rail-examples').locator('li')).toHaveCount(1);
  const popBox = (await pop.boundingBox())!;
  expect(popBox.x).toBeGreaterThanOrEqual(0); expect(popBox.x + popBox.width).toBeLessThanOrEqual(820);
  expect(await overflow(page)).toEqual({ scroll: 820, viewport: 820 });
});

// Round 1 of the merge gate: rapid clicks, late answers and failed reads.
test.describe('async and state edges', () => {
  test('finish screen: a double click on 取り消す sends one retire and shows no error', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await editAndFinish(page);
    const save = page.getByTestId('diff-passage').first().getByTestId('example-save');
    await save.getByRole('button', { name: '修正例に追加' }).click();
    await save.getByRole('button', { name: '追加', exact: true }).click();
    await expect(save.getByRole('status')).toHaveText(/修正例に追加しました/);
    let retires = 0;
    await page.route('**/api/examples/*/retire', async route => { retires++; await new Promise(r => setTimeout(r, 400)); await route.continue(); });
    await save.getByRole('button', { name: '元に戻す' }).dblclick();
    await expect(save.getByRole('button', { name: '修正例に追加' })).toBeVisible();
    await page.waitForTimeout(500);
    expect(retires).toBe(1);
    await expect(save.getByRole('alert')).toHaveCount(0);
  });

  test('判断 tab: a restored card turns active at once, so a second 元に戻す cannot send a duplicate restore', async ({ page }) => {
    const { example } = await seed({});
    await page.goto(`${origin}/#/ledger/examples`);
    await page.getByLabel('無効なルールも表示').check();
    const card = page.locator(`article.example-card[data-id="${example.meta.id}"]`);
    await card.getByRole('button', { name: /^この修正例を無効にする：/ }).click();
    await page.getByRole('dialog', { name: 'この修正例を無効にしますか？' }).getByRole('button', { name: '無効にする', exact: true }).click();
    await expect(card).toHaveAttribute('data-status', 'retired');
    // Restoring a retired card shows 取り消す again, and no confirmation is left open.
    let restores = 0;
    await page.route('**/api/examples/*/restore', async route => { restores++; await route.continue(); });
    await page.route('**/api/examples', async route => { if (route.request().method() === 'GET') await new Promise(r => setTimeout(r, 3000)); await route.continue(); });
    await card.getByRole('button', { name: '元に戻す' }).click();
    await expect(card).toHaveAttribute('data-status', 'active', { timeout: 1500 });
    await expect(card.getByRole('button', { name: '元に戻す' })).toHaveCount(0);
    await expect(card.getByRole('button', { name: /^この修正例を無効にする：/ })).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'この修正例を無効にしますか？' })).toHaveCount(0);
    expect(restores).toBe(1);
    await expect(page.locator('.examples').getByRole('alert')).toHaveCount(0);
  });

  test('判断 tab: a list that answers late still fills the add form, and a medium example can be kept', async ({ page }) => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    await page.route('**/api/dashboard', async route => { await gate; await route.continue(); });
    await page.goto(`${origin}/#/ledger/examples`);
    await page.getByRole('button', { name: '＋ 修正例を追加' }).click();
    const form = page.getByRole('form', { name: '＋ 修正例を追加' });
    await expect(form.getByRole('radio', { name: '掲載先' })).toHaveCount(0);
    release();
    await form.getByRole('radio', { name: '掲載先' }).click();
    await expect(form.getByRole('combobox', { name: '掲載先' })).toHaveValue('エッセイ');
    await form.getByLabel('直す前').fill('遅れて来た前。');
    await form.getByLabel('直した後').fill('遅れて来た後。');
    await form.getByRole('button', { name: '追加', exact: true }).click();
    await expect(page.getByText('修正例を追加しました')).toBeVisible();
    await expect(page.locator('article.example-card[data-scope="medium"]')).toContainText('掲載先：エッセイ');
  });

  test('判断 tab: a failed read of the examples says so with a retry instead of loading forever', async ({ page }) => {
    await seed({});
    let fail = true;
    await page.route('**/api/examples', route => (fail && route.request().method() === 'GET' ? route.fulfill({ status: 500, json: { error: 'boom' } }) : route.continue()));
    await page.goto(`${origin}/#/ledger/examples`);
    const alert = page.getByRole('alert').filter({ hasText: '修正例を読み込めませんでした' });
    await expect(alert).toBeVisible();
    fail = false;
    await alert.getByRole('button', { name: '再読み込み' }).click();
    await expect(page.locator('article.example-card')).toHaveCount(1);
  });

  test('判断 tab: a retired card stays gone when the read after it fails', async ({ page }) => {
    await seed({});
    await page.goto(`${origin}/#/ledger/examples`);
    const cards = page.locator('article.example-card');
    await expect(cards).toHaveCount(1);
    await page.route('**/api/examples', route => (route.request().method() === 'GET' ? route.fulfill({ status: 500, json: { error: 'boom' } }) : route.continue()));
    await cards.getByRole('button', { name: /^この修正例を無効にする：/ }).click();
    await page.getByRole('dialog', { name: 'この修正例を無効にしますか？' }).getByRole('button', { name: '無効にする', exact: true }).click();
    await expect(page.getByText('修正例を無効にしました')).toBeVisible();
    await page.waitForTimeout(800);
    await expect(cards).toHaveCount(0);
  });

  test('判断 tab: the add form opens empty again after it is closed', async ({ page }) => {
    await seed({});
    await page.goto(`${origin}/#/ledger/examples`);
    await page.getByRole('button', { name: '＋ 修正例を追加' }).click();
    const form = page.getByRole('form', { name: '＋ 修正例を追加' });
    await form.getByLabel('直す前').fill('同じ文。');
    await form.getByLabel('直した後').fill('同じ文。');
    await form.getByRole('button', { name: '追加', exact: true }).click();
    await expect(form.getByRole('alert')).toHaveText('直す前と直した後が同じです');
    // Reopened while it is still folding shut: the form must not come back with the old text.
    await form.getByRole('button', { name: 'キャンセル' }).click();
    await page.getByRole('button', { name: '＋ 修正例を追加' }).click();
    await expect(form.getByLabel('直す前')).toHaveValue('');
    await expect(form.getByLabel('直した後')).toHaveValue('');
    await expect(form.getByLabel('直す前')).toBeFocused();
    await expect(form.getByRole('alert')).toHaveCount(0);
  });

  test('判断 tab: a JSON null answer is a server error, not "no connection"', async ({ page }) => {
    await seed({});
    await page.goto(`${origin}/#/ledger/examples`);
    await page.route('**/api/examples/*/retire', route => route.fulfill({ status: 200, contentType: 'application/json', body: 'null' }));
    const card = page.locator('article.example-card');
    await card.getByRole('button', { name: /^この修正例を無効にする：/ }).click();
    await page.getByRole('dialog', { name: 'この修正例を無効にしますか？' }).getByRole('button', { name: '無効にする', exact: true }).click();
    await expect(page.locator('.examples').getByRole('alert')).toHaveText('修正例を無効にできませんでした（200）');
  });
});

// Round 2 of the merge gate: the triggers while a save is in flight, what a save sends, and where the new example shows.
test.describe('gate round 2', () => {
  test('finish screen: 事例として残す cannot be pressed while 残す is in flight, so one example is kept', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await editAndFinish(page);
    const save = page.getByTestId('diff-passage').first().getByTestId('example-save');
    let posts = 0;
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    await page.route('**/api/examples', async route => { if (route.request().method() === 'POST') { posts++; await gate; } await route.continue(); });
    await save.getByRole('button', { name: '修正例に追加' }).click();
    await save.getByRole('button', { name: '追加', exact: true }).click();
    const trigger = save.getByRole('button', { name: '修正例に追加' });
    await expect(trigger).toBeDisabled();
    await trigger.click({ force: true });
    await expect(save.getByRole('button', { name: '追加', exact: true })).toBeVisible();
    release();
    await expect(save.getByRole('status')).toHaveText(/修正例に追加しました/);
    expect(posts).toBe(1);
    expect(await exampleFiles()).toHaveLength(1);
  });

  test('finish screen: a global example sends no medium and no draft', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await editAndFinish(page);
    const save = page.getByTestId('diff-passage').first().getByTestId('example-save');
    const sent: Record<string, unknown>[] = [];
    await page.route('**/api/examples', async route => { if (route.request().method() === 'POST') sent.push(route.request().postDataJSON()); await route.continue(); });
    await save.getByRole('button', { name: '修正例に追加' }).click();
    await save.getByRole('radio', { name: 'すべて' }).click();
    await save.getByRole('button', { name: '追加', exact: true }).click();
    await expect(save.getByRole('status')).toHaveText(/修正例に追加しました/);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ scope: 'global', medium: null, draft: null });
  });

  test('判断 tab: ＋ 事例を追加 cannot close the form while its save is in flight', async ({ page }) => {
    await seed({});
    await page.goto(`${origin}/#/ledger/examples`);
    let posts = 0;
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    await page.route('**/api/examples', async route => { if (route.request().method() === 'POST') { posts++; await gate; } await route.continue(); });
    const trigger = page.locator('.examples-toolbar').getByRole('button', { name: '＋ 修正例を追加' });
    await trigger.click();
    const form = page.getByRole('form', { name: '＋ 修正例を追加' });
    await form.getByLabel('直す前').fill('保存中の前。');
    await form.getByLabel('直した後').fill('保存中の後。');
    await form.getByRole('button', { name: '追加', exact: true }).click();
    await expect(trigger).toBeDisabled();
    await trigger.click({ force: true });
    await expect(form).toBeVisible();
    await expect(form.getByLabel('直す前')).toHaveValue('保存中の前。');
    release();
    await expect(page.getByText('修正例を追加しました')).toBeVisible();
    await expect(page.locator('article.example-card')).toHaveCount(2);
    await expect(trigger).toBeEnabled();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(posts).toBe(1);
  });

  test('判断 tab: an added example hidden by the filter switches the filter to すべて', async ({ page }) => {
    await seed({ scope: 'global', before: '全体の前。', after: '全体の後。' });
    await seed({ scope: 'medium', medium: 'エッセイ', before: '媒体の前。', after: '媒体の後。' });
    await page.goto(`${origin}/#/ledger/examples`);
    const filter = page.locator('.ledger-tools').getByRole('radiogroup', { name: '適用範囲', exact: true });
    await filter.getByRole('radio', { name: '掲載先' }).click();
    await expect(page.locator('article.example-card')).toHaveCount(1);
    await page.getByRole('button', { name: '＋ 修正例を追加' }).click();
    const form = page.getByRole('form', { name: '＋ 修正例を追加' });
    await form.getByLabel('直す前').fill('隠れる前。');
    await form.getByLabel('直した後').fill('隠れる後。');
    await form.getByRole('button', { name: '追加', exact: true }).click();
    await expect(page.getByText('修正例を追加しました')).toBeVisible();
    await expect(filter.getByRole('radio', { name: 'すべて' }).first()).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('article.example-card').filter({ hasText: '隠れる前。' })).toBeVisible();
  });

  test('F15 keyboard: the scope filter and the ledger tabs are one tab stop each, moved with the arrow keys', async ({ page }) => {
    await seed({ scope: 'global', before: '全体の前。', after: '全体の後。' });
    await seed({ scope: 'medium', medium: 'エッセイ', before: '媒体の前。', after: '媒体の後。' });
    await page.goto(`${origin}/#/ledger/examples`);
    const filter = page.locator('.ledger-tools').getByRole('radiogroup', { name: '適用範囲', exact: true });
    const all = filter.getByRole('radio', { name: 'すべて' }).first();
    await expect(all).toHaveAttribute('tabindex', '0');
    expect(await filter.getByRole('radio').evaluateAll(list => list.filter(el => el.getAttribute('tabindex') === '0').length)).toBe(1);
    await all.focus();
    await page.keyboard.press('ArrowRight');
    const second = filter.getByRole('radio').nth(1);
    await expect(second).toHaveAttribute('aria-checked', 'true');
    await expect(second).toBeFocused();
    await expect(second).toHaveAttribute('tabindex', '0');
    await page.keyboard.press('Home');
    await expect(all).toHaveAttribute('aria-checked', 'true');
    await expect(all).toBeFocused();
    const tabs = page.getByRole('tablist');
    const selected = tabs.getByRole('tab', { selected: true });
    await selected.focus();
    await page.keyboard.press('ArrowLeft');
    await expect(tabs.getByRole('tab').first()).toHaveAttribute('aria-selected', 'true');
    await expect(tabs.getByRole('tab').first()).toBeFocused();
    await expect(page).toHaveURL(/#\/ledger$/);
  });

  test('editor: an example kept on the finish screen is in the margin after 編集を再開する', async ({ page }) => {
    // Reopening needs a plain folder; this test runs its own server on one.
    await new Promise<void>(r => server.close(() => r()));
    const root = path.join(tmp, 'notes');
    await mkdir(root);
    await writeFile(path.join(root, 'first.md'), '# First\n\nThe opening line.\n');
    server = await createEditorServer({ draftsRoot: path.join(root, '.bragi', 'runs'), ledgerDir: path.join(root, '.bragi', 'ledger'), plainRoot: root, port: 0, github: null, taskNotesDir: null, distill: null });
    origin = `http://127.0.0.1:${server.address().port}`;
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${origin}/`);
    await page.locator('.q-row').filter({ has: page.getByRole('heading', { name: 'First', exact: true }) }).getByRole('link', { name: 'First', exact: true }).click();
    await page.locator('.ProseMirror p').first().click();
    await page.keyboard.press('End');
    await page.keyboard.insertText(' one');
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved');
    await expect(page.getByTestId('rail-examples')).toHaveCount(0);
    await page.getByRole('button', { name: '編集を完了' }).first().click();
    await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
    const save = page.getByTestId('diff-passage').first().getByTestId('example-save');
    await save.getByRole('button', { name: '修正例に追加' }).click();
    await save.getByRole('radio', { name: 'すべて' }).click();
    await save.getByRole('button', { name: '追加', exact: true }).click();
    await expect(save.getByRole('status')).toHaveText(/修正例に追加しました/);
    await page.getByRole('button', { name: '編集を再開' }).click();
    await page.getByTestId('inspector-toggle').click();
    const examples = page.getByTestId('judgments-rail').getByTestId('rail-examples');
    await expect(examples.locator('li')).toHaveCount(1);
    await expect(examples.locator('ins')).toHaveText('The opening line. one');
  });
});

test('E9 直してから採る: a review proposal edited in its card goes into the article and the review record, and the distillation and the kept example carry the writer\'s text', async ({ page }) => {
  test.setTimeout(60_000);
  const QUOTE = '時刻表は編んだ人の目的で中身が変わる。';
  const PROPOSAL = '時刻表の中身は、編んだ人の目的で変わる。';
  const WRITTEN = '時刻表の中身は、編んだ人の目的しだいで大きく変わる。';
  const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
  const inputs: string[] = [];
  const agentServer = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk as Buffer);
    if (req.method === 'POST' && req.url === '/v1/runs') { inputs.push(JSON.parse(Buffer.concat(chunks).toString()).input); res.writeHead(202, { 'content-type': 'application/json' }); res.end(JSON.stringify({ run_id: `e9-run-${inputs.length}`, status: 'queued' })); return; }
    const match = req.url?.match(/^\/v1\/runs\/e9-run-(\d+)$/);
    if (req.method === 'GET' && match) {
      const input = inputs[Number(match[1]) - 1];
      const sectionId = input.match(/section_id=(s-[a-f0-9]+)/)![1], sectionSha = input.match(/section_sha=([a-f0-9]{64})/)![1];
      const output = { findings: [{ finding_id: 'f-edit', section_id: sectionId, base_revision: sectionSha, anchor: { quote: QUOTE, occurrence: 1 }, category: 'auto', rationale: '主語を先に置きます。', proposal: PROPOSAL, decision_required: false, source_refs: [] }] };
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ run_id: `e9-run-${match[1]}`, status: 'completed', output: JSON.stringify(output) })); return;
    }
    if (req.method === 'GET' && req.url?.includes('/events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(''); return; }
    res.writeHead(404); res.end();
  });
  await new Promise<void>(resolve => agentServer.listen(0, '127.0.0.1', () => resolve()));
  process.env.BRAGI_HERMES_API_URL = `http://127.0.0.1:${(agentServer.address() as { port: number }).port}`; process.env.BRAGI_HERMES_API_KEY = FAKE_KEY;
  reply = { candidates: [{ scope: 'global', kind: 'phrasing', rule: '時刻表の説明は、中身を主語にして言い切る。', why: '提案を自分の言い回しに直して採った。', evidence: ['R00'] }], recurrence: [] };
  const runDir = path.join(tmp, 'drafts/editing-sample/editor-run');
  try {
    const base = await editorBase();
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(`${base}/`);
    const editor = page.locator('.ProseMirror');
    await expect(editor).toHaveAttribute('contenteditable', 'true');
    // The writer's own edit first, so the article has history that a leaked ⌘Z would undo.
    await editor.getByText('昭和の時刻表を三冊選んで読む。').click();
    await page.keyboard.press('End');
    await page.keyboard.type('今');
    await expect(editor).toContainText('読む。今');
    await expect(async () => { await page.locator('.ProseMirror > h2').first().hover(); await page.locator('.section-review-trigger').click({ timeout: 2000 }); }).toPass({ timeout: 15_000 });
    const card = page.locator('.review-card[data-finding-id="f-edit"]');
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: '編集してから採用' }).click();
    const box = card.getByRole('textbox', { name: '採用する文（編集できます）' });
    await expect(box).toBeFocused();
    await expect(box).toHaveValue(PROPOSAL);
    await expect(card.getByRole('button', { name: '案に戻す' })).toHaveAttribute('aria-pressed', 'true');
    // The diff follows the box as the writer types, against the original sentence.
    await box.fill(WRITTEN);
    await expect.poll(() => card.locator('.review-diff ins').allInnerTexts().then(parts => parts.join(''))).toContain('しだい');
    await expect.poll(() => card.locator('.review-diff ins').allInnerTexts().then(parts => parts.join(''))).toContain('大きく');
    await expect(card.locator('.review-diff del')).not.toHaveCount(0);
    // ⌘Z in the box undoes the box's typing; the card sits inside the editor, but the article's history is not touched.
    await box.press('End');
    await page.keyboard.insertText('X');
    await expect(box).toHaveValue(`${WRITTEN}X`);
    await page.keyboard.press('ControlOrMeta+z');
    await expect(box).toHaveValue(WRITTEN);
    await expect(editor).toContainText('読む。今');
    // While an IME converts, neither ⌘Enter nor Escape acts (a synthetic keydown: a test cannot hold a real conversion open).
    let applies = 0;
    page.on('request', request => { if (request.method() === 'POST' && request.url().includes('/apply')) applies++; });
    await box.evaluate(el => {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, isComposing: true, metaKey: true, ctrlKey: true, bubbles: true, cancelable: true }));
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, isComposing: true, bubbles: true, cancelable: true }));
    });
    await page.waitForTimeout(300);
    expect(applies).toBe(0);
    await expect(box).toBeVisible();
    await box.press('ControlOrMeta+Enter');
    await expect(page.locator('[data-done-action="applied"]')).toBeVisible();
    expect(applies).toBe(1);
    await expect(editor).toContainText(WRITTEN);
    await expect(editor).not.toContainText(PROPOSAL);
    await expect(editor).toContainText('読む。今');
    const saved = await readFile(path.join(runDir, '05_final/editor/editing-v1/nat-final.md'), 'utf8');
    expect(saved).toContain(WRITTEN);
    expect(saved).not.toContain(QUOTE);
    const reviewsDir = path.join(runDir, '05_final/editor/editing-v1/reviews');
    const record = JSON.parse(await readFile(path.join(reviewsDir, (await readdir(reviewsDir)).find(name => name.endsWith('.json'))!), 'utf8'));
    expect(record.decisions.map((d: { findingId: string; action: string; text?: string }) => [d.findingId, d.action, d.text])).toEqual([['f-edit', 'applied', WRITTEN]]);

    // Finishing distils from the writer's text, and adopting the judgment keeps that text as the example's after.
    await page.getByRole('button', { name: '編集を完了' }).click();
    await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
    await expect(page.getByRole('heading', { name: '編集が完了しました' })).toBeVisible();
    await expect.poll(() => prompts.length).toBe(1);
    expect(prompts[0]).toContain(`[R00] 採った提案（書き手が直してから採った）\n  元の文: ${QUOTE}\n  エージェントの提案: ${PROPOSAL}\n  書き手が入れた文: ${WRITTEN}`);
    let judgments: { status: string; candidates?: { proposalId: string; evidence: { after: string; offered?: string }[] }[] } = { status: '' };
    await expect.poll(async () => (judgments = await (await fetch(`${base}/api/drafts/editing-v1/judgments`)).json()).status).toBe('done');
    expect(judgments.candidates![0].evidence).toEqual([{ id: 'R00', before: QUOTE, after: WRITTEN, review: 'applied', offered: PROPOSAL }]);
    const adopted = await (await fetch(`${origin}/api/proposals/adopt`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ id: judgments.candidates![0].proposalId }) })).json();
    expect(adopted.examples.map((e: { before: string; after: string }) => [e.before, e.after])).toEqual([[QUOTE, WRITTEN]]);
    const files = await exampleFiles();
    expect(files).toHaveLength(1);
    const kept = await readFile(path.join(examplesDirFor(led), files[0]), 'utf8');
    expect(kept).toContain(WRITTEN);
    expect(kept).not.toContain(PROPOSAL);
  } finally {
    await new Promise<void>(resolve => agentServer.close(() => resolve()));
    if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = oldUrl;
    if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = oldKey;
  }
});
