import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error shared plain .mjs fixture
import { stopServer } from '../fixtures/stop-server.mjs';

const EVIDENCE = process.env.BRAGI_EVIDENCE_DIR ?? '';
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

let home: string;
let vault: string;
let server: ChildProcess | null = null;
let origin: string;

async function startDesktopServer(files: Record<string, string>, folders: string[]) {
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-m2-e2e-')));
  vault = path.join(home, 'Vault');
  await mkdir(path.join(vault, '.bragi', 'ledger'), { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(vault, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content);
  }
  await writeFile(
    path.join(home, 'bragi.config.json'),
    JSON.stringify({
      layout: 'plain',
      vault,
      drafts: '.bragi/runs',
      ledger: '.bragi/ledger',
      proposals: '.bragi/proposals',
      scope: { kind: 'obsidian', folders },
    }),
  );
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    TMPDIR: home,
    BRAGI_CONFIG: path.join(home, 'bragi.config.json'),
  };
  const child = (server = spawn(process.execPath, [path.resolve('server.mjs'), '--desktop', '--port', '0'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
  let stderr = '';
  child.stderr!.on('data', chunk => { stderr += chunk; });
  origin = await new Promise((resolve, reject) => {
    child.stdout!.on('data', chunk => {
      const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(String(chunk));
      if (m) resolve(m[1]);
    });
    child.on('exit', code => reject(new Error(`server exited ${code}: ${stderr}`)));
  });
}

test.afterEach(async () => {
  await stopServer(server);
  server = null;
  if (home) await rm(home, { recursive: true, force: true });
});

async function expectNoHorizontalOverflow(page: Page, viewportWidth: number, rootSelector: string) {
  const issues = await page.evaluate(({ rootSel, vw }) => {
    const root = document.querySelector(rootSel);
    if (!root) return [`missing root ${rootSel}`];
    const bad: string[] = [];
    if (document.documentElement.scrollWidth > vw + 1) {
      bad.push(`documentElement.scrollWidth=${document.documentElement.scrollWidth} > ${vw}`);
    }
    for (const el of [root, ...root.querySelectorAll('*')]) {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
      if (el.classList.contains('sr-only')) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (rect.left < -1 || rect.right > vw + 1) {
        const cls = typeof el.className === 'string' && el.className.trim() ? `.${el.className.trim().split(/\s+/).join('.')}` : '';
        bad.push(`${el.tagName.toLowerCase()}${cls} [${rect.left.toFixed(1)}, ${rect.right.toFixed(1)}] > ${vw}`);
      }
    }
    return bad;
  }, { rootSel: rootSelector, vw: viewportWidth });
  expect(issues, `Horizontal overflow at ${viewportWidth}px`).toEqual([]);
}

const settled = (page: Page) => page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => null))));

async function capture(page: Page, name: string) {
  if (!EVIDENCE) return;
  await mkdir(EVIDENCE, { recursive: true });
  await settled(page);
  await page.screenshot({ path: path.join(EVIDENCE, name) });
}

