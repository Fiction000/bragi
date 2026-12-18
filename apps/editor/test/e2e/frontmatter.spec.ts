// Article info (front matter) without a schema file: closed by default, typed by what is there, written field by field,
// kept through body saves and finish, quiet on phones and in the dark.
import { test, expect, type Page } from '@playwright/test';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';
import { slugFor } from '../../plain.mjs';

const EVIDENCE = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results', 'frontmatter');
const ARTICLE = [
  '---',
  '# Zenn の記事設定',
  'title: "川沿いの帰り道"',
  'emoji: "🌇"',
  'topics: ["walk", "river"]',
  'published: false # まだ出さない',
  'date: 2026-12-01',
  'author:',
  '  name: Writer',
  '  links: [a, b]',
  '---',
  '',
  '# 川沿いの帰り道',
  '',
  '夕方の道。',
  '',
].join('\n');

let tmp: string, root: string, server: any, origin: string;
const runKey = (rel: string) => Buffer.from(rel, 'utf8').toString('base64url');
const editorUrl = (file: string) => `${origin}/r/${runKey(`${slugFor(file)}/v1`)}/`;
const natFinal = (file: string) => path.join(root, '.bragi', 'runs', slugFor(file), 'v1', '05_final', 'editor', 'text', 'nat-final.md');

test.beforeEach(async () => {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-fm-e2e-')));
  root = path.join(tmp, 'notes');
  await mkdir(root);
  await writeFile(path.join(root, 'post.md'), ARTICLE);
  await writeFile(path.join(root, 'bare.md'), '# 素の記事\n\n本文だけ。\n');
  await writeFile(path.join(root, 'other.md'), '---\ntitle: 別の記事\ntopics: [river, city, evening]\npublished: true\ndraft: false\ndescription: 説明\n---\n\n本文\n');
  await writeFile(path.join(root, 'third.md'), '---\ntitle: 三つ目\ntopics: [river]\ndescription: もう一つ\n---\n\n本文\n');
  await writeFile(path.join(root, 'empty.md'), '---\ntitle: 空の項目\ntopics:\ndraft:\n---\n\n本文\n');
  server = await createEditorServer({ port: 0, github: null, taskNotesDir: null, distill: null, draftsRoot: path.join(root, '.bragi', 'runs'), ledgerDir: path.join(root, '.bragi', 'ledger'), plainRoot: root });
  origin = `http://127.0.0.1:${server.address().port}`;
});
test.afterEach(async () => { await new Promise(r => server.close(r)); await rm(tmp, { recursive: true, force: true }); });

const watchWrites = (page: Page) => {
  const writes: string[] = [];
  page.on('request', request => { if (request.method() !== 'GET' && request.url().includes('/frontmatter')) writes.push(request.url()); });
  return writes;
};
const watchErrors = (page: Page) => {
  const errors: string[] = [];
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('pageerror', error => errors.push(error.message));
  return errors;
};
const drawer = (page: Page) => page.locator('.editor-shell .fm');
const saved = async (page: Page, action: () => Promise<unknown>) => {
  const response = page.waitForResponse(r => r.url().includes('/frontmatter') && r.request().method() === 'POST');
  await action();
  expect((await response).status()).toBe(200);
  await expect(drawer(page)).toHaveAttribute('data-fm-state', 'saved');
};

