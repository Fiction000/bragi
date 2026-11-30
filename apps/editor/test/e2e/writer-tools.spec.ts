import { test, expect } from '@playwright/test';
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';

const fixture = path.resolve('test/fixtures/run');
const evidence = '/Users/kawana/Documents/Agent Vault/Projects/Agent-Human CMS/Bragi mobile・基本編集 2026-11-30/evidence/prB';
let temp: string, run: string, server: Awaited<ReturnType<typeof createEditorServer>>;
test.beforeEach(async () => {
  await mkdir(evidence, { recursive: true });
  temp = await mkdtemp(path.join(os.tmpdir(), 'bragi-writer-tools-'));
  run = path.join(temp, 'run');
  await cp(fixture, run, { recursive: true });
  const source = '# Writer tools\n\nA short paragraph to format.\n\nAnother line for links.\n\n';
  await writeFile(path.join(run, '05_final/writer-tools.md'), source);
  await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify({ targets: [{ id: 'writer-tools', title: 'Writer tools', medium: 'Zenn', version: 'draft', source: '05_final/writer-tools.md' }] }));
  server = await createEditorServer({ run, port: 0 });
});
test.afterEach(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  if (temp) await rm(temp, { recursive: true, force: true });
});

async function open(page: import('@playwright/test').Page) {
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await expect(page.locator('.ProseMirror')).toBeVisible();
}
async function selectParagraph(page: import('@playwright/test').Page, index = 0) {
  const paragraph = page.locator('.ProseMirror p, .ProseMirror h2, .ProseMirror h3').nth(index);
  await paragraph.evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  });
  await expect(page.getByRole('toolbar', { name: '書式' })).toBeVisible();
  await page.waitForTimeout(50);
}

test('desktop selection format, link editing, insert menu and code language persist', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();
  await open(page);
  await selectParagraph(page);
  const toolbar = page.getByRole('toolbar', { name: '書式' });
  await expect(toolbar).toBeVisible();
  await page.screenshot({ path: path.join(evidence, 'desktop-bubble.png') });
  await toolbar.getByRole('button', { name: '太字' }).click();
  await expect(page.locator('.ProseMirror strong').first()).toContainText('A short paragraph to format.');
  await selectParagraph(page, 1);
  await toolbar.getByLabel('ブロックの種類').selectOption('h3');
  await expect(page.locator('.ProseMirror h3').filter({ hasText: 'Another line for links.' })).toHaveCount(1);
  await selectParagraph(page, 1);
  await toolbar.getByRole('button', { name: 'リンク', exact: true }).click();
  const linkPopover = page.getByRole('dialog', { name: 'リンク' });
  await linkPopover.getByLabel('URL').fill('https://example.com/one');
  await linkPopover.getByRole('button', { name: '保存' }).click();
  const link = page.locator('.ProseMirror a').first();
  await expect(link).toHaveAttribute('href', 'https://example.com/one');
  await link.click();
  await expect(linkPopover).toBeVisible();
  await page.screenshot({ path: path.join(evidence, 'link-popover.png') });
  await linkPopover.getByLabel('URL').fill('https://example.com/two');
  await linkPopover.getByRole('button', { name: '保存' }).click();
  await expect(link).toHaveAttribute('href', 'https://example.com/two');
  await link.click();
  await page.getByRole('dialog', { name: 'リンク' }).getByRole('button', { name: '外す' }).click();
  await expect(page.locator('.ProseMirror a')).toHaveCount(0);
  await page.locator('.ProseMirror p').last().click();
  await page.keyboard.press('End');
  const plus = page.getByRole('button', { name: '挿入メニュー' });
  await expect(plus).toBeVisible();
  await plus.click();
  const menu = page.getByRole('menu', { name: '挿入' });
  await expect(menu).toBeVisible();
  await page.screenshot({ path: path.join(evidence, 'insert-menu.png') });
  await page.getByRole('menuitem', { name: '見出し' }).focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page.locator('.ProseMirror ul')).toHaveCount(1);
  await page.locator('.ProseMirror li').click();
  await page.keyboard.press('Enter');
  await page.keyboard.press('/');
  await expect(menu).toBeVisible();
  await menu.getByRole('menuitem', { name: 'コード' }).click();
  const code = page.locator('.ProseMirror pre');
  await expect(code).toBeVisible();
  await code.getByRole('button', { name: /コード言語/ }).click();
  await code.getByLabel('コード言語を入力').fill('typescript');
  await code.getByRole('button', { name: '完了' }).click();
  await page.locator('.ProseMirror pre code').click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('const answer: number = 42;');
  await expect(page.getByRole('status')).toHaveAttribute('data-save-state', 'saved', { timeout: 5000 });
  await page.screenshot({ path: path.join(evidence, 'code-block.png') });
  const saved = await readFile(path.join(run, '05_final/editor/writer-tools/nat-final.md'), 'utf8');
  expect(saved).toContain('```typescript\nconst answer: number = 42;\n```');
  await context.close();
});

