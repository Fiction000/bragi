// Typing writes the article out as Markdown only when the writer pauses. Whatever reads it before then gets every
// character typed: a save pressed at once, and the check a save makes when it comes back while more was typed.
import { test, expect, type Page, type Request, type Route } from '@playwright/test';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error a plain .mjs module without types
import { createEditorServer } from '../../server.mjs';

const fixture = path.resolve('test/fixtures/run');
const ARTICLE = '# 朝の散歩\n\n最初の段落です。\n\n二つ目の段落です。\n';

let server: any, tmp = '', port = 0;

test.beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-idle-write-'));
  const run = path.join(tmp, 'run');
  await cp(fixture, run, { recursive: true });
  await writeFile(path.join(run, '05_final', 'walk.md'), ARTICLE);
  await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify({ targets: [{ id: 'walk', title: '朝の散歩', medium: 'Zenn', version: 'draft', source: '05_final/walk.md' }] }));
  server = await createEditorServer({ run, port: 0 });
  port = server.address().port;
});

test.afterEach(async () => {
  if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  server = undefined;
  await rm(tmp, { recursive: true, force: true });
});

const markdownOf = (request: Request) => JSON.parse(request.postData() ?? '{}').state?.markdown as string;

async function open(page: Page) {
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await page.locator('.ProseMirror p').first().click();
  await page.keyboard.press('End');
}

test('⌘S pressed right after typing saves every key typed', async ({ page }) => {
  await open(page);
  const puts: string[] = [];
  page.on('request', request => { if (request.method() === 'PUT' && request.url().includes('/api/drafts/')) puts.push(markdownOf(request)); });
  await page.keyboard.type('すぐ保存', { delay: 10 });
  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(() => puts.length, { timeout: 2000 }).toBeGreaterThan(0);
  expect(puts[0]).toContain('最初の段落です。すぐ保存');
  await expect(page.locator('.save-state')).toHaveText('保存済み');
});

test('text typed while a save is on its way is saved after it, never taken as saved', async ({ page }) => {
  await open(page);
  const puts: string[] = [];
  let hold: Route | null = null;
  await page.route('**/api/drafts/walk', async route => {
    if (route.request().method() !== 'PUT') return route.continue();
    puts.push(markdownOf(route.request()));
    if (puts.length === 1) { hold = route; return; }
    await route.continue();
  });
  await page.keyboard.type('一回目');
  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(() => hold !== null).toBe(true);
  // Typed while the first save is held, and the save answered before the pause would write it out.
  await page.keyboard.type('二回目');
  await (hold as unknown as Route).continue();
  await expect.poll(() => puts.length, { timeout: 5000 }).toBeGreaterThan(1);
  expect(puts[0]).toContain('一回目');
  expect(puts[0]).not.toContain('二回目');
  expect(puts.at(-1)).toContain('一回目二回目');
  await expect(page.locator('.save-state')).toHaveText('保存済み', { timeout: 5000 });
});
