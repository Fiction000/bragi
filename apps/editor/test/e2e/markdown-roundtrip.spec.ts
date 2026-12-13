import { test, expect, type Page } from '@playwright/test';
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';

const fixture = path.resolve('test/fixtures/run');
const evidence = process.env.BRAGI_EVIDENCE_DIR || path.join('test-results', 'evidence');
const sources = {
  polish: '# 原稿の確認\n\n**機能（ベータ）**は、**「見出し」**の下です。\n\n本文の**『題名』**。**通常** と `**例）**は`\n\n- [ ] 原稿を読み返し、見出しと本文の内容が合っているかを確かめる。引用した箇所は原文と照らし合わせ、出典を記す。\n  - [ ] 引用元のページを確認する\n- [x] 表記をそろえる\n\n末尾の段落\n',
  stars: '# 箇条書き\r\n\r\n本文です。\r\n\r\n* りんご\r\n* みかん\r\n  * 青いみかん\r\n\r\n***\r\n\r\n末尾の段落\r\n',
  emphasis: '# 強調\n\nこれは __大事な点__ と _補足_ です。\n\n末尾の段落\n',
  // Blocks that touch without a blank line, as many notes apps and hand-written files have them.
  tight: '# 詰まった記事\n本文が見出しに続く。\n- 項目\n- 次\n\n| 項目 | 値 |\n| --- | --- |\n| A | 1 |\n## 表の直後\n```sh\nnpm test\n```\n> 引用\n\n末尾の段落\n',
  images: '# 画像\n\n![一](images/a.png)\n\n![二](images/b.png)\n\n![三](images/c.png =300x)\n\n末尾の段落\n',
  table: '# 表\n\n| 媒体 | 長さ | 備考 |\n|:-----|:----:|-----:|\n| note | 長め | 見出しを使って読みやすくする長い説明の列です |\n| X    | 短め |      |\n\n| 一月 | 二月 | 三月 | 四月 | 五月 | 六月 |\n| --- | --- | --- | --- | --- | --- |\n| 1 | 2 | 3 | 4 | 5 | 6 |\n\n末尾の段落\n',
};
type Id = keyof typeof sources;
let temp: string, run: string, server: Awaited<ReturnType<typeof createEditorServer>>;

test.beforeEach(async () => {
  await mkdir(evidence, { recursive: true });
  temp = await mkdtemp(path.join(os.tmpdir(), 'bragi-markdown-'));
  run = path.join(temp, 'run');
  await cp(fixture, run, { recursive: true });
  const targets = [];
  for (const [id, source] of Object.entries(sources)) {
    await writeFile(path.join(run, `05_final/${id}.md`), source);
    targets.push({ id, title: id, medium: 'note', version: 'draft', source: `05_final/${id}.md` });
  }
  await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify({ targets }));
  server = await createEditorServer({ run, port: 0 });
});
test.afterEach(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  if (temp) await rm(temp, { recursive: true, force: true });
});

const saved = (id: Id) => readFile(path.join(run, `05_final/editor/${id}/nat-final.md`), 'utf8');
const editor = (page: Page) => page.locator('.ProseMirror');
const settled = (page: Page) => expect(page.getByRole('status').first()).toHaveAttribute('data-save-state', 'saved', { timeout: 5000 });
const url = () => `http://127.0.0.1:${server.address().port}`;

// The editor opens the first target, so the server restarts with the article under test listed first.
async function open(page: Page, id: Id) {
  const targets = Object.keys(sources).sort(key => (key === id ? -1 : 0)).map(key => ({ id: key, title: key, medium: 'note', version: 'draft', source: `05_final/${key}.md` }));
  await new Promise(resolve => server.close(resolve));
  await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify({ targets }));
  server = await createEditorServer({ run, port: 0 });
  await page.goto(url());
  await expect(editor(page)).toContainText('末尾の段落');
}

async function typeAtEnd(page: Page, text: string) {
  await editor(page).locator('p').last().click();
  await page.keyboard.press('End');
  await page.keyboard.type(text);
}

for (const id of Object.keys(sources) as Id[]) {
  test(`${id}: the article is editable, an edit changes only itself, and undoing it restores the file byte for byte`, async ({ page }) => {
    await open(page, id);
    await expect(editor(page)).toHaveAttribute('contenteditable', 'true');
    await expect(page.locator('.unsupported')).toHaveCount(0);
    await typeAtEnd(page, 'Q');
    await settled(page);
    await expect.poll(() => saved(id)).toBe(sources[id].replace('末尾の段落', '末尾の段落Q'));
    await page.keyboard.press('Backspace');
    await expect.poll(() => saved(id), { timeout: 5000 }).toBe(sources[id]);
    await page.reload();
    await expect(editor(page)).toHaveAttribute('contenteditable', 'true');
    await expect(editor(page)).toContainText('末尾の段落');
  });
}

