import { test, expect } from '@playwright/test';
import { access, cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';

const fixture = path.resolve('test/fixtures/run');
const evidence = process.env.BRAGI_EVIDENCE_DIR || path.join('test-results', 'evidence');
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
  const blockType = toolbar.getByLabel('ブロックの種類');
  const mouseDownPrevented = await blockType.evaluate(element => !element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })));
  expect(mouseDownPrevented).toBe(false);
  await blockType.selectOption('h3');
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
  // A click elsewhere in the text closes it (the line above the link sits under the popover).
  await page.locator('.ProseMirror p').last().click();
  await expect(linkPopover).toHaveCount(0);
  await link.click();
  await expect(linkPopover).toBeVisible();
  await page.screenshot({ path: path.join(evidence, 'link-popover.png') });
  await linkPopover.getByLabel('URL').fill('https://example.com/two');
  await linkPopover.getByRole('button', { name: '保存' }).click();
  await expect(link).toHaveAttribute('href', 'https://example.com/two');
  await link.click();
  await page.getByRole('dialog', { name: 'リンク' }).getByRole('button', { name: '外す' }).click();
  await expect(page.locator('.ProseMirror a')).toHaveCount(0);
  await selectParagraph(page, 1);
  await toolbar.getByRole('button', { name: 'リンク', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'リンク' }).getByLabel('URL')).toHaveValue('');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'リンク' })).toHaveCount(0);
  await expect(page.locator('.ProseMirror')).toBeFocused();
  await page.getByRole('status').click();
  await expect(toolbar).toHaveCount(0);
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

test('slash is inserted literally at the start of an empty code block', async ({ page }) => {
  await open(page);
  await page.locator('.ProseMirror p').last().click();
  await page.keyboard.press('End');
  await page.keyboard.press('/');
  await page.getByRole('menuitem', { name: 'コード', exact: true }).click();
  const code = page.locator('.ProseMirror pre code');
  await expect(code).toBeVisible();
  await code.click();
  await page.keyboard.press('/');
  await expect(page.getByRole('menu', { name: '挿入' })).toHaveCount(0);
  await expect(code).toContainText('/');
});

test('switching targets closes the link popover without mutating the new target', async ({ page }) => {
  const otherSource = '# Another target\n\nKeep this paragraph unchanged.\n';
  await writeFile(path.join(run, '05_final/another-target.md'), otherSource);
  await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify({ targets: [
    { id: 'writer-tools', title: 'Writer tools', medium: 'Zenn', version: 'draft', source: '05_final/writer-tools.md' },
    { id: 'another-target', title: 'Another target', medium: 'Zenn', version: 'draft', source: '05_final/another-target.md' },
  ] }));
  await new Promise(resolve => server.close(resolve));
  server = await createEditorServer({ run, port: 0 });
  await open(page);
  await selectParagraph(page);
  const toolbar = page.getByRole('toolbar', { name: '書式' });
  await toolbar.getByRole('button', { name: 'リンク', exact: true }).click();
  const popover = page.getByRole('dialog', { name: 'リンク' });
  await popover.getByLabel('URL').fill('https://example.com/target');
  await popover.getByRole('button', { name: '保存' }).click();
  const link = page.locator('.ProseMirror a').first();
  await link.click();
  await expect(popover).toBeVisible();
  await page.getByRole('button', { name: /Writer tools/ }).click();
  await page.getByRole('dialog', { name: /原稿を開く/ }).getByRole('button', { name: /Another target/ }).click();
  await expect(page.locator('.doc-title')).toContainText('Another target');
  await expect(popover).toHaveCount(0);
  await expect(page.locator('.ProseMirror a')).toHaveCount(0);
  await expect(page.locator('.ProseMirror')).toContainText('Keep this paragraph unchanged.');
  const savedPath = path.join(run, '05_final/editor/another-target/nat-final.md');
  await expect(access(savedPath).then(() => true, () => false)).resolves.toBe(false);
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

test('link popover tracks the selected text while the document scrolls', async ({ page }) => {
  const paragraphs = Array.from({ length: 40 }, (_, index) => `Paragraph ${index} contains enough text to scroll the editor viewport.`).join('\n\n');
  await writeFile(path.join(run, '05_final/writer-tools.md'), `# Long document\n\n${paragraphs}\n`);
  await open(page);
  await page.locator('.ProseMirror p').nth(30).scrollIntoViewIfNeeded();
  await selectParagraph(page, 30);
  await page.getByRole('toolbar', { name: '書式' }).getByRole('button', { name: 'リンク', exact: true }).click();
  const popover = page.getByRole('dialog', { name: 'リンク' });
  const before = await popover.evaluate(element => element.getBoundingClientRect().top);
  const scrollY = await page.evaluate(() => window.scrollY);
  await page.evaluate(y => window.scrollTo(0, y + 250), scrollY);
  await expect.poll(() => popover.evaluate(element => element.getBoundingClientRect().top)).toBeLessThan(before - 100);
});

test('pending suggestion links do not navigate away from the editor', async ({ page }) => {
  await page.goto(`http://127.0.0.1:${server.address().port}?__test=1`);
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await selectParagraph(page);
  await page.getByRole('toolbar', { name: '書式' }).getByRole('button', { name: 'リンク', exact: true }).click();
  const popover = page.getByRole('dialog', { name: 'リンク' });
  await popover.getByLabel('URL').fill('https://example.com/pending');
  await popover.getByRole('button', { name: '保存' }).click();
  const link = page.locator('.ProseMirror a').first();
  const injected = await page.evaluate(() => (window as Window & { __bragiInjectSuggestion?: (quote: string, replacement: string) => boolean }).__bragiInjectSuggestion?.('A short paragraph to format.', 'A revised paragraph.') ?? false);
  expect(injected).toBe(true);
  await link.click({ noWaitAfter: true });
  await expect(page).toHaveURL(new RegExp(`127\\.0\\.0\\.1:${server.address().port}`));
});

test('readonly links do not navigate away from the editor', async ({ page }) => {
  const readonlySource = '# Read only\n\n[Open link](https://example.com/readonly)\n\n[ref]: https://example.com/a\n[ref]: https://example.com/b\n';
  await writeFile(path.join(run, '05_final/readonly.md'), readonlySource);
  await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify({ targets: [
    { id: 'writer-tools', title: 'Writer tools', medium: 'Zenn', version: 'draft', source: '05_final/writer-tools.md' },
    { id: 'readonly', title: 'Readonly', medium: 'Zenn', version: 'review', source: '05_final/readonly.md' },
  ] }));
  await new Promise(resolve => server.close(resolve));
  server = await createEditorServer({ run, port: 0 });
  await open(page);
  await page.getByRole('button', { name: /Writer tools/ }).click();
  await page.getByRole('dialog', { name: /原稿を開く/ }).getByRole('button', { name: /Readonly/ }).click();
  await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'false');
  await page.locator('.ProseMirror a').click({ noWaitAfter: true });
  await expect(page).toHaveURL(new RegExp(`127\\.0\\.0\\.1:${server.address().port}`));
});