test('plus and slash each insert every supported block', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();
  const source = '# Writer tools\n\nA short paragraph to format.\n\nAnother line for links.\n\n';
  test.setTimeout(120_000);
  const cases = [
    { label: '見出し', selector: '.ProseMirror h2' },
    { label: '箇条書き', selector: '.ProseMirror ul' },
    { label: '番号リスト', selector: '.ProseMirror ol' },
    { label: '引用', selector: '.ProseMirror blockquote' },
    { label: 'コード', selector: '.ProseMirror pre' },
    { label: '区切り', selector: '.ProseMirror hr' },
  ];
  for (const trigger of ['plus', 'slash']) {
    for (const item of cases) {
      await writeFile(path.join(run, '05_final/writer-tools.md'), source);
      await page.goto(`http://127.0.0.1:${server.address().port}`);
      await expect(page.locator('.ProseMirror')).toBeVisible();
      await page.locator('.ProseMirror p').last().click();
      await page.keyboard.press('End');
      if (trigger === 'plus') await page.getByRole('button', { name: '挿入メニュー' }).click();
      else await page.keyboard.press('/');
      await page.getByRole('menuitem', { name: item.label, exact: true }).click();
      await expect(page.locator(item.selector)).toHaveCount(1);
    }
  }
  await context.close();
});

test('pending suggestions disable formatting actions over their range', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}?__test=1`);
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await selectParagraph(page);
  const injected = await page.evaluate(() => (window as Window & { __bragiInjectSuggestion?: (quote: string, replacement: string) => boolean }).__bragiInjectSuggestion?.('A short paragraph to format.', 'A revised paragraph.') ?? false);
  expect(injected).toBe(true);
  const toolbar = page.getByRole('toolbar', { name: '書式' });
  await expect(toolbar.getByRole('button', { name: '太字' })).toBeDisabled();
  await expect(toolbar.getByRole('button', { name: 'リンク' })).toBeDisabled();
  await context.close();
});

test('mobile focused toolbar, target sizes, insert sheet and blur behavior', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  await open(page);
  const toolbar = page.getByRole('toolbar', { name: '編集' });
  await expect(toolbar).toHaveCount(0);
  await page.locator('.ProseMirror p').first().tap();
  await expect(toolbar).toBeVisible();
  const geometry = await toolbar.locator('button').evaluateAll(buttons => buttons.map(button => { const r = button.getBoundingClientRect(); return { width: r.width, height: r.height }; }));
  expect(geometry).toHaveLength(8);
  expect(geometry.every(target => target.width >= 44 && target.height >= 44)).toBe(true);
  const overflow = await page.evaluate(() => ({ client: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
  expect(overflow.scroll).toBeLessThanOrEqual(overflow.client);
  await page.screenshot({ path: path.join(evidence, 'mobile-toolbar.png') });
  await toolbar.getByRole('button', { name: '挿入' }).click();
  const menu = page.getByRole('menu', { name: '挿入' });
  await expect(menu).toBeVisible();
  await page.screenshot({ path: path.join(evidence, 'mobile-insert-sheet.png') });
  await menu.getByRole('menuitem', { name: 'コード' }).tap();
  await expect(page.locator('.ProseMirror pre')).toBeVisible();
  await page.locator('body').tap({ position: { x: 8, y: 300 } });
  await expect(toolbar).toHaveCount(0);
  await context.close();
});
