// Design audit 2026-12-08, the last P1 rows: counts that agree, one column for the row menus, plain save state, section
// spacing, article info by name, switches you can see, and the finish screen's single rules.
import { test, expect, type Page } from '@playwright/test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';
import { slugFor } from '../../plain.mjs';

const EVIDENCE = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results', 'remaining-p1');
const POST = ['---', 'title: 終電の設計', 'emoji: "🚃"', 'type: idea', 'topics: [鉄道, 設計]', 'published: false', 'myCustomKey: x', '---', '',
  '段落。', '', '## 段落のあと', '', '```', 'code', '```', '', '## コードのあと', '', '<div>kept as written</div>', '', '## 保護のあと', '',
  '- 項目', '', '## 箇条書きのあと', '', '> 引用', '', '## 引用のあと', '', '| a |', '| - |', '| 1 |', '', '## 表のあと', ''].join('\n');

let tmp: string, root: string, server: any, origin: string;
const editorUrl = (file: string) => `${origin}/r/${Buffer.from(`${slugFor(file)}/v1`).toString('base64url')}/`;

test.beforeEach(async () => {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-p1-')));
  root = path.join(tmp, 'notes');
  await mkdir(root);
  await mkdir(EVIDENCE, { recursive: true });
  await writeFile(path.join(root, 'post.md'), POST);
  await writeFile(path.join(root, 'done.md'), '---\ntitle: 仕上げた記事\npublished: false\n---\n\n本文。\n');
  for (let i = 1; i <= 7; i++) await writeFile(path.join(root, `note-${i}.md`), `# 下書き ${i}\n\n本文。\n`);
  server = await createEditorServer({ port: 0, github: null, taskNotesDir: null, distill: null, draftsRoot: path.join(root, '.bragi', 'runs'), ledgerDir: path.join(root, '.bragi', 'ledger'), plainRoot: root });
  origin = `http://127.0.0.1:${server.address().port}`;
});
test.afterEach(async () => { await new Promise(r => server.close(r)); await rm(tmp, { recursive: true, force: true }); });

const finishOne = async (page: Page) => {
  await page.goto(editorUrl('done.md'));
  await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
  await page.getByRole('button', { name: '編集を完了' }).first().click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await expect(page.getByRole('heading', { name: '編集が完了しました' })).toBeVisible();
};

const rgb = (value: string) => value.match(/[\d.]+/g)!.slice(0, 3).map(Number);
const luminance = (value: string) => rgb(value).map(c => c / 255).map(c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a: string, b: string) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };

