import { test, expect, type Page } from '@playwright/test';
import { cp, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';

const fixture = path.resolve('test/fixtures/run');
const evidence = process.env.BRAGI_EVIDENCE_DIR || path.join('test-results', 'evidence');
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
let temp: string, run: string, server: Awaited<ReturnType<typeof createEditorServer>>;

test.beforeEach(async () => {
  await mkdir(evidence, { recursive: true });
  temp = await mkdtemp(path.join(os.tmpdir(), 'bragi-images-'));
  run = path.join(temp, 'run');
  await cp(fixture, run, { recursive: true });
  await mkdir(path.join(run, '05_final/images'), { recursive: true });
  await writeFile(path.join(run, '05_final/images/fig.png'), PNG);
  await writeFile(path.join(run, '05_final/images-draft.md'), '# Images\n\nIntro paragraph.\n\n![既存の図](images/fig.png)\n\nLast paragraph.\n');
  await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify({ targets: [{ id: 'images-draft', title: 'Images', medium: 'note', version: 'draft', source: '05_final/images-draft.md' }] }));
  server = await createEditorServer({ run, port: 0 });
});
test.afterEach(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  if (temp) await rm(temp, { recursive: true, force: true });
});

const saved = () => readFile(path.join(run, '05_final/editor/images-draft/nat-final.md'), 'utf8');
const loaded = (page: Page, index: number) => expect.poll(() => page.locator('.ProseMirror .writer-image img').nth(index).evaluate(img => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0)).toBe(true);
// A wide PNG drawn in the page, so the upload path has to scale it down.
const widePng = async (page: Page) => Buffer.from((await page.evaluate(() => {
  const canvas = document.createElement('canvas'); canvas.width = 3000; canvas.height = 1000;
  const context = canvas.getContext('2d')!; context.fillStyle = '#4a7'; context.fillRect(0, 0, 3000, 1000); context.fillStyle = '#fff'; context.fillRect(100, 100, 800, 400);
  return canvas.toDataURL('image/png');
})).split(',')[1], 'base64');
const pngWidth = (bytes: Buffer) => bytes.readUInt32BE(16);

test('a draft with images stays editable, shows them, and inserts uploads with alt text', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const editor = page.locator('.ProseMirror');
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  await loaded(page, 0);
  await expect(page.locator('.ProseMirror .writer-image img').first()).toHaveAttribute('alt', '既存の図');

  await page.locator('.ProseMirror p').last().click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: '挿入メニュー' }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('menu', { name: '挿入' }).getByRole('menuitem', { name: '画像' }).click();
  await (await chooser).setFiles({ name: 'Wide Chart.png', mimeType: 'image/png', buffer: await widePng(page) });
  await expect(page.locator('.ProseMirror .writer-image img')).toHaveCount(2);
  await loaded(page, 1);
  await page.getByRole('button', { name: '画像の説明を追加' }).click();
  await page.getByLabel('画像の説明（代替テキスト）').fill('横長のグラフ');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('status').first()).toHaveAttribute('data-save-state', 'saved', { timeout: 5000 });
  await expect.poll(saved).toMatch(/!\[横長のグラフ\]\(images\/wide-chart-\d{8}-[0-9a-f]{6}\.png\)/);
  const markdown = await saved();
  expect(markdown).toContain('![既存の図](images/fig.png)');
  const uploaded = markdown.match(/images\/(wide-chart-[^)]+\.png)/)![1];
  const bytes = await readFile(path.join(run, '05_final/images', uploaded));
  expect(pngWidth(bytes)).toBe(2400);
  await page.screenshot({ path: path.join(evidence, 'desktop-image.png') });

  // Pasting an image file inserts it at the caret.
  await page.locator('.ProseMirror p').first().click();
  await page.keyboard.press('End');
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas'); canvas.width = 40; canvas.height = 30;
    canvas.getContext('2d')!.fillRect(0, 0, 20, 15);
    const blob = await new Promise<Blob>(resolve => canvas.toBlob(b => resolve(b!), 'image/png'));
    const data = new DataTransfer();
    data.items.add(new File([blob], 'pasted.png', { type: 'image/png' }));
    const ev = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
        document.querySelector('.ProseMirror')!.dispatchEvent(ev);
  });
  await expect(page.locator('.ProseMirror .writer-image img')).toHaveCount(3);
  await expect.poll(async () => (await saved()).match(/!\[\]\(images\/pasted-\d{8}-[0-9a-f]{6}\.png\)/) !== null).toBe(true);
  expect((await readdir(path.join(run, '05_final/images'))).length).toBe(3);
  await context.close();
});