test('mobile toolbar updates a link at a collapsed cursor and keeps URL errors above the toolbar', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  await open(page);
  const firstParagraph = page.locator('.ProseMirror p').first();
  await firstParagraph.tap();
  await firstParagraph.evaluate(element => {
    const range = document.createRange(); range.selectNodeContents(element);
    const selection = window.getSelection(); selection?.removeAllRanges(); selection?.addRange(range);
  });
  const toolbar = page.getByRole('toolbar', { name: '編集' });
  await expect(toolbar).toBeVisible();
  await toolbar.getByRole('button', { name: 'リンク' }).click();
  let popover = page.getByRole('dialog', { name: 'リンク' });
  await popover.getByLabel('URL').fill('https://example.com/one');
  await popover.getByRole('button', { name: '保存' }).click();
  const link = page.locator('.ProseMirror a').first();
  await link.evaluate(element => {
    const text = element.firstChild as Text;
    const range = document.createRange(); range.setStart(text, 2); range.collapse(true);
    const selection = window.getSelection(); selection?.removeAllRanges(); selection?.addRange(range);
  });
  await toolbar.getByRole('button', { name: 'リンク' }).click();
  popover = page.getByRole('dialog', { name: 'リンク' });
  await expect(popover.getByLabel('URL')).toHaveValue('https://example.com/one');
  await popover.getByLabel('URL').fill('https://example.com/two');
  await popover.getByRole('button', { name: '保存' }).click();
  await expect(link).toHaveAttribute('href', 'https://example.com/two');
  await link.evaluate(element => {
    const text = element.firstChild as Text;
    const range = document.createRange(); range.selectNodeContents(text);
    const selection = window.getSelection(); selection?.removeAllRanges(); selection?.addRange(range);
  });
  await toolbar.getByRole('button', { name: 'リンク' }).click();
  popover = page.getByRole('dialog', { name: 'リンク' });
  await popover.getByLabel('URL').fill('javascript:alert(1)');
  await popover.getByRole('button', { name: '保存' }).click();
  const alert = popover.getByRole('alert');
  await expect(alert).toBeVisible();
  const layers = await page.evaluate(() => ({ popover: getComputedStyle(document.querySelector('.writer-link-popover')!).zIndex, toolbar: getComputedStyle(document.querySelector('.writer-mobile-toolbar')!).zIndex }));
  expect(Number(layers.popover)).toBeGreaterThan(Number(layers.toolbar));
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
  expect(geometry).toHaveLength(6);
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
  const paragraph = page.locator('.ProseMirror p').first();
  await paragraph.tap();
  await paragraph.evaluate(element => {
    const range = document.createRange(); range.selectNodeContents(element);
    const selection = window.getSelection(); selection?.removeAllRanges(); selection?.addRange(range);
  });
  await toolbar.getByRole('button', { name: '挿入' }).click();
  await expect(menu).toBeVisible();
  await toolbar.getByRole('button', { name: 'リンク' }).click();
  const popover = page.getByRole('dialog', { name: 'リンク' });
  await expect(menu).toHaveCount(0);
  await expect(popover).toBeVisible();
  await toolbar.getByRole('button', { name: 'キーボードを閉じる' }).click();
  await expect(popover).toHaveCount(0);
  await expect(toolbar).toHaveCount(0);
  await page.locator('.ProseMirror p').last().tap();
  await expect(toolbar).toBeVisible();
  await page.setViewportSize({ width: 800, height: 844 });
  await expect(page.getByRole('button', { name: '挿入メニュー' })).toBeVisible();
  await expect(toolbar).toHaveCount(0);
  await context.close();
});

