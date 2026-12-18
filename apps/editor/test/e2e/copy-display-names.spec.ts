// Regression checks for P1-10, P1-28, P1-30, P2-5, P2-17:
// - Internal source/medium IDs (`text`, `synthetic`, `article`) never appear raw in JA or EN chrome.
// - Examples form labels use 「直す前」/「直した後」 in JA and keep Before/After in EN.
// - Rename dialog title and confirm button match in both JA and EN.
// - Numbers and Japanese units are separated by a half-width space.
import { test, expect } from '@playwright/test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDecision, createExample, examplesDirFor, proposeDecision } from '@wle/core';
import { createEditorServer } from '../../server.mjs';

let tmp: string;
let server: { close: (cb: () => void) => void; address: () => { port: number } };
let origin: string;

test.beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-copy-e2e-'));
  const root = path.join(tmp, 'notes');
  const runs = path.join(root, '.bragi', 'runs');
  const led = path.join(root, '.bragi', 'ledger');
  const prop = path.join(root, '.bragi', 'proposals');
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, 'first.md'), '# 終電の設計\n\n終電の時刻は始発から順に決めるわけではないらしい。\n');
  await createDecision(led, {
    id: 'D-2026-12-08-article-rule',
    scope: 'medium',
    medium: 'article',
    draft: null,
    kind: 'phrasing',
    status: 'active',
    decided_by: '著者',
    decided_at: '2026-12-08',
    source: 'synthetic',
    body: '伝聞の語尾で主張をぼかさない。',
  });
  await proposeDecision(prop, led, {
    slug: 'from-text-id',
    proposed_by: 'Bragi',
    scope: 'medium',
    medium: 'article',
    draft: null,
    kind: 'phrasing',
    source: 'text',
    body: '結論を先に書く。',
  }, '2026-12-08');
  await proposeDecision(prop, led, {
    slug: 'from-synthetic-id',
    proposed_by: 'Bragi',
    scope: 'global',
    medium: null,
    draft: null,
    kind: 'fact',
    source: 'synthetic',
    body: '数字には出典を添える。',
  }, '2026-12-08');
  await createExample(examplesDirFor(led), {
    scope: 'medium',
    medium: 'article',
    decided_by: '著者',
    decided_at: '2026-12-08',
    source: 'editor:finish',
    source_title: '終電の設計',
    before: '決めるわけではないらしい。',
    after: '決めるわけではないのだ。',
    why: '言い切る。',
  });
  const distillAnswer = {
    candidates: [
      { scope: 'medium', kind: 'phrasing', rule: '語尾を言い切る。', why: '伝聞を外した。', evidence: ['E00'] },
    ],
    recurrence: [],
  };
  server = await createEditorServer({
    draftsRoot: runs,
    ledgerDir: led,
    proposalsDir: prop,
    plainRoot: root,
    port: 0,
    github: null,
    taskNotesDir: null,
    distill: async () => JSON.stringify(distillAnswer),
  });
  origin = `http://127.0.0.1:${server.address().port}`;
});

test.afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  await rm(tmp, { recursive: true, force: true });
});

