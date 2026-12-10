import { test, expect } from '@playwright/test';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';

const fixture = path.resolve('test/fixtures/run');
const json = value => JSON.stringify(value);

test('inline suggestion follows an IME edit elsewhere, reloads from sidecar, and accepts into saved markdown', async ({ page }) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-suggestion-e2e-'));
  const run = path.join(tmp, 'run');
  await cp(fixture, run, { recursive: true });
  const listing = JSON.parse(await readFile(path.join(run, 'editor-targets.json'), 'utf8'));
  listing.targets = [{ id: 'suggestion-sample', title: 'Suggestion sample', medium: 'Synthetic', version: 'test', source: '05_final/suggestion-sample.md' }];
  await writeFile(path.join(run, 'editor-targets.json'), json(listing));
  const original = '# Suggestion sample\n\nReplace this phrase.\n\nKeep this paragraph.\n';
  await writeFile(path.join(run, '05_final/suggestion-sample.md'), original);
  const server = await createEditorServer({ run, port: 0 });
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    await page.goto(`${origin}/?__test=1`);
    const editor = page.locator('.ProseMirror');
    await expect(editor).toContainText('Keep this paragraph.');
    await page.setViewportSize({ width: 1440, height: 900 });
    const hiddenMobileClasses = await page.evaluate(() => ['mobile-menu-trigger', 'mobile-editor-menu', 'suggestion-sheet-peek', 'search-sheet-peek'].map(className => { const element = document.createElement('div'); element.className = className; document.body.append(element); const display = getComputedStyle(element).display; element.remove(); return display; }));
    expect(hiddenMobileClasses).toEqual(['none', 'none', 'none', 'none']);
    await page.waitForFunction(() => typeof (window as Window & { __bragiInjectSuggestion?: unknown }).__bragiInjectSuggestion === 'function');
    const injected = await page.evaluate(() => (window as Window & { __bragiInjectSuggestion?: (quote: string, replacement: string) => boolean }).__bragiInjectSuggestion?.('Replace this phrase.', 'Use this wording.') ?? false);
    expect(injected).toBe(true);
    await expect(page.locator('.suggestion-deleted')).toHaveText('Replace this phrase.');
    await expect(page.locator('.suggestion-inserted')).toHaveText('Use this wording.');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.keyboard.press('Escape');
    await expect(page.locator('.suggestion-list')).toBeVisible();
    await page.getByRole('button', { name: '編集メニュー' }).click();
    await page.getByRole('menuitem', { name: '検索・置換', exact: true }).click();
    await expect(page.getByRole('dialog', { name: '検索・置換' })).toBeVisible();
    await expect(page.locator('.suggestion-list')).toHaveCount(0);
    await page.getByRole('button', { name: '検索・置換を展開' }).click();
    await page.getByLabel('検索語').fill('Replace');
    await page.getByRole('button', { name: '検索・置換を折りたたむ' }).click();
    await editor.locator('p').first().click({ timeout: 3000 });
    await expect.poll(() => page.evaluate(() => document.activeElement?.classList.contains('ProseMirror'))).toBe(true);
    await expect(page.getByRole('dialog', { name: '検索・置換' })).toBeVisible();
    await page.locator('.search-sheet-peek').getByRole('button', { name: '次へ' }).click();
    await expect(page.locator('.search-replace')).not.toHaveClass(/is-collapsed/);
    // The hit scrolls (smoothly) above the opened sheet, also under the two-row phone masthead.
    await expect.poll(() => page.evaluate(() => { const quote = document.querySelector('.ProseMirror p')!.getBoundingClientRect(); const sheet = document.querySelector('.search-replace')!.getBoundingClientRect(); return quote.top >= 0 && quote.bottom < sheet.top; })).toBe(true);
    await page.keyboard.press('Escape');
    await page.locator('.doc-title').click();
    await expect(page.getByRole('dialog', { name: /原稿を開く/ })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: /原稿を開く/ })).toHaveCount(0);
    await expect(page.locator('.suggestion-list')).toBeVisible();
    await page.locator('.doc-title').click();
    const suggestionPeek = await page.getByRole('button', { name: '提案を開く' }).boundingBox();
    expect(suggestionPeek).not.toBeNull();
    await page.mouse.click(suggestionPeek!.x + suggestionPeek!.width / 2, suggestionPeek!.y + suggestionPeek!.height / 2);
    await expect(page.locator('.suggestion-list.is-open')).toHaveCount(0);
    await expect(page.locator('.suggestion-sheet-peek [aria-label="提案を閉じる"]')).toHaveCount(0);
    await expect(page.locator('.suggestion-sheet-peek [aria-label="提案を開く"]')).toBeVisible();
    await page.locator('.suggestion-sheet-peek [aria-label="提案を開く"]').click();
    await expect(page.locator('.suggestion-sheet-peek [aria-label="提案を閉じる"]')).toBeVisible();
    await page.locator('.suggestion-sheet-peek [aria-label="提案を閉じる"]').click();
    await expect(page.locator('.suggestion-sheet-peek [aria-label="提案を閉じる"]')).toHaveCount(0);
    await expect(page.locator('.suggestion-sheet-peek [aria-label="提案を開く"]')).toBeVisible();
    await expect(page.getByRole('dialog', { name: /原稿を開く/ })).toHaveCount(0);
    await page.getByRole('button', { name: '編集メニュー' }).click();
    await expect(page.locator('.mobile-editor-menu')).toBeVisible();
    await page.setViewportSize({ width: 1024, height: 900 });
    await expect(page.locator('.mobile-editor-menu')).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('.mobile-editor-menu')).toHaveCount(0);
    await page.setViewportSize({ width: 1280, height: 900 });

    await editor.locator('p').nth(1).click();
    await page.keyboard.press('End');
    await editor.evaluate(node => node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' })));
    await page.keyboard.insertText('かな');
    await editor.evaluate(node => node.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'かな' })));
    await expect(editor).toContainText('Keep this paragraph.かな');
    await expect(page.locator('.suggestion-deleted')).toHaveText('Replace this phrase.');
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 8000 });
    await expect.poll(async () => (await (await page.request.get(`${origin}/api/drafts/suggestion-sample`)).json()).suggestions.length).toBe(1);

    await page.reload();
    await expect(page.locator('.suggestion-deleted')).toHaveText('Replace this phrase.');
    await page.getByRole('button', { name: '採る' }).click();
    await expect(editor).toContainText('Use this wording.');
    await expect(editor).not.toContainText('Replace this phrase.');
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 8000 });
    await expect.poll(async () => (await (await page.request.get(`${origin}/api/drafts/suggestion-sample`)).json()).suggestions).toEqual([]);
    const saved = await (await page.request.get(`${origin}/api/drafts/suggestion-sample`)).json();
    expect(saved.state.markdown).toBe('# Suggestion sample\n\nUse this wording.\n\nKeep this paragraph.かな\n');
    expect(await readFile(path.join(run, '05_final/suggestion-sample.md'), 'utf8')).toBe(original);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(tmp, { recursive: true, force: true });
  }
});