test('dashboard create -> editor input -> finish -> reflected in list and on disk', async ({ page }) => {
  await startDesktopServer(
    {
      'Blog/sample-one.md': '# サンプル記事 1\n\n最初の本文です。\n',
      'Inbox/sample-two.md': '# サンプル記事 2\n\n二つ目の本文です。\n',
    },
    ['Blog', 'Inbox'],
  );
  const errors: string[] = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(String(e)));

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);
  await expect(page.getByRole('heading', { name: '下書き', exact: true })).toBeVisible();

  await page.getByRole('button', { name: '新しく書く' }).click();
  const dialog = page.locator('dialog.draft-dialog[open]');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('タイトル').fill('朝の新規記事');
  await dialog.getByLabel('保存先フォルダ').selectOption('Inbox');
  await expect(dialog.getByTestId('create-filename-preview')).toContainText('Inbox/朝の新規記事.md');

  const createResp = page.waitForResponse(r => r.url().endsWith('/api/drafts/create') && r.request().method() === 'POST');
  await dialog.getByRole('button', { name: '作って書き始める' }).click();
  expect((await createResp).status()).toBe(201);

  await expect(page).toHaveURL(/\/r\/[A-Za-z0-9_-]+\/$/);
  await expect(page.locator('.doc-title')).toContainText('朝の新規記事');
  const prose = page.locator('.ProseMirror');
  await expect(prose).toBeVisible();

  const saveResp = page.waitForResponse(r => /\/api\/drafts\/text$/.test(r.url()) && r.request().method() === 'PUT');
  await prose.click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('新しく書いた本文の段落です。');
  expect((await saveResp).status()).toBe(200);
  await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved');

  const finishResp = page.waitForResponse(r => /\/api\/drafts\/text\/finish$/.test(r.url()) && r.request().method() === 'POST');
  await page.locator('.finish-primary').click();
  expect((await finishResp).status()).toBe(200);
  await expect(page.getByRole('heading', { name: '直し終えました' })).toBeVisible();

  const diskText = await readFile(path.join(vault, 'Inbox', '朝の新規記事.md'), 'utf8');
  expect(diskText).toContain('# 朝の新規記事');
  expect(diskText).toContain('新しく書いた本文の段落です。');

  await page.getByRole('link', { name: '一覧へ' }).or(page.getByRole('link', { name: '下書き一覧へ戻る' })).first().click();
  await expect(page.getByRole('heading', { name: '下書き', exact: true })).toBeVisible();
  await expect(page.locator('[data-section="finished"]')).toContainText('朝の新規記事');
  expect(errors).toEqual([]);
});

test('duplicate from dashboard and editor keeps original file intact and allows independent edits (no delete UI)', async ({ page }) => {
  const originalText = '---\ntags: [memo]\n---\n\n# 元記事のタイトル\n\n元の本文です。\n';
  await startDesktopServer({ 'Blog/origin.md': originalText }, ['Blog']);
  const errors: string[] = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(String(e)));

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);
  await expect(page.locator('.q-row')).toHaveCount(1);
  const origSlug = await page.locator('.q-row').first().getAttribute('data-slug');
  expect(origSlug).toBeTruthy();

  // Dashboard row menu: verify Rename + Duplicate exist and NO delete UI exists
  const rowTrigger = page.getByRole('button', { name: '元記事のタイトルの操作' });
  await rowTrigger.click();
  const rowMenu = page.locator('.q-row .row-menu-list');
  await expect(rowMenu).toBeVisible();
  await expect(rowMenu.getByRole('menuitem')).toHaveText(['名前を変える', '複製する']);

  const dupDashResp = page.waitForResponse(r => r.url().endsWith('/api/drafts/duplicate') && r.request().method() === 'POST');
  await rowMenu.getByRole('menuitem', { name: '複製する' }).click();
  expect((await dupDashResp).status()).toBe(200);
  await expect(page.locator('.q-row')).toHaveCount(2);
  expect(await readFile(path.join(vault, 'Blog', 'origin.md'), 'utf8')).toBe(originalText);
  expect(await readFile(path.join(vault, 'Blog', 'origin-copy.md'), 'utf8')).toBe(originalText);

  // Open the original article specifically and duplicate from editor ⋯ menu
  await page.locator(`.q-row[data-slug="${origSlug}"] a.open`).click();
  await expect(page.locator('.doc-title')).toContainText('元記事のタイトル');
  const firstUrl = page.url();

  await page.getByRole('button', { name: '編集メニュー' }).click();
  const editorMenu = page.locator('.mobile-editor-menu');
  await expect(editorMenu).toBeVisible();
  await expect(editorMenu.getByRole('button', { name: '名前を変える' })).toBeVisible();
  await expect(editorMenu.getByRole('button', { name: '複製する' })).toBeVisible();
  await expect(editorMenu.getByRole('button', { name: /削除|Delete/i })).toHaveCount(0);

  const dupEditorResp = page.waitForResponse(r => r.url().endsWith('/api/drafts/duplicate') && r.request().method() === 'POST');
  await editorMenu.getByRole('button', { name: '複製する' }).click();
  expect((await dupEditorResp).status()).toBe(200);
  await expect(page).not.toHaveURL(firstUrl);

  // Edit and finish the copy independently -> original file remains untouched
  const prose = page.locator('.ProseMirror');
  const saveCopy = page.waitForResponse(r => /\/api\/drafts\/text$/.test(r.url()) && r.request().method() === 'PUT');
  await prose.click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('複製側だけの独立した追記です。');
  expect((await saveCopy).status()).toBe(200);
  await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved');

  const finishCopy = page.waitForResponse(r => /\/api\/drafts\/text\/finish$/.test(r.url()) && r.request().method() === 'POST');
  await page.locator('.finish-primary').click();
  expect((await finishCopy).status()).toBe(200);

  expect(await readFile(path.join(vault, 'Blog', 'origin.md'), 'utf8')).toBe(originalText);
  const copy2Text = await readFile(path.join(vault, 'Blog', 'origin-copy-2.md'), 'utf8');
  expect(copy2Text).toContain('複製側だけの独立した追記です。');
  expect(errors).toEqual([]);
});