test('Enter while composing in the link URL input does not apply or close, while a plain Enter applies the link', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();
  await open(page);
  await selectParagraph(page, 1);
  const toolbar = page.getByRole('toolbar', { name: '書式' });
  await toolbar.getByRole('button', { name: 'リンク', exact: true }).click();
  const popover = page.getByRole('dialog', { name: 'リンク' });
  const urlInput = popover.getByLabel('URL');
  await urlInput.fill('https://example.com/ime-link');

  for (const ime of [{ isComposing: true, keyCode: 13 }, { isComposing: false, keyCode: 229 }]) {
    await urlInput.evaluate((element, { isComposing, keyCode }) => {
      const event = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true, isComposing });
      Object.defineProperty(event, 'keyCode', { get: () => keyCode });
      element.dispatchEvent(event);
    }, ime);
    await expect(popover, `IME Enter (${JSON.stringify(ime)}) keeps the link popover open`).toBeVisible();
    await expect(page.locator('.ProseMirror a')).toHaveCount(0);
  }

  for (const ime of [{ isComposing: true, keyCode: 27 }, { isComposing: false, keyCode: 229 }]) {
    await urlInput.evaluate((element, { isComposing, keyCode }) => {
      const event = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true, isComposing });
      Object.defineProperty(event, 'keyCode', { get: () => keyCode });
      element.dispatchEvent(event);
    }, ime);
    await expect(popover, `IME Escape (${JSON.stringify(ime)}) keeps the link popover open`).toBeVisible();
  }

  await urlInput.press('Enter');
  await expect(popover).toHaveCount(0);
  await expect(page.locator('.ProseMirror a').first()).toHaveAttribute('href', 'https://example.com/ime-link');
  await context.close();
});

test('Enter while composing in the code block language input keeps the picker open, while a plain Enter closes it', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();
  await open(page);
  await page.locator('.ProseMirror p').last().click();
  await page.keyboard.press('End');
  await page.keyboard.press('/');
  const menu = page.getByRole('menu', { name: '挿入' });
  await menu.getByRole('menuitem', { name: 'コード' }).click();
  const code = page.locator('.ProseMirror pre');
  await code.getByRole('button', { name: /コード言語/ }).click();
  const langInput = code.getByLabel('コード言語を入力');
  await langInput.fill('typescript');

  for (const ime of [{ isComposing: true, keyCode: 13 }, { isComposing: false, keyCode: 229 }]) {
    await langInput.evaluate((element, { isComposing, keyCode }) => {
      const event = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true, isComposing });
      Object.defineProperty(event, 'keyCode', { get: () => keyCode });
      element.dispatchEvent(event);
    }, ime);
    await expect(langInput, `IME Enter (${JSON.stringify(ime)}) keeps the language input open`).toBeVisible();
  }

  for (const ime of [{ isComposing: true, keyCode: 27 }, { isComposing: false, keyCode: 229 }]) {
    await langInput.evaluate((element, { isComposing, keyCode }) => {
      const event = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true, isComposing });
      Object.defineProperty(event, 'keyCode', { get: () => keyCode });
      element.dispatchEvent(event);
    }, ime);
    await expect(langInput, `IME Escape (${JSON.stringify(ime)}) keeps the language input open`).toBeVisible();
  }

  await langInput.press('Enter');
  await expect(langInput).toHaveCount(0);
  await expect(code.getByRole('button', { name: /コード言語/ })).toHaveText('typescript');
  await context.close();
});