test('switching targets immediately after acceptance saves markdown and suggestion state', async ({ page }) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-suggestion-switch-e2e-'));
  const run = path.join(tmp, 'run');
  await cp(fixture, run, { recursive: true });
  const listing = JSON.parse(await readFile(path.join(run, 'editor-targets.json'), 'utf8'));
  listing.targets = [
    { id: 'suggestion-sample', title: 'Suggestion sample', medium: 'Synthetic', version: 'test', source: '05_final/suggestion-sample.md' },
    { id: 'other-sample', title: 'Other sample', medium: 'Synthetic', version: 'test', source: '05_final/other-sample.md' },
  ];
  await writeFile(path.join(run, 'editor-targets.json'), json(listing));
  await writeFile(path.join(run, '05_final/suggestion-sample.md'), '# Suggestion sample\n\nReplace this phrase.\n');
  await writeFile(path.join(run, '05_final/other-sample.md'), '# Other sample\n\nOther text.\n');
  const server = await createEditorServer({ run, port: 0 });
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    await page.goto(`${origin}/?__test=1`);
    const editor = page.locator('.ProseMirror');
    await expect(editor).toContainText('Replace this phrase.');
    await page.waitForFunction(() => typeof (window as Window & { __bragiInjectSuggestion?: unknown }).__bragiInjectSuggestion === 'function');
    expect(await page.evaluate(() => (window as Window & { __bragiInjectSuggestion?: (quote: string, replacement: string) => boolean }).__bragiInjectSuggestion?.('Replace this phrase.', 'Use this wording.') ?? false)).toBe(true);
    await page.getByRole('button', { name: '採る' }).click();
    await expect(editor).toContainText('Use this wording.');
    await page.getByRole('button', { name: /Suggestion sample/ }).click();
    await page.getByRole('button', { name: /Other sample/ }).click();
    await expect(page.locator('.doc-title')).toContainText('Other sample');
    const saved = await (await page.request.get(`${origin}/api/drafts/suggestion-sample`)).json();
    expect(saved.state.markdown).toBe('# Suggestion sample\n\nUse this wording.\n');
    expect(saved.suggestions).toEqual([]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(tmp, { recursive: true, force: true });
  }
});