test('rename from dashboard and editor updates URL/file, flushes unsaved edits, and keeps Cmd+Z boundary intact', async ({ page }) => {
  await startDesktopServer(
    {
      'Blog/first-draft.md': '# リネーム検証\n\n元の段落。\n',
      'Blog/other.md': '# 別の記事\n\n他ファイル。\n',
    },
    ['Blog'],
  );
  const errors: string[] = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(String(e)));

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);

  // 1. Rename from dashboard row menu
  await page.getByRole('button', { name: '別の記事の操作' }).click();
  await page.locator('.q-row .row-menu-list').getByRole('menuitem', { name: '名前を変える' }).click();
  const dashRenameDialog = page.locator('dialog.draft-dialog[open]');
  await expect(dashRenameDialog).toBeVisible();
  await dashRenameDialog.getByLabel('新しいファイル名').fill('other-renamed');
  const dashRenResp = page.waitForResponse(r => r.url().endsWith('/api/drafts/rename') && r.request().method() === 'POST');
  await dashRenameDialog.getByRole('button', { name: '名前を変える' }).click();
  expect((await dashRenResp).status()).toBe(200);
  await expect(dashRenameDialog).toHaveCount(0);
  expect((await readdir(path.join(vault, 'Blog'))).sort()).toEqual(['first-draft.md', 'other-renamed.md']);

  // 2. Open first-draft.md in editor, type an UNSAVED edit, and immediately rename via ⋯ menu
  await page.locator('.q-row a.open', { hasText: 'リネーム検証' }).click();
  await expect(page.locator('.doc-title')).toContainText('リネーム検証');
  const beforeUrl = page.url();

  const prose = page.locator('.ProseMirror');
  await prose.click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('リネーム直前の未保存編集');

  // Open ⋯ menu immediately (before 800ms debounce) and rename -> must flush save first!
  await page.getByRole('button', { name: '編集メニュー' }).click();
  await page.locator('.mobile-editor-menu').getByRole('button', { name: '名前を変える' }).click();
  const editorRenameDialog = page.locator('dialog.draft-dialog[open]');
  await expect(editorRenameDialog).toBeVisible();
  await editorRenameDialog.getByLabel('新しいファイル名').fill('renamed-in-editor');
  const editorRenResp = page.waitForResponse(r => r.url().endsWith('/api/drafts/rename') && r.request().method() === 'POST');
  await editorRenameDialog.getByRole('button', { name: '名前を変える' }).click();
  expect((await editorRenResp).status()).toBe(200);

  // Seamless navigation to new URL and preserved text (freshly mounted editor loads the saved file as clean)
  await expect(page).not.toHaveURL(beforeUrl);
  await expect(page.locator('.ProseMirror')).toContainText('リネーム直前の未保存編集');
  await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'clean');
  await expect(page.locator('.save-state')).toHaveText('保存済み');
  expect((await readdir(path.join(vault, 'Blog'))).sort()).toEqual(['other-renamed.md', 'renamed-in-editor.md']);

  // Cmd+Z boundary check: Undo right after rename must NOT erase or revert prior content
  await page.locator('.ProseMirror').click();
  await page.keyboard.press(`${MOD}+z`);
  await expect(page.locator('.ProseMirror')).toContainText('リネーム直前の未保存編集');

  // Typing after rename and pressing Cmd+Z undoes ONLY the post-rename typing
  await page.keyboard.press('End');
  await page.keyboard.type('＿追記トークン');
  await expect(page.locator('.ProseMirror')).toContainText('＿追記トークン');
  await page.keyboard.press(`${MOD}+z`);
  await expect(page.locator('.ProseMirror')).not.toContainText('＿追記トークン');
  await expect(page.locator('.ProseMirror')).toContainText('リネーム直前の未保存編集');

  // Finish after rename writes back cleanly to renamed-in-editor.md
  const finishResp = page.waitForResponse(r => /\/api\/drafts\/text\/finish$/.test(r.url()) && r.request().method() === 'POST');
  await page.locator('.finish-primary').click();
  expect((await finishResp).status()).toBe(200);
  expect(await readFile(path.join(vault, 'Blog', 'renamed-in-editor.md'), 'utf8')).toContain('リネーム直前の未保存編集');
  expect(errors).toEqual([]);
});

