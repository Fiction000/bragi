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
  await expect(toggle).toContainText('記事の情報（6 項目）');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(fm.locator('.fm-chip')).toHaveText(['下書き', 'topics 2']);
  await expect(fm.locator('.fm-panel')).toBeHidden();
  // One quiet line: the text starts no more than one line lower.
  expect((await fm.boundingBox())!.height).toBeLessThanOrEqual(40);

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const row = (key: string) => fm.locator('.fm-row').filter({ has: page.locator('dt', { hasText: new RegExp(`^${key}$`) }) });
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
    await fm.getByRole('button', { name: '項目を足す' }).click();
    await expect(fm.locator('.fm-suggest')).toContainText('description');
    await fm.locator('.fm-suggest').getByRole('button', { name: 'description' }).click();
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
  await page.getByRole('button', { name: '直し終えた' }).first().click();
  await expect(page.getByRole('heading', { name: '直し終えました' })).toBeVisible();

  const written = await readFile(path.join(root, 'post.md'), 'utf8');
  expect(written).toBe(front + '\n# 川沿いの帰り道\n\n夕方の道。川の音がした。\n');

  await page.reload();
  await expect(page.getByRole('heading', { name: '直し終えました' })).toBeVisible();
  const done = page.locator('.completion .fm');
  await done.locator('.fm-toggle').click();
  await expect(done.locator('[role=switch]')).toBeDisabled();
  await expect(done.locator('[role=switch]')).toHaveAttribute('aria-checked', 'true');
  await expect(done.getByRole('button', { name: '項目を足す' })).toHaveCount(0);
  await expect(done).toContainText('確定済みのため閲覧のみ');
  expect(errors).toEqual([]);
});

test('opening and closing without an edit writes nothing; a stale tab gets a conflict, not an overwrite', async ({ page, browser }) => {
  const writes = watchWrites(page);
  await page.goto(editorUrl('post.md'));
  const toggle = drawer(page).locator('.fm-toggle');
  for (let i = 0; i < 3; i++) { await toggle.click(); await expect(toggle).toHaveAttribute('aria-expanded', 'true'); await toggle.click(); await expect(toggle).toHaveAttribute('aria-expanded', 'false'); }
  await toggle.click();
  await drawer(page).locator('input[type=text]').first().focus();
  await drawer(page).locator('input[type=text]').first().blur();
  await page.waitForTimeout(900);
  expect(writes).toEqual([]);
  await expect(stat(natFinal('post.md'))).rejects.toThrow();

  const other = await browser.newPage();
  await other.goto(editorUrl('post.md'));
  await other.locator('.editor-shell .fm-toggle').click();
  await saved(other, () => other.locator('.editor-shell .fm [role=switch]').click());
  await other.close();
  const conflict = page.waitForResponse(r => r.url().includes('/frontmatter') && r.request().method() === 'POST');
  await drawer(page).locator('[role=switch]').click();
  expect((await conflict).status()).toBe(409);
  await expect(drawer(page)).toHaveAttribute('data-fm-state', 'conflict');
  await drawer(page).getByRole('button', { name: '読み込み直す' }).click();
  await expect(drawer(page).locator('[role=switch]')).toHaveAttribute('aria-checked', 'true');
});

test('an article without front matter shows one line to add it, and the text is not pushed down', async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 1180 });
  await page.goto(editorUrl('bare.md'));
  const fm = drawer(page);
  await expect(fm.locator('.fm-toggle')).toHaveText('記事の情報を追加');
  expect((await fm.boundingBox())!.height).toBeLessThanOrEqual(40);
  await fm.locator('.fm-toggle').click();
  await fm.getByRole('button', { name: '項目を足す' }).click();
  await fm.getByRole('textbox', { name: '項目名' }).fill('title');
  await saved(page, () => fm.getByRole('button', { name: '足す', exact: true }).click());
  await expect(fm.locator('.fm-toggle')).toContainText('記事の情報（1 項目）');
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
      await fm.locator('.fm-toggle').click();
      await fm.getByRole('button', { name: '項目を足す' }).click();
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