test('search next navigates each repeated match in formatted text', async ({ page }) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-search-navigation-e2e-'));
  const run = path.join(tmp, 'run');
  await cp(fixture, run, { recursive: true });
  const listing = JSON.parse(await readFile(path.join(run, 'editor-targets.json'), 'utf8'));
  listing.targets = [{ id: 'search-sample', title: 'Search sample', medium: 'Synthetic', version: 'test', source: '05_final/search-sample.md' }];
  await writeFile(path.join(run, 'editor-targets.json'), json(listing));
  const filler = Array.from({ length: 24 }, (_, index) => `Filler paragraph ${index + 1}.`).join('\n\n');
  await writeFile(path.join(run, '05_final/search-sample.md'), `# Search sample\n\nphrase first\n\n${filler}\n\n**phrase second**\n`);
  const server = await createEditorServer({ run, port: 0 });
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${origin}/?__test=1`);
    await expect(page.locator('.ProseMirror')).toContainText('phrase second');
    await page.getByRole('button', { name: '編集メニュー' }).click();
    await page.getByRole('menuitem', { name: '検索・置換', exact: true }).click();
    await page.getByRole('button', { name: '検索・置換を展開' }).click();
    await page.getByLabel('検索語').fill('phrase');
    await expect(page.locator('.search-sheet-peek')).toContainText('2 件');
    const next = page.locator('.search-sheet-peek').getByRole('button', { name: '次へ' });
    await next.click();
    await page.waitForFunction(() => { const match = [...document.querySelectorAll('.ProseMirror p')].find(element => element.textContent?.includes('phrase first')); const sheet = document.querySelector('.search-replace'); return Boolean(match && sheet && match.getBoundingClientRect().top >= 56 && match.getBoundingClientRect().bottom < sheet.getBoundingClientRect().top); });
    await next.click();
    await page.getByLabel('検索語').fill('**phrase second**');
    await expect(page.locator('.search-sheet-peek')).toContainText('1 件');
    await next.click();
    await page.waitForFunction(() => { const match = [...document.querySelectorAll('.ProseMirror p')].find(element => element.textContent?.includes('phrase second')); const sheet = document.querySelector('.search-replace'); return Boolean(match && sheet && match.getBoundingClientRect().top >= 56 && match.getBoundingClientRect().bottom < sheet.getBoundingClientRect().top); }, undefined, { timeout: 4000 });
    const firstTop = await page.locator('.ProseMirror p').filter({ hasText: 'phrase first' }).evaluate(element => element.getBoundingClientRect().top);
    expect(firstTop).toBeLessThan(0);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(tmp, { recursive: true, force: true });
  }
});

test('suggestion next expands the peek and keeps its quote above the sheet', async ({ page }) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-suggestion-next-e2e-'));
  const run = path.join(tmp, 'run');
  await cp(fixture, run, { recursive: true });
  const listing = JSON.parse(await readFile(path.join(run, 'editor-targets.json'), 'utf8'));
  listing.targets = [{ id: 'suggestion-next', title: 'Suggestion next', medium: 'Synthetic', version: 'test', source: '05_final/suggestion-next.md' }];
  await writeFile(path.join(run, 'editor-targets.json'), json(listing));
  const quote = 'Target sentence near the end.';
  const filler = Array.from({ length: 24 }, (_, index) => `Filler paragraph ${index + 1}.`).join('\n\n');
  await writeFile(path.join(run, '05_final/suggestion-next.md'), `# Suggestion next\n\nEarly words. ${quote}\n\n${filler}\n\nLead words before the target. ${quote}\n`);
  const server = await createEditorServer({ run, port: 0 });
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${origin}/?__test=1`);
    await expect(page.locator('.ProseMirror')).toContainText(quote);
    await page.waitForFunction(() => typeof (window as Window & { __bragiInjectSuggestion?: unknown }).__bragiInjectSuggestion === 'function');
    expect(await page.evaluate((text) => (window as Window & { __bragiInjectSuggestion?: (quote: string, replacement: string, occurrence?: number) => boolean }).__bragiInjectSuggestion?.(text, 'Revised sentence.', 2) ?? false, quote)).toBe(true);
    const peek = page.locator('.suggestion-sheet-peek');
    await expect(peek).toBeVisible();
    await expect(peek.locator('[aria-label="提案を閉じる"]')).toHaveCount(0);
    await peek.getByRole('button', { name: '次へ' }).click();
    await expect(page.locator('.suggestion-list.is-open')).toBeVisible();
    await expect(peek.locator('[aria-label="提案を閉じる"]').last()).toBeVisible();
    await page.waitForFunction((text) => {
      const quoteElement = [...document.querySelectorAll('.ProseMirror p')].find(element => element.textContent?.startsWith('Lead words before the target.') && element.textContent.includes(text));
      const sheet = document.querySelector('.suggestion-list');
      return Boolean(quoteElement && sheet && sheet.classList.contains('is-open') && quoteElement.getBoundingClientRect().top >= 56 && quoteElement.getBoundingClientRect().bottom < sheet.getBoundingClientRect().top);
    }, quote);
    await peek.locator('[aria-label="提案を閉じる"]').last().click();
    await expect(page.locator('.suggestion-list.is-open')).toHaveCount(0);
    await expect(peek.locator('[aria-label="提案を開く"]')).toBeVisible();
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(tmp, { recursive: true, force: true });
  }
});