test('closed by default; boolean, date, tags and text edits keep every other byte; body edit and finish keep both after a reload', async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(editorUrl('post.md'));
  const fm = drawer(page);
  const toggle = fm.locator('.fm-toggle');
  await expect(toggle).toContainText('原稿の情報（6 項目）');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(fm.locator('.fm-chip')).toHaveText(['下書き', 'トピック 2']);
  await expect(fm.locator('.fm-panel')).toBeHidden();
  // One quiet line: the text starts no more than one line lower.
  expect((await fm.boundingBox())!.height).toBeLessThanOrEqual(40);

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const row = (key: string) => fm.locator(`.fm-row[data-key="${key}"]`);
  await expect(row('author')).toContainText('そのまま残します');
  await expect(row('author').locator('input, textarea, [role=switch]')).toHaveCount(0);

  await saved(page, () => row('published').getByRole('switch').click());
  await expect(row('published').getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  await saved(page, () => row('date').locator('input[type=date]').fill('2026-12-24'));

  const tagInput = row('topics').locator('.fm-tag-input');
  await tagInput.fill('ゆうがた');
  // Enter while a Japanese IME is composing confirms the conversion, not the tag.
  for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
    await tagInput.evaluate((el, init) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init })), init);
  }
  await expect(row('topics').locator('.fm-tag')).toHaveCount(2);
  await expect(tagInput).toHaveValue('ゆうがた');
  await saved(page, () => tagInput.press('Enter'));
  await expect(row('topics').locator('.fm-tag')).toHaveText(['walk×', 'river×', 'ゆうがた×']);

  await saved(page, async () => { await row('title').locator('input').fill('川沿いの帰り道（改）'); await row('title').locator('input').blur(); });
  await saved(page, async () => {
    await fm.getByRole('button', { name: '項目を追加' }).click();
    await expect(fm.locator('.fm-suggest')).toContainText('説明');
    await fm.locator('.fm-suggest').getByRole('button', { name: '説明' }).click();
  });
  await expect(row('description').locator('input')).toHaveValue('');

  const front = (await readFile(natFinal('post.md'), 'utf8')).split('\n---\n')[0] + '\n---\n';
  expect(front).toBe([
    '---',
    '# Zenn の記事設定',
    'title: "川沿いの帰り道（改）"',
    'emoji: "🌇"',
    'topics: ["walk", "river", "ゆうがた"]',
    'published: true # まだ出さない',
    'date: 2026-12-24',
    'author:',
    '  name: Writer',
    '  links: [a, b]',
    'description: ""',
    '---',
    '',
  ].join('\n'));
  await page.screenshot({ path: path.join(EVIDENCE, 'flow-1440-open-edited.png') });

  await page.locator('.ProseMirror p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('川の音がした。');
  await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved');
  await page.getByRole('button', { name: '編集を完了' }).first().click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await expect(page.getByRole('heading', { name: '編集が完了しました' })).toBeVisible();

  const written = await readFile(path.join(root, 'post.md'), 'utf8');
  expect(written).toBe(front + '\n# 川沿いの帰り道\n\n夕方の道。川の音がした。\n');

  await page.reload();
  await expect(page.getByRole('heading', { name: '編集が完了しました' })).toBeVisible();
  const done = page.locator('.completion .fm');
  await done.locator('.fm-toggle').click();
  await expect(done.locator('[role=switch]')).toBeDisabled();
  await expect(done.locator('[role=switch]')).toHaveAttribute('aria-checked', 'true');
  await expect(done.getByRole('button', { name: '項目を追加' })).toHaveCount(0);
  await expect(done).toContainText('編集完了のため閲覧のみ');
  expect(errors).toEqual([]);
});

test('opening and closing without an edit writes nothing; a stale tab gets a conflict, not an overwrite', async ({ page, browser }) => {
  const writes = watchWrites(page);
  await page.goto(editorUrl('post.md'));
  const toggle = drawer(page).locator('button.fm-toggle');
  for (let i = 0; i < 3; i++) { await toggle.click(); await expect(toggle).toHaveAttribute('aria-expanded', 'true'); await toggle.click(); await expect(toggle).toHaveAttribute('aria-expanded', 'false'); }
  await toggle.click();
  await drawer(page).locator('input[type=text]').first().focus();
  await drawer(page).locator('input[type=text]').first().blur();
  await page.waitForTimeout(900);
  expect(writes).toEqual([]);
  await expect(stat(natFinal('post.md'))).rejects.toThrow();

  const other = await browser.newPage();
  await other.goto(editorUrl('post.md'));
  await other.locator('.editor-shell button.fm-toggle').click();
  await saved(other, () => other.locator('.editor-shell .fm [role=switch]').click());
  await other.close();
  const conflict = page.waitForResponse(r => r.url().includes('/frontmatter') && r.request().method() === 'POST');
  await drawer(page).locator('[role=switch]').click();
  expect((await conflict).status()).toBe(409);
  await expect(drawer(page)).toHaveAttribute('data-fm-state', 'conflict');
  await drawer(page).getByRole('button', { name: '再読み込み' }).click();
  await expect(drawer(page).locator('[role=switch]')).toHaveAttribute('aria-checked', 'true');
});

