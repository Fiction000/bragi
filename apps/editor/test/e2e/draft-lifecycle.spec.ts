import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error shared plain .mjs fixture
import { stopServer } from '../fixtures/stop-server.mjs';
// @ts-expect-error shared plain .mjs helper
import { slugFor } from '../../plain.mjs';

const EVIDENCE = process.env.BRAGI_EVIDENCE_DIR ?? '';
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

let home: string;
let vault: string;
let server: ChildProcess | null = null;
let origin: string;

async function startDesktopServer(files: Record<string, string>, folders: string[], extraEnv: Record<string, string> = {}) {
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
    ...extraEnv,
  };
  const child = (server = spawn(process.execPath, [path.resolve('server.mjs'), '--desktop', '--port', '0'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
  let stderr = '';
  let stdout = '';
  child.stderr!.on('data', chunk => { stderr += chunk; });
  origin = await new Promise((resolve, reject) => {
    child.stdout!.on('data', chunk => {
      stdout += String(chunk);
      const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
      if (m) resolve(m[1]);
    });
    child.on('exit', code => reject(new Error(`server exited ${code}: ${stderr}`)));
  });
}

test.afterEach(async () => {
  await stopServer(server);
  server = null;
  if (home) await rm(home, { recursive: true, force: true });
  home = '';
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
  await expect(page.getByRole('heading', { level: 1, name: /の番|書いている/ })).toBeVisible();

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
  await page.getByRole('button', { name: '確定して直し終える' }).click();
  expect((await finishResp).status()).toBe(200);
  await expect(page.getByRole('heading', { name: '直し終えました' })).toBeVisible();

  const diskText = await readFile(path.join(vault, 'Inbox', '朝の新規記事.md'), 'utf8');
  expect(diskText).toContain('# 朝の新規記事');
  expect(diskText).toContain('新しく書いた本文の段落です。');

  await page.getByRole('link', { name: '一覧へ' }).or(page.getByRole('link', { name: '下書き一覧へ戻る' })).first().click();
  await expect(page.getByRole('heading', { level: 1, name: /の番|書いている/ })).toBeVisible();
  await page.getByTestId('side-library-toggle').click();
  await page.locator('nav.side a[data-view="finished"]').click();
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
  await expect(rowMenu.getByRole('menuitem', { name: /削除|Delete/i })).toHaveCount(0);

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
  await expect(editorMenu.getByRole('menuitem', { name: '名前を変える' })).toBeVisible();
  await expect(editorMenu.getByRole('menuitem', { name: '複製する' })).toBeVisible();
  await expect(editorMenu.getByRole('button', { name: /削除|Delete/i })).toHaveCount(0);

  const dupEditorResp = page.waitForResponse(r => r.url().endsWith('/api/drafts/duplicate') && r.request().method() === 'POST');
  await editorMenu.getByRole('menuitem', { name: '複製する' }).click();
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
  await page.getByRole('button', { name: '確定して直し終える' }).click();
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
  await dashRenameDialog.getByRole('button', { name: 'ファイル名を変える' }).click();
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
  await page.locator('.mobile-editor-menu').getByRole('menuitem', { name: '名前を変える' }).click();
  const editorRenameDialog = page.locator('dialog.draft-dialog[open]');
  await expect(editorRenameDialog).toBeVisible();
  await editorRenameDialog.getByLabel('新しいファイル名').fill('renamed-in-editor');
  const editorRenResp = page.waitForResponse(r => r.url().endsWith('/api/drafts/rename') && r.request().method() === 'POST');
  await editorRenameDialog.getByRole('button', { name: 'ファイル名を変える' }).click();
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
  await page.getByRole('button', { name: '確定して直し終える' }).click();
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
      await expect(page.getByRole('heading', { level: 1, name: /の番|書いている/ })).toBeVisible();
      // 新しく書く heads the sidebar; under 1024px the sidebar is the drawer behind the menu button.
      const newButton = async () => {
        if (vp.width < 1024) await page.locator('.mhead-menu').click();
        return page.getByRole('button', { name: '新しく書く' });
      };
      await expect(await newButton()).toBeVisible();
      await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => null))));
      await expectNoHorizontalOverflow(page, vp.width, vp.width < 1024 ? '#side-drawer' : '.shell-frame > nav.side');
      if (vp.width < 1024) await page.keyboard.press('Escape');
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
      await (await newButton()).click();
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
    await page.locator('.mobile-editor-menu').getByRole('menuitem', { name: '名前を変える' }).click();
    await expect(page.locator('dialog.draft-dialog[open]')).toBeVisible();
    await expectNoHorizontalOverflow(page, vp.width, 'dialog.draft-dialog[open]');
    await capture(page, `dialog-rename-${scheme}-${vp.name}.png`);
    await page.keyboard.press('Escape');
  }

  expect(errors).toEqual([]);
});