test('responsive layout and themes: zero overflow and zero console errors across 1440/820/390 x Light/Dark', async ({ page }) => {
  const files: Record<string, string> = {};
  for (let i = 1; i <= 10; i++) {
    const folder = i % 2 === 0 ? 'Blog' : 'Inbox';
    files[`${folder}/draft-${String(i).padStart(2, '0')}.md`] = `# 下書きサンプル ${i}：少し長めのタイトルでも折り返しが崩れないこと\n\n本文テキスト ${i}。\n`;
  }
  await startDesktopServer(files, ['Blog', 'Inbox']);
  const errors: string[] = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(String(e)));

  const viewports = [
    { name: '1440x900', width: 1440, height: 900 },
    { name: '820x1180', width: 820, height: 1180 },
    { name: '390x844', width: 390, height: 844 },
  ] as const;

  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto(origin);
      await expect(page.getByRole('heading', { name: '下書き', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: '新しく書く' })).toBeVisible();
      await expectNoHorizontalOverflow(page, vp.width, '.dash');
      await capture(page, `dash-${scheme}-${vp.name}.png`);

      // Open row ⋯ menu on the first row and verify no overflow
      await page.locator('.q-row .q-row-menu-trigger').first().click();
      await expect(page.locator('.q-row .row-menu-list')).toBeVisible();
      await expectNoHorizontalOverflow(page, vp.width, '.dash');
      if (vp.name === '390x844' || (vp.name === '1440x900' && scheme === 'light')) {
        await capture(page, `dash-row-menu-${scheme}-${vp.name}.png`);
      }
      await page.keyboard.press('Escape');

      // Open Create dialog and verify no overflow
      await page.getByRole('button', { name: '新しく書く' }).click();
      await expect(page.locator('dialog.draft-dialog[open]')).toBeVisible();
      await expectNoHorizontalOverflow(page, vp.width, 'dialog.draft-dialog[open]');
      if (vp.name === '1440x900' || vp.name === '390x844') {
        await capture(page, `dialog-create-${scheme}-${vp.name}.png`);
      }
      await page.keyboard.press('Escape');
    }
  }

  // Capture editor ⋯ menu and rename dialog in Light (1440 & 390) and Dark (1440)
  for (const [scheme, vp] of [
    ['light', { name: '1440x900', width: 1440, height: 900 }],
    ['dark', { name: '1440x900', width: 1440, height: 900 }],
    ['light', { name: '390x844', width: 390, height: 844 }],
  ] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.goto(origin);
    await page.locator('.q-row a.open').first().click();
    await expect(page.locator('.ProseMirror')).toBeVisible();
    await page.getByRole('button', { name: '編集メニュー' }).click();
    await expect(page.locator('.mobile-editor-menu')).toBeVisible();
    await expectNoHorizontalOverflow(page, vp.width, '.app');
    await capture(page, `editor-menu-${scheme}-${vp.name}.png`);
    await page.locator('.mobile-editor-menu').getByRole('button', { name: '名前を変える' }).click();
    await expect(page.locator('dialog.draft-dialog[open]')).toBeVisible();
    await expectNoHorizontalOverflow(page, vp.width, 'dialog.draft-dialog[open]');
    await capture(page, `dialog-rename-${scheme}-${vp.name}.png`);
    await page.keyboard.press('Escape');
  }

  expect(errors).toEqual([]);
});