test('a table is shown, its cells are edited and survive a reload, and no width scrolls the page sideways', async ({ page }) => {
  await open(page, 'table');
  const cells = editor(page).locator('td');
  await expect(editor(page).locator('table').first().locator('th')).toHaveText(['媒体', '長さ', '備考']);
  await expect(cells.nth(0)).toBeVisible();
  await expect(cells.nth(0)).toHaveText('note');

  await cells.nth(1).locator('p').click();
  await page.keyboard.press('End');
  await page.keyboard.type('め');
  await cells.nth(5).locator('p').click();
  await page.keyboard.type('a|b');
  await page.keyboard.press('Enter');
  await page.keyboard.type('二行目');
  await settled(page);
  const expected = sources.table.replace('| 長め |', '| 長めめ |').replace('| 短め |      |', '| 短め | a\\|b<br>二行目 |');
  await expect.poll(() => saved('table')).toBe(expected);

  await page.reload();
  await expect(cells.nth(1)).toHaveText('長めめ');
  await expect(cells.nth(5)).toHaveText('a|b二行目');
  await expect(cells.nth(5).locator('br:not(.ProseMirror-trailingBreak)')).toHaveCount(1);
  await expect(editor(page)).toHaveAttribute('contenteditable', 'true');

  for (const width of [1440, 820, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    const box = await page.evaluate(() => {
      const column = document.querySelector('.ProseMirror')!.getBoundingClientRect();
      const wrappers = [...document.querySelectorAll('.ProseMirror .tableWrapper')];
      const inside = wrappers.every(item => item.getBoundingClientRect().left >= column.left - 1 && item.getBoundingClientRect().right <= column.right + 1 && column.right <= innerWidth);
      const wide = wrappers[1];
      return { inside, count: wrappers.length, scrolls: wide.scrollWidth > wide.clientWidth, overflow: getComputedStyle(wide).overflowX };
    });
    expect(box.count).toBe(2);
    expect(box.inside).toBe(true);
    expect(box.overflow).toBe('auto');
    if (width === 390) expect(box.scrolls).toBe(true);
    await page.screenshot({ path: path.join(evidence, `table-${width}.png`) });
  }
});

test('Tab past the last cell adds a row in the table’s own layout', async ({ page }) => {
  await open(page, 'table');
  const cells = await editor(page).locator('td').count();
  // ProseMirror reads the clicked selection a moment after mouseup, and an early Tab then falls through to the browser, so give it that moment and retry the pair.
  await expect(async () => {
    await editor(page).locator('td').nth(5).locator('p').click();
    await expect(editor(page)).toBeFocused();
    await page.waitForTimeout(150);
    await page.keyboard.press('Tab');
    await expect(editor(page).locator('td')).toHaveCount(cells + 3, { timeout: 1500 });
  }).toPass({ timeout: 10000 });
  await page.keyboard.type('blog');
  await expect(editor(page)).toContainText('blog');
  await settled(page);
  await expect.poll(() => saved('table')).toBe(sources.table.replace('|      |\n', '|      |\n| blog |  |  |\n'));
});

test('typing in a changed table marks it, and typing a list marker in a cell stays text', async ({ page }) => {
  await open(page, 'table');
  await editor(page).locator('td').nth(5).locator('p').click();
  await page.keyboard.type('- x');
  await settled(page);
  await expect(editor(page).locator('td ul')).toHaveCount(0);
  await expect(editor(page).locator('.tableWrapper').first()).toHaveAttribute('data-changed', 'true');
  await expect(editor(page).locator('.tableWrapper').nth(1)).not.toHaveAttribute('data-changed', 'true');
  await expect.poll(() => saved('table')).toContain('| - x |');
});

test('blocks that touch without blank lines open editable, and a one-cell edit changes only that cell in the file', async ({ page }) => {
  await open(page, 'tight');
  await expect(page.locator('.unsupported')).toHaveCount(0);
  await expect(page.locator('.protected-block')).toHaveCount(0);
  await expect(editor(page).locator('> h1, > h2, > p, > ul, > .tableWrapper, > blockquote')).toHaveCount(7);
  await editor(page).locator('td', { hasText: 'A' }).locator('p').click();
  await page.keyboard.press('End');
  await page.keyboard.type('B');
  await settled(page);
  await expect.poll(() => saved('tight')).toBe(sources.tight.replace('| A | 1 |', '| AB | 1 |'));
  await expect(editor(page).locator('.tableWrapper')).toHaveAttribute('data-changed', 'true');
  await expect(editor(page).locator('[data-changed="true"]')).toHaveCount(1);
  // The wrapper scrolls, so the mark is drawn as shadows outside it rather than a clipped ::before.
  expect(await editor(page).locator('.tableWrapper').evaluate(el => getComputedStyle(el).boxShadow)).toMatch(/rgb\(139, 103, 45\) -18px 0px 0px/);
  await page.screenshot({ path: path.join(evidence, 'tight-adjacency-1440.png'), fullPage: true });
});

test('images on their own lines stay three images in three paragraphs, and a Zenn width is written back', async ({ page }) => {
  await open(page, 'images');
  const images = editor(page).getByRole('img');
  await expect(images).toHaveCount(3);
  const blocks = await images.evaluateAll(list => list.map(img => { const block = img.closest('.ProseMirror > *')!; return [...block.parentElement!.children].indexOf(block); }));
  expect(blocks).toEqual([1, 2, 3]);
  await typeAtEnd(page, 'Q');
  await settled(page);
  await expect.poll(() => saved('images')).toBe(sources.images.replace('末尾の段落', '末尾の段落Q'));
  await page.reload();
  await expect(editor(page).getByRole('img')).toHaveCount(3);
});

test('fixing a flagged span is one undoable edit and survives reload', async ({ page }) => {
  await open(page, 'polish');
  const root = editor(page);
  const flagged = root.locator('p .bold-boundary');
  await expect(root.locator('.protected-block')).toHaveCount(0);
  await expect(flagged).toHaveText(['**機能（ベータ）**', '**「見出し」**', '**『題名』**']);
  await expect(flagged.first()).toHaveCSS('text-decoration-style', 'wavy');
  await expect(root.locator('strong')).toHaveText(['通常']);
  await expect(root.locator('code')).toHaveText('**例）**は');
  await flagged.nth(1).evaluate(span => {
    const range = document.createRange();
    range.selectNodeContents(span);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    span.closest<HTMLElement>('.ProseMirror')!.focus();
  });
  await page.keyboard.press('Meta+k');
  await expect(page.getByRole('dialog', { name: 'インライン依頼' }).locator('q')).toHaveText('**「見出し」**');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'インライン依頼' })).toBeHidden();
  const fix = page.getByRole('button', { name: '太字として整える' });
  await flagged.first().click();
  await expect(fix).toBeVisible();
  await fix.click();
  await expect(root.locator('strong')).toHaveText(['機能（ベータ）', '通常']);
  await expect(root.locator('p[data-changed="true"]')).toHaveCount(1);
  await page.keyboard.press('Meta+z');
  await expect(flagged).toHaveCount(3);
  await expect(root.locator('[data-changed="true"]')).toHaveCount(0);
  await flagged.first().click();
  await expect(fix).toBeVisible();
  await fix.click();
  await flagged.last().focus();
  await page.keyboard.press('Enter');
  await expect(fix).toBeFocused();
  await page.keyboard.press('Enter');
  const repaired = sources.polish.replace('**は、', '** は、').replace('本文の**', '本文の **');
  await settled(page);
  expect(await saved('polish')).toBe(repaired);
  await page.reload();
  await expect(root.locator('strong')).toHaveText(['機能（ベータ）', '『題名』', '通常']);
  await expect(flagged).toHaveText(['**「見出し」**']);
  await expect(root.locator('.protected-block')).toHaveCount(0);
});