test('JA surfaces hide raw article/text/synthetic/Before/After, match rename title/submit, and space units', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  // 1. The 採否待ち view + rename dialog
  await page.goto(`${origin}/?lang=ja#/proposals`);
  const banner = page.locator('.cand-view');
  await expect(banner.locator('li.cand-row').first()).toBeVisible();
  let combinedProposalsText = await banner.innerText();
  if (await banner.locator('li.cand-row').count() > 1) {
    await banner.locator('li.cand-row').nth(1).click();
    combinedProposalsText += '\n' + (await banner.innerText());
  }
  expect(combinedProposalsText).toContain('本文の直しから');
  expect(combinedProposalsText).toContain('サンプルから');
  expect(combinedProposalsText).not.toContain('textから');
  expect(combinedProposalsText).not.toContain('synthetic');
  expect(combinedProposalsText).not.toMatch(/\barticle\b/i);

  await page.goto(`${origin}/?lang=ja#/all`);
  await page.getByRole('button', { name: '終電の設計の操作' }).click();
  await page.locator('.q-row .row-menu-list').getByRole('menuitem', { name: '名前を変更' }).click();
  const renameDialog = page.locator('dialog.draft-dialog[open]');
  await expect(renameDialog.getByRole('heading')).toHaveText('ファイル名を変更');
  await expect(renameDialog.locator('button[type="submit"]')).toHaveText('変更');
  await page.keyboard.press('Escape');

  // 2. Decision ledger
  await page.goto(`${origin}/#/ledger`);
  await expect(page.locator('.decision-table')).toBeVisible();
  const ledgerText = await page.locator('main.ledger').innerText();
  expect(ledgerText).toContain('ルール\n1');
  expect(await page.locator('.decision-table .scope-chip').first().getAttribute('title')).toContain('掲載先：記事');
  expect(ledgerText).not.toContain('textから');
  expect(ledgerText).not.toContain('synthetic');
  expect(ledgerText).not.toMatch(/\barticle\b/i);

  // 3. Examples view + add form
  await page.getByRole('tab', { name: /修正例/ }).click();
  await expect(page.locator('article.example-card')).toHaveCount(1);
  await page.getByRole('button', { name: '＋ 修正例を追加' }).click();
  const form = page.getByRole('form', { name: '＋ 修正例を追加' });
  await expect(form.getByLabel('直す前')).toBeVisible();
  await expect(form.getByLabel('直した後')).toBeVisible();
  await form.getByRole('radio', { name: '掲載先' }).click();
  await expect(form.getByRole('combobox', { name: '掲載先' }).locator('option')).toHaveText(['記事']);
  const examplesText = await page.locator('main.ledger').innerText();
  expect(examplesText).toContain('修正例');
  expect(examplesText).not.toMatch(/\b(Before|After|article)\b/);

  // 4. Finish screen scope segments & unit spacing
  await page.goto(`${origin}/?lang=ja#/all`);
  await page.locator('.q-row a.open', { hasText: '終電の設計' }).click();
  const prose = page.locator('.ProseMirror');
  await expect(prose).toBeVisible();
  const saveResp = page.waitForResponse(r => /\/api\/drafts\/text$/.test(r.url()) && r.request().method() === 'PUT');
  await prose.locator('p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.type('のだ。');
  expect((await saveResp).status()).toBe(200);
  await page.getByRole('button', { name: '編集を完了' }).first().click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await expect(page.getByRole('heading', { name: '編集が完了しました' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'この直しから見つかったルール案　1 件' })).toBeVisible();

  const finishText = await page.locator('.completion').innerText();
  expect(finishText).toContain('1 か所');
  expect(finishText).toContain('元になった直し 1 か所');
  expect(finishText).not.toMatch(/\barticle\b/i);
  await expect(page.locator('article.judgment').getByRole('radio', { name: '記事', exact: true })).toHaveAttribute('aria-checked', 'true');
});

test('EN surfaces hide From text / synthetic / raw article, and match rename title/submit', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/?lang=en#/proposals`);
  const banner = page.locator('.cand-view');
  await expect(banner.locator('li.cand-row').first()).toBeVisible();
  let combinedProposalsText = await banner.innerText();
  if (await banner.locator('li.cand-row').count() > 1) {
    await banner.locator('li.cand-row').nth(1).click();
    combinedProposalsText += '\n' + (await banner.innerText());
  }
  expect(combinedProposalsText).toContain('Source: Edits to the text');
  expect(combinedProposalsText).toContain('Source: Sample');
  expect(combinedProposalsText).not.toContain('From text');
  expect(combinedProposalsText).not.toMatch(/\bsynthetic\b/i);

  await page.goto(`${origin}/?lang=en#/all`);
  await page.getByRole('button', { name: 'Actions for 終電の設計' }).click();
  await page.locator('.q-row .row-menu-list').getByRole('menuitem', { name: 'Rename' }).click();
  const renameDialog = page.locator('dialog.draft-dialog[open]');
  await expect(renameDialog.getByRole('heading')).toHaveText('Rename file');
  await expect(renameDialog.locator('button[type="submit"]')).toHaveText('Rename');
  await page.keyboard.press('Escape');

  await page.goto(`${origin}/#/ledger`);
  await expect(page.locator('.decision-table')).toBeVisible();
  const ledgerText = await page.locator('main.ledger').innerText();
  expect(await page.locator('.decision-table .scope-chip').first().getAttribute('title')).toContain('Platform: Article');
  expect(ledgerText).not.toContain('From text');
  expect(ledgerText).not.toMatch(/\bsynthetic\b/i);
  expect(ledgerText).not.toContain('Medium: article');

  await page.getByRole('tab', { name: /Examples/ }).click();
  await page.getByRole('button', { name: '+ Add example' }).click();
  const form = page.getByRole('form', { name: '+ Add example' });
  await expect(form.getByLabel('Before')).toBeVisible();
  await expect(form.getByLabel('After')).toBeVisible();
});