test('iPhone insert sheet adds a photo that fits the column', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await loaded(page, 0);
  await page.locator('.ProseMirror p').last().tap();
  // Typing shows the note button by the caret; it must not push the page sideways.
  await page.keyboard.type('xy');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  const toolbar = page.getByRole('toolbar', { name: '編集' });
  await toolbar.getByRole('button', { name: '挿入' }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('menu', { name: '挿入' }).getByRole('menuitem', { name: '画像' }).tap();
  await (await chooser).setFiles({ name: 'IMG_0001.png', mimeType: 'image/png', buffer: await widePng(page) });
  await expect(page.locator('.ProseMirror .writer-image img')).toHaveCount(2);
  await loaded(page, 1);
  const fit = await page.evaluate(() => {
    const img = document.querySelectorAll('.ProseMirror .writer-image img')[1].getBoundingClientRect();
    const column = document.querySelector('.ProseMirror')!.getBoundingClientRect();
    return { img: img.right, column: column.right, client: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth };
  });
  expect(fit.img).toBeLessThanOrEqual(fit.column + 1);
  expect(fit.scroll).toBeLessThanOrEqual(fit.client);
  await expect.poll(async () => /!\[\]\(images\/img-0001-\d{8}-[0-9a-f]{6}\.png\)/.test(await saved().catch(() => ''))).toBe(true);
  await page.screenshot({ path: path.join(evidence, 'mobile-image.png') });
  await context.close();
});

test('switching drafts while an upload is pending leaves the new draft untouched', async ({ page }) => {
  await writeFile(path.join(run, '05_final/other.md'), '# Other draft\n\nKeep this paragraph unchanged.\n');
  await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify({ targets: [
    { id: 'images-draft', title: 'Images', medium: 'note', version: 'draft', source: '05_final/images-draft.md' },
    { id: 'other', title: 'Other draft', medium: 'note', version: 'draft', source: '05_final/other.md' },
  ] }));
  await new Promise(resolve => server.close(resolve));
  server = await createEditorServer({ run, port: 0 });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/assets', async route => { await held; await route.continue(); });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await loaded(page, 0);
  await page.locator('.ProseMirror p').last().click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: '挿入メニュー' }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('menu', { name: '挿入' }).getByRole('menuitem', { name: '画像' }).click();
  await (await chooser).setFiles([{ name: 'one.png', mimeType: 'image/png', buffer: await widePng(page) }, { name: 'two.png', mimeType: 'image/png', buffer: await widePng(page) }]);
  await expect(page.locator('.writer-image-status')).toContainText('画像を追加中');
  await page.getByRole('button', { name: /^Images/ }).click();
  await page.getByRole('dialog', { name: /原稿を開く/ }).getByRole('button', { name: /Other draft/ }).click();
  await expect(page.locator('.doc-title')).toContainText('Other draft');
  release();
  await page.waitForTimeout(1500);
  await expect(page.locator('.ProseMirror .writer-image')).toHaveCount(0);
  await expect(page.locator('.writer-image-status')).toHaveCount(0);
  await expect(page.locator('.ProseMirror')).toContainText('Keep this paragraph unchanged.');
  expect(await readFile(path.join(run, '05_final/editor/other/nat-final.md'), 'utf8').catch(() => '')).not.toContain('images/');
  // The second file is never sent once the writer has left the draft.
  expect((await readdir(path.join(run, '05_final/images'))).length).toBe(2);
});

test('Enter that confirms an IME conversion keeps the alt field open', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await loaded(page, 0);
  await page.getByRole('button', { name: '画像の説明を編集: 既存の図' }).click();
  const field = page.getByLabel('画像の説明（代替テキスト）');
  await field.evaluate(input => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, keyCode: 229, bubbles: true, cancelable: true })));
  await expect(field).toBeVisible();
  await field.press('Enter');
  await expect(field).toHaveCount(0);
});