for (const width of [390, 768, 1440]) {
  test(`task text aligns with its checkbox at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await open(page, 'polish');
    await page.evaluate(() => document.fonts.ready);
    const items = editor(page).locator('ul[data-type="taskList"] > li');
    await expect(items).toHaveCount(3);
    const rows = await items.evaluateAll(nodes => nodes.map(item => {
      const checkbox = item.querySelector('input')!.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(item.querySelector('p')!);
      const lines = [...range.getClientRects()];
      return {
        offset: Math.abs(checkbox.y + checkbox.height / 2 - lines[0].y - lines[0].height / 2),
        left: lines[0].left,
        aligned: lines.every(line => Math.abs(line.left - lines[0].left) < 1 && line.left > checkbox.right),
        wraps: lines.length > 1,
      };
    }));
    await page.screenshot({ path: path.join(evidence, `editor-polish-${width}.png`) });
    for (const row of rows) {
      expect(row.offset).toBeLessThan(4);
      expect(row.aligned).toBe(true);
    }
    expect(rows[0].wraps).toBe(true);
    expect(rows[1].left).toBeGreaterThan(rows[0].left);
    expect(rows[2].left).toBe(rows[0].left);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await editor(page).locator('.bold-boundary').nth(1).click();
    const fix = page.locator('.bold-fix');
    await expect(fix).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: path.join(evidence, `editor-fix-${width}.png`) });
    await page.keyboard.press('Escape');
    await expect(fix).toBeHidden();
    await items.first().locator('input').first().check();
    await settled(page);
    expect(await saved('polish')).toBe(sources.polish.replace('- [ ]', '- [x]'));
  });
}