test('an article without front matter shows one line to add it, and the text is not pushed down', async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 1180 });
  await page.goto(editorUrl('bare.md'));
  const fm = drawer(page);
  await expect(fm.locator('.fm-toggle')).toHaveText('原稿の情報を追加');
  expect((await fm.boundingBox())!.height).toBeLessThanOrEqual(40);
  await fm.locator('.fm-toggle').click();
  await fm.getByRole('button', { name: '項目を追加' }).click();
  await fm.getByRole('textbox', { name: '項目名' }).fill('title');
  await saved(page, () => fm.getByRole('button', { name: '追加', exact: true }).click());
  await expect(fm.locator('.fm-toggle')).toContainText('原稿の情報（1 項目）');
  expect(await readFile(natFinal('bare.md'), 'utf8')).toBe('---\ntitle: ""\n---\n\n# 素の記事\n\n本文だけ。\n');
});

for (const scheme of ['light', 'dark'] as const) {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 820, height: 1180 }, { width: 390, height: 844 }]) {
    test(`${scheme} ${viewport.width}: closed and open, nothing past the edge, no console error`, async ({ page }) => {
      const errors = watchErrors(page);
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize(viewport);
      await page.goto(editorUrl('post.md'));
      const fm = drawer(page);
      await expect(fm.locator('.fm-toggle')).toBeVisible();
      await page.screenshot({ path: path.join(EVIDENCE, `${viewport.width}-${scheme}-closed.png`) });
      await fm.locator('button.fm-toggle').click();
      await fm.getByRole('button', { name: '項目を追加' }).click();
      await expect(fm.locator('.fm-suggest')).toBeVisible();
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(EVIDENCE, `${viewport.width}-${scheme}-open.png`), fullPage: true });
      const overflow = await page.evaluate(() => {
        const width = document.documentElement.clientWidth;
        const out = [...document.querySelectorAll('.fm *')].filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.right > width + 0.5 || r.left < -0.5); }).map(el => el.className || el.tagName);
        return { page: document.documentElement.scrollWidth - width, out, panel: (() => { const s = document.querySelector('.fm-panel') as HTMLElement; return s.scrollWidth - s.clientWidth; })() };
      });
      expect(overflow).toEqual({ page: 0, out: [], panel: 0 });
      expect(errors).toEqual([]);
    });
  }
}