test('rename failure (409 conflict and 409 busy) preserves running review, Ask, and inline request; rename succeeds once review finishes', async ({ page }) => {
  type FakeRun = { kind: 'review' | 'ask'; status: string; input: string; output?: string };
  const runs = new Map<string, FakeRun>();
  const sseSockets = new Set<http.ServerResponse>();
  let releaseReview = false;
  let seq = 0;
  const fakeAgent = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    if (req.method === 'POST' && req.url === '/v1/runs') {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const input = String(body.input ?? '');
      const kind: 'review' | 'ask' = input.startsWith("Answer the writer's question") ? 'ask' : 'review';
      const id = `fake-${kind}-${++seq}`;
      runs.set(id, {
        kind,
        status: kind === 'ask' ? 'completed' : 'running',
        input,
        ...(kind === 'ask' ? { output: '構成は明快です。そのまま進めて問題ありません。' } : {}),
      });
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ run_id: id, status: 'queued' }));
      return;
    }
    const ev = req.url?.match(/^\/v1\/runs\/(fake-[a-z]+-\d+)\/events$/);
    if (req.method === 'GET' && ev) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(': connected\n\n');
      sseSockets.add(res);
      req.on('close', () => { sseSockets.delete(res); });
      return;
    }
    const m = req.url?.match(/^\/v1\/runs\/(fake-[a-z]+-\d+)$/);
    if (req.method === 'GET' && m && runs.has(m[1])) {
      const run = runs.get(m[1])!;
      if (run.kind === 'review' && releaseReview && run.status !== 'completed') {
        const sectionId = run.input.match(/section_id=(s-[a-f0-9]+)/)?.[1] ?? '';
        const sectionSha = run.input.match(/section_sha=([a-f0-9]{64})/)?.[1] ?? '';
        run.status = 'completed';
        run.output = JSON.stringify({
          findings: [{
            finding_id: 'finding-rename-1',
            section_id: sectionId,
            base_revision: sectionSha,
            anchor: { quote: '最初の段落です。', occurrence: 1 },
            category: 'auto',
            rationale: '文末を整えます。',
            proposal: '最初の段落を整えました。',
            decision_required: false,
            source_refs: [],
          }],
        });
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ run_id: m[1], status: run.status, ...(run.output ? { output: run.output } : {}) }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const agentPort = await new Promise<number>(resolve => fakeAgent.listen(0, '127.0.0.1', () => resolve((fakeAgent.address() as import('node:net').AddressInfo).port)));

  try {
    await startDesktopServer(
      {
        'Blog/first.md': '# リネーム衝突テスト\n\n最初の段落です。\n',
        'Blog/taken.md': '# 既存の別記事\n\n他ファイル。\n',
      },
      ['Blog'],
      {
        BRAGI_AGENT: 'hermes',
        BRAGI_HERMES_API_URL: `http://127.0.0.1:${agentPort}`,
        BRAGI_HERMES_API_KEY: 'fake-key',
      },
    );
    const errors: string[] = [];
    const discardCalls: string[] = [];
    page.on('console', m => { if (m.type() === 'error' && !/status of 409 \(Conflict\)/.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', e => errors.push(String(e)));
    page.on('request', req => {
      if (req.method() === 'POST' && /\/api\/reviews\/[^/]+\/discard/.test(req.url())) {
        discardCalls.push(req.url());
      }
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(origin);
    await page.locator('.q-row a.open', { hasText: 'リネーム衝突テスト' }).click();
    await expect(page.locator('.ProseMirror > h1')).toBeVisible();

    // 1. Start a section review (stays running)
    await page.locator('.ProseMirror > h1').hover();
    await page.locator('.section-review-trigger').click();
    await expect(page.getByTestId('review-waiting')).toBeVisible();

    // 2. Open Ask and receive an answer
    await page.getByRole('button', { name: '編集メニュー' }).click();
    await page.locator('.mobile-editor-menu').getByRole('menuitem', { name: '尋ねる' }).click();
    const askDialog = page.getByRole('dialog', { name: '尋ねる' });
    await expect(askDialog).toBeVisible();
    await askDialog.locator('input').fill('構成はどうですか？');
    await askDialog.getByRole('button', { name: '尋ねる' }).click();
    await expect(askDialog.getByTestId('ask-answer')).toContainText('構成は明快です。');

    // 3. Attempt a conflicting rename (-> 409) and cancel dialog
    await page.getByRole('button', { name: '編集メニュー' }).click();
    await page.locator('.mobile-editor-menu').getByRole('menuitem', { name: '名前を変える' }).click();
    const dialog = page.locator('dialog.draft-dialog[open]');
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('新しいファイル名').fill('taken');
    const conflictResp = page.waitForResponse(r => r.url().endsWith('/api/drafts/rename') && r.request().method() === 'POST');
    await dialog.getByRole('button', { name: 'ファイル名を変える' }).click();
    expect((await conflictResp).status()).toBe(409);
    await expect(dialog.locator('.draft-dialog-error')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    // Neither running review nor Ask may be destroyed by the failed rename
    expect(discardCalls).toEqual([]);
    await expect(page.getByTestId('review-waiting')).toBeVisible();
    await expect(askDialog).toBeVisible();
    await expect(askDialog.getByTestId('ask-answer')).toContainText('構成は明快です。');

    // Verify on-disk review session is still active (not discarded)
    const oldSlug = slugFor('Blog/first.md');
    const reviewsDir = path.join(vault, '.bragi', 'runs', oldSlug, 'v1', '05_final', 'editor', 'text', 'reviews');
    const sessionFiles = (await readdir(reviewsDir)).filter(f => f.endsWith('.json'));
    expect(sessionFiles.length).toBeGreaterThan(0);
    const sessionOnDisk = JSON.parse(await readFile(path.join(reviewsDir, sessionFiles[0]), 'utf8'));
    expect(sessionOnDisk.status).not.toBe('discarded');

    // 4. Open inline request (⌘K) while review is still running, then hit 409 rename conflict again
    await page.evaluate(() => {
      const root = document.querySelector('.ProseMirror:not(.ask-answer-doc)') as HTMLElement;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const at = node.textContent!.indexOf('最初の段落です。');
        if (at < 0) continue;
        root.focus();
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + '最初の段落です。'.length);
        const sel = window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
        return;
      }
    });
    await page.keyboard.press(`${MOD}+k`);
    const inlineForm = page.locator('.inline-request');
    await expect(inlineForm).toBeVisible();
    await inlineForm.locator('input').fill('もっと簡潔にしてください');

    await page.getByRole('button', { name: '編集メニュー' }).click();
    await page.locator('.mobile-editor-menu').getByRole('menuitem', { name: '名前を変える' }).click();
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('新しいファイル名').fill('taken');
    const conflictResp2 = page.waitForResponse(r => r.url().endsWith('/api/drafts/rename') && r.request().method() === 'POST');
    await dialog.getByRole('button', { name: 'ファイル名を変える' }).click();
    expect((await conflictResp2).status()).toBe(409);
    await expect(dialog.locator('.draft-dialog-error')).toBeVisible();
    await dialog.getByRole('button', { name: 'やめる' }).click();
    await expect(dialog).toHaveCount(0);

    // Both inline request and running review must remain intact
    expect(discardCalls).toEqual([]);
    await expect(inlineForm).toBeVisible();
    await expect(inlineForm.locator('input')).toHaveValue('もっと簡潔にしてください');
    await expect(page.getByTestId('review-waiting')).toBeVisible();

    // 5. Attempting rename to a valid non-conflicting name while review is running must return 409 busy and leave file & review intact
    const beforeUrl = page.url();
    await page.getByRole('button', { name: '編集メニュー' }).click();
    await page.locator('.mobile-editor-menu').getByRole('menuitem', { name: '名前を変える' }).click();
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('新しいファイル名').fill('first-renamed');
    const busyRespPromise = page.waitForResponse(r => r.url().endsWith('/api/drafts/rename') && r.request().method() === 'POST');
    await dialog.getByRole('button', { name: 'ファイル名を変える' }).click();
    const busyResp = await busyRespPromise;
    expect(busyResp.status()).toBe(409);
    const busyBody = await busyResp.json();
    expect(busyBody.code).toBe('busy');
    await expect(dialog.locator('.draft-dialog-error')).toContainText('エージェントの処理やレビューが終わってから名前を変えてください。');
    await dialog.getByRole('button', { name: 'やめる' }).click();
    await expect(dialog).toHaveCount(0);

    // File, URL, running review, and inline request must all remain untouched
    expect(page.url()).toBe(beforeUrl);
    expect(discardCalls).toEqual([]);
    expect((await readdir(path.join(vault, 'Blog'))).sort()).toEqual(['first.md', 'taken.md']);
    await expect(page.getByTestId('review-waiting')).toBeVisible();
    await expect(inlineForm).toBeVisible();
    await expect(inlineForm.locator('input')).toHaveValue('もっと簡潔にしてください');
    const sessionStillActive = JSON.parse(await readFile(path.join(reviewsDir, sessionFiles[0]), 'utf8'));
    expect(sessionStillActive.status).not.toBe('discarded');

    // 6. Release the fake review; once it finishes, rename to first-renamed succeeds and preserves completed findings on the new URL
    releaseReview = true;
    await expect(page.getByText('文末を整えます。')).toBeVisible({ timeout: 10_000 });

    await page.getByRole('button', { name: '編集メニュー' }).click();
    await page.locator('.mobile-editor-menu').getByRole('menuitem', { name: '名前を変える' }).click();
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('新しいファイル名').fill('first-renamed');
    const okResp = page.waitForResponse(r => r.url().endsWith('/api/drafts/rename') && r.request().method() === 'POST');
    await dialog.getByRole('button', { name: 'ファイル名を変える' }).click();
    expect((await okResp).status()).toBe(200);

    await expect(page).not.toHaveURL(beforeUrl);
    await expect(inlineForm).toHaveCount(0);
    expect(discardCalls).toEqual([]);
    await expect(page.getByText('文末を整えます。')).toBeVisible({ timeout: 10_000 });
    expect((await readdir(path.join(vault, 'Blog'))).sort()).toEqual(['first-renamed.md', 'taken.md']);
    expect(errors).toEqual([]);
  } finally {
    for (const s of sseSockets) s.end();
    await new Promise<void>(resolve => fakeAgent.close(() => resolve()));
  }
});