for (const scheme of ['light', 'dark'] as const) {
  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    test(`list, article info and finish screen, ${scheme} ${width}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      await page.setViewportSize({ width, height });
      const shot = (name: string) => page.screenshot({ path: path.join(EVIDENCE, `${name}-${scheme}-${width}.png`) });
      await finishOne(page);

      // P1-19: the article info line on the finish screen has one rule above, one below, and no box.
      const done = page.locator('.completion .fm');
      await expect(done.locator('.fm-toggle')).toBeVisible();
      const widths = (el: Element) => { const s = getComputedStyle(el); return [s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth]; };
      expect(await done.evaluate(widths)).toEqual(['1px', '0px', '1px', '0px']);
      expect(await done.locator('.fm-toggle').evaluate(widths)).toEqual(['0px', '0px', '0px', '0px']);
      await shot('finish');

      // P1-9: untouched plain-folder drafts sit in their collapsible section; the view head matches sidebar (0 hides sidebar badge), and search still finds all matching files.
      await page.goto(origin);
      await expect(page.getByRole('heading', { level: 1, name: /^下書き/ })).toBeVisible();
      await expect(page.locator('.dash-view-count')).toHaveText('0');
      if (width >= 1024) {
        await expect(page.locator('nav.side a[data-view="mine"] .side-count')).toHaveCount(0);
        await expect(page.locator('nav.side a[data-view="done"] .side-count')).toHaveCount(0);
        await page.getByTestId('side-search').click();
      } else {
        await page.locator('.mhead-menu').click();
        await page.locator('#side-drawer').getByTestId('side-search').click();
      }
      await page.getByRole('searchbox').fill('下書き');
      await expect(page.locator('.q-row')).toHaveCount(7);
      await expect(page.locator('.dash-find-count')).toHaveText('9 件中 7 件');
      await page.getByRole('searchbox').fill('');

      // P1-11: every row's ⋯ stands in one column, finished or not.
      await page.goto(`${origin}/#/all`);
      await expect(page.locator('.q-row')).toHaveCount(9);
      const menus = await page.locator('.q-row-menu-trigger').evaluateAll(els => els.map(el => Math.round(el.getBoundingClientRect().x)));
      expect(menus).toHaveLength(9);
      expect(new Set(menus).size).toBe(1);
      // P1-12: selected text takes the paper's colours, not the system's blue.
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('h1')!, '::selection').backgroundColor)).toBe(scheme === 'light' ? 'rgb(231, 221, 200)' : 'rgb(58, 50, 34)');
      await shot('list');

      await page.goto(editorUrl('post.md'));
      await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
      // P1-14: the save state is words only.
      await expect(page.locator('.save-state')).toHaveText('保存済み');
      expect(await page.locator('.save-state').evaluate(el => getComputedStyle(el, '::before').content)).toBe('none');
      if (width === 390) expect((await page.locator('.top .doc-title').boundingBox())!.width).toBeGreaterThanOrEqual(80);
      // P1-15: the same room over every section heading (B2: 48px, so a section break reads louder than a paragraph break; a
      // phone gives 60px, so the 44px section pill fits above a heading without touching the block before it, wave 6 R5-F2).
      const gaps = await page.locator('.ProseMirror > h2').evaluateAll(els => els.map(el => {
        let prev = el.previousElementSibling!;
        while (!prev.getBoundingClientRect().height) prev = prev.previousElementSibling!;
        return Math.round(el.getBoundingClientRect().top - prev.getBoundingClientRect().bottom);
      }));
      expect(gaps).toEqual(Array(6).fill(width === 390 ? 60 : 48));

      // P1-16: known keys by name in the sans face; the writer's own key as written.
      const fm = page.locator('.editor-shell .fm');
      await fm.locator('button.fm-toggle').click();
      await expect(fm.locator('.fm-row dt')).toHaveText(['タイトル', '絵文字', '種類', 'トピック', '公開', 'myCustomKey']);
      const fmFont = await fm.locator('.fm-row dt').first().evaluate(el => getComputedStyle(el).fontFamily);
      expect(fmFont).toMatch(/-apple-system|Hiragino Sans|sans-serif/i);
      expect(fmFont).not.toMatch(/Shippori Mincho|Bodoni Moda/i);
      // P1-17: an off switch has an edge you can see against the paper.
      const off = await fm.locator('[role=switch][aria-checked="false"]').evaluate(el => ({ edge: getComputedStyle(el).borderTopColor, paper: getComputedStyle(document.body).backgroundColor }));
      expect(contrast(off.edge, off.paper)).toBeGreaterThanOrEqual(3);
      // P1-18: the not-yet-pressable button is drawn in faint ink, not faded away.
      await fm.getByRole('button', { name: '項目を追加' }).click();
      const add = await fm.getByRole('button', { name: '追加', exact: true }).evaluate(el => { const s = getComputedStyle(el); return { opacity: s.opacity, color: s.color, edge: s.borderTopColor, paper: getComputedStyle(document.body).backgroundColor }; });
      expect(add.opacity).toBe('1');
      expect(add.edge).toBe(add.color);
      expect(contrast(add.color, add.paper)).toBeGreaterThanOrEqual(4.5);
      await fm.scrollIntoViewIfNeeded();
      await shot('article-info');
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    });
  }
}