// Round 2: what the merge gate found in the drawer's async state. Each test fails on 0279e2d.
const rowOf = (page: Page, key: string) => drawer(page).locator(`.fm-row[data-key="${key}"]`);
const isWrite = (url: URL) => url.pathname.endsWith('/frontmatter');
const failWrites = (page: Page, times?: number) => page.route(isWrite, route => (route.request().method() === 'POST' ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"down"}' }) : route.fallback()), { times });
const openDrawer = async (page: Page) => {
  const toggle = drawer(page).locator('button.fm-toggle');
  const workspace = page.waitForResponse(r => r.url().includes('workspace=1'));
  await toggle.click();
  await workspace;
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
};
const frontOf = async (file: string) => (await readFile(natFinal(file), 'utf8')).split('\n---\n')[0];

test('a front matter write that fails stops the finish, and the edit stays until it can be written', async ({ page }) => {
  const finishes: string[] = [];
  page.on('request', r => { if (r.method() === 'POST' && r.url().endsWith('/finish')) finishes.push(r.url()); });
  await page.goto(editorUrl('post.md'));
  await openDrawer(page);
  await failWrites(page);
  await rowOf(page, 'title').locator('input').fill('まだ書けていない題');
  await page.getByRole('button', { name: '編集を完了' }).first().click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await expect(drawer(page)).toHaveAttribute('data-fm-state', 'failed');
  await page.waitForTimeout(800);
  expect(finishes).toEqual([]);
  await expect(page.getByRole('heading', { name: '編集が完了しました' })).toHaveCount(0);
  await expect(rowOf(page, 'title').locator('input')).toHaveValue('まだ書けていない題');

  await page.unroute(isWrite);
  await page.getByRole('button', { name: '編集を完了' }).first().click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await expect(page.getByRole('heading', { name: '編集が完了しました' })).toBeVisible();
  expect(finishes).toHaveLength(1);
  expect(await readFile(path.join(root, 'post.md'), 'utf8')).toContain('title: "まだ書けていない題"');
});

for (const how of ['blur', 'enter in the same task'] as const) {
  test(`a tag added just before the finish is written (${how})`, async ({ page }) => {
    await page.goto(editorUrl('post.md'));
    await openDrawer(page);
    // An earlier write leaves the drawer with a render behind it, so the next draft update is queued, not eager.
    await saved(page, () => rowOf(page, 'published').getByRole('switch').click());
    const input = rowOf(page, 'topics').locator('.fm-tag-input');
    await input.fill('よる');
    if (how === 'blur') await page.getByRole('button', { name: '編集を完了' }).first().click();
    else await input.evaluate(el => {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      [...document.querySelectorAll('button')].find(b => b.textContent === '編集を完了')!.click();
    });
    await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
    await expect(page.getByRole('heading', { name: '編集が完了しました' })).toBeVisible();
    expect(await readFile(path.join(root, 'post.md'), 'utf8')).toContain('topics: ["walk", "river", "よる"]');
  });
}

test('a text field whose blur write failed is not sent a second time by its timer', async ({ page }) => {
  const posts: number[] = [];
  page.on('response', r => { if (r.request().method() === 'POST' && r.url().includes('/frontmatter')) posts.push(r.status()); });
  await page.goto(editorUrl('post.md'));
  await openDrawer(page);
  await failWrites(page);
  const title = rowOf(page, 'title').locator('input');
  await title.fill('一度だけ送る題');
  await title.blur();
  await expect(drawer(page)).toHaveAttribute('data-fm-state', 'failed');
  await page.waitForTimeout(1000);
  expect(posts).toEqual([500]);
});

test('a field whose last write failed can still be removed', async ({ page }) => {
  const posts: number[] = [];
  page.on('response', r => { if (r.request().method() === 'POST' && r.url().includes('/frontmatter')) posts.push(r.status()); });
  await page.goto(editorUrl('post.md'));
  await openDrawer(page);
  await failWrites(page);
  await rowOf(page, 'date').locator('input[type=date]').fill('2026-12-25');
  await expect(drawer(page)).toHaveAttribute('data-fm-state', 'failed');
  const title = rowOf(page, 'title').locator('input');
  await title.fill('消す前の題');
  await title.blur();
  await expect.poll(() => posts.length).toBeGreaterThanOrEqual(2);
  await page.unroute(isWrite);

  await saved(page, () => rowOf(page, 'date').getByRole('button', { name: '日付 を削除' }).click());
  await expect(rowOf(page, 'date')).toHaveCount(0);
  // The title still waits to be written; the date it was sent with is gone, so only the title goes.
  await saved(page, () => rowOf(page, 'title').getByRole('button', { name: 'タイトル を削除' }).click());
  await expect(rowOf(page, 'title')).toHaveCount(0);
  expect(posts.filter(s => s !== 500)).toEqual([200, 200]);
  const front = await frontOf('post.md');
  expect(front).not.toContain('title:');
  expect(front).not.toContain('date:');
  expect(front).toContain('published: false # まだ出さない');
});

test('the workspace read that lands late keeps the edits made while it was on its way', async ({ page }) => {
  await page.goto(editorUrl('post.md'));
  const toggle = drawer(page).locator('button.fm-toggle');
  await expect(toggle).toContainText('原稿の情報（6 項目）');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(url => url.searchParams.has('workspace'), async route => { const response = await route.fetch(); await gate; await route.fulfill({ response }); });
  await toggle.click();
  await saved(page, () => rowOf(page, 'published').getByRole('switch').click());
  await rowOf(page, 'title').locator('input').fill('届く前に打った題');
  const late = page.waitForResponse(r => r.url().includes('workspace=1'));
  release();
  await late;
  await drawer(page).getByRole('button', { name: '項目を追加' }).click();
  await expect(drawer(page).locator('.fm-suggest')).toContainText('説明');
  await expect(rowOf(page, 'published').getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  await expect(rowOf(page, 'title').locator('input')).toHaveValue('届く前に打った題');
  await saved(page, () => rowOf(page, 'title').locator('input').blur());
  await saved(page, () => rowOf(page, 'published').getByRole('switch').click());
  const front = await frontOf('post.md');
  expect(front).toContain('title: "届く前に打った題"');
  expect(front).toContain('published: false # まだ出さない');
});

test('__proto__ is not offered as a key', async ({ page }) => {
  await page.goto(editorUrl('bare.md'));
  const fm = drawer(page);
  await openDrawer(page);
  await fm.getByRole('button', { name: '項目を追加' }).click();
  await fm.getByRole('textbox', { name: '項目名' }).fill('__proto__');
  await expect(fm.getByRole('button', { name: '追加', exact: true })).toBeDisabled();
});

test('a tag field named like an Object method shows and takes tags', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto(editorUrl('bare.md'));
  const fm = drawer(page);
  await openDrawer(page);
  await fm.getByRole('button', { name: '項目を追加' }).click();
  await expect(fm.locator('.fm-suggest')).toContainText('トピック');
  await fm.getByRole('textbox', { name: '項目名' }).fill('constructor');
  await fm.getByRole('combobox', { name: '種類' }).selectOption('list');
  await saved(page, () => fm.getByRole('button', { name: '追加', exact: true }).click());
  const input = rowOf(page, 'constructor').locator('.fm-tag-input');
  await expect(input).toBeVisible();
  await input.fill('toString');
  await saved(page, () => input.press('Enter'));
  await expect(rowOf(page, 'constructor').locator('.fm-tag')).toHaveText(['toString×']);
  expect(await frontOf('bare.md')).toContain('constructor: [toString]');
  expect(errors).toEqual([]);
});

test('a date can be cleared, as the server allows', async ({ page }) => {
  await page.goto(editorUrl('post.md'));
  await openDrawer(page);
  await saved(page, () => rowOf(page, 'date').locator('input[type=date]').fill(''));
  expect(await frontOf('post.md')).toMatch(/\ndate: (""|''|)\n/);
});

// Round 3: what the merge gate found on a198260. Each test fails on a198260.
test('empty fields take the kind the other articles use once the drawer is opened, and are written as that kind', async ({ page }) => {
  await page.goto(editorUrl('empty.md'));
  await openDrawer(page);
  const tags = rowOf(page, 'topics').locator('.fm-tag-input');
  await expect(tags).toBeVisible();
  await expect(rowOf(page, 'draft').getByRole('switch')).toHaveAttribute('aria-checked', 'false');
  await tags.fill('よる');
  await saved(page, () => tags.press('Enter'));
  await saved(page, () => rowOf(page, 'draft').getByRole('switch').click());
  await expect(rowOf(page, 'topics').locator('.fm-tag')).toHaveText(['よる×']);
  await expect(rowOf(page, 'draft').getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  expect(await frontOf('empty.md')).toBe('---\ntitle: 空の項目\ntopics: [よる]\ndraft: true');
});

test('an add or a remove whose write failed stops the finish and is sent again by the retry and by the next finish', async ({ page }) => {
  const finishes: string[] = [];
  page.on('request', r => { if (r.method() === 'POST' && r.url().endsWith('/finish')) finishes.push(r.url()); });
  await page.goto(editorUrl('post.md'));
  await openDrawer(page);
  await failWrites(page);
  const fm = drawer(page);
  await fm.getByRole('button', { name: '項目を追加' }).click();
  await fm.locator('.fm-suggest').getByRole('button', { name: '説明' }).click();
  await expect(fm).toHaveAttribute('data-fm-state', 'failed');
  await page.getByRole('button', { name: '編集を完了' }).first().click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await expect(fm).toHaveAttribute('data-fm-state', 'failed');
  await page.waitForTimeout(800);
  expect(finishes).toEqual([]);

  await page.unroute(isWrite);
  await saved(page, () => fm.getByRole('button', { name: '再試行' }).click());
  await expect(rowOf(page, 'description').locator('input')).toHaveValue('');
  expect(await frontOf('post.md')).toContain('description: ""');

  await failWrites(page);
  await rowOf(page, 'emoji').getByRole('button', { name: '絵文字 を削除' }).click();
  await expect(fm).toHaveAttribute('data-fm-state', 'failed');
  await page.getByRole('button', { name: '編集を完了' }).first().click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await expect(fm).toHaveAttribute('data-fm-state', 'failed');
  await page.waitForTimeout(800);
  expect(finishes).toEqual([]);

  await page.unroute(isWrite);
  await page.getByRole('button', { name: '編集を完了' }).first().click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await expect(page.getByRole('heading', { name: '編集が完了しました' })).toBeVisible();
  expect(finishes).toHaveLength(1);
  const written = await readFile(path.join(root, 'post.md'), 'utf8');
  expect(written).not.toContain('emoji:');
  expect(written).toContain('description: ""');
});

test('a write that fails after the drawer is closed shows its error, on the closed line and when the finish stops', async ({ page }) => {
  const finishes: string[] = [];
  page.on('request', r => { if (r.method() === 'POST' && r.url().endsWith('/finish')) finishes.push(r.url()); });
  await page.goto(editorUrl('post.md'));
  await openDrawer(page);
  await failWrites(page);
  const fm = drawer(page);
  const toggle = fm.locator('button.fm-toggle');
  await rowOf(page, 'title').locator('input').fill('閉じる前の題');
  await toggle.click();
  await expect(fm).toHaveAttribute('data-fm-state', 'failed');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(fm.getByRole('button', { name: '再試行' })).toBeVisible();

  // Closed again, the line itself says the write did not land.
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toContainText('保存できませんでした');

  await page.getByRole('button', { name: '編集を完了' }).first().click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(fm.getByRole('button', { name: '再試行' })).toBeVisible();
  await page.waitForTimeout(800);
  expect(finishes).toEqual([]);

  await page.unroute(isWrite);
  await saved(page, () => fm.getByRole('button', { name: '再試行' }).click());
  expect(await frontOf('post.md')).toContain('title: "閉じる前の題"');
});

// Round 5: what the merge gate found on 4e9250c. Fails on 4e9250c.
test('a multiline field added from the drawer is a text area, and its lines stay lines after a save and a reload', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto(editorUrl('post.md'));
  const fm = drawer(page);
  await openDrawer(page);
  await fm.getByRole('button', { name: '項目を追加' }).click();
  await fm.getByRole('textbox', { name: '項目名' }).fill('summary');
  await fm.getByRole('combobox', { name: '種類' }).selectOption('multiline');
  await saved(page, () => fm.getByRole('button', { name: '追加', exact: true }).click());
  expect(await frontOf('post.md')).toMatch(/\nsummary: \|-$/);
  const area = rowOf(page, 'summary').locator('textarea');
  await expect(area).toBeVisible();
  await area.fill('一行目\n二行目');
  await saved(page, () => area.blur());
  expect(await frontOf('post.md')).toContain('summary: |-\n  一行目\n  二行目');

  await page.reload();
  await openDrawer(page);
  await expect(rowOf(page, 'summary').locator('textarea')).toHaveValue('一行目\n二行目');
  expect(errors).toEqual([]);
});

test('Zenn frontmatter title without body H1 appears in the dashboard list and editor top bar instead of the filename slug', async ({ page }) => {
  const errors = watchErrors(page);
  const zennSlug = 'shuuden-no-sekkei';
  const zennTitle = '終電の設計：フロントマター見出し';
  await writeFile(
    path.join(root, `${zennSlug}.md`),
    [
      '---',
      `title: "${zennTitle}"`,
      'emoji: "🚃"',
      'type: "tech"',
      'topics: ["zenn", "bragi"]',
      'published: false',
      '---',
      '',
      '本文に H1 は書かない。',
      '',
    ].join('\n'),
  );

  await page.goto(`${origin}/`);
  const rowLink = page.locator('.q-title a.open', { hasText: zennTitle });
  await expect(rowLink).toBeVisible();
  await expect(page.locator('.q-title a.open', { hasText: zennSlug })).toHaveCount(0);

  await rowLink.click();
  const topTitle = page.locator('.top .doc-title');
  await expect(topTitle).toBeVisible();
  await expect(topTitle).toContainText(zennTitle);
  await expect(topTitle).not.toContainText(zennSlug);
  expect(errors).toEqual([]);
});
