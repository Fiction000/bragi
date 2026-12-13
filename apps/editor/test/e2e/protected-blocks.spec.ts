import { test, expect, type Page } from '@playwright/test';
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';

const fixture = path.resolve('test/fixtures/run');
const evidence = process.env.BRAGI_EVIDENCE_DIR || path.join('test-results', 'evidence');
const station = '# 駅そばの経済学\n\nホームの立ち食いそばは、一杯四百円前後で四十年近く値段を保ってきた。[^1]回転の速さが、薄い利幅を支えている。\n\n## 数字を並べてみる\n\n朝の七時台に一杯ずつ出ていく速さは、ほかの飲食店とは桁が違う。席を持たないこと、注文から三十秒で出すこと。その二つで、駅の中でも店が続く。\n\n<details>\n  <summary>調べた店の一覧</summary>\n  東京駅・品川駅・新宿駅の 12 店。2026 年 11 月の値段。\n</details>\n\n値段を上げない店は、具材ではなく時間を削っている。かき揚げは朝に揚げ置き、つゆは一日に二度だけ仕込む。\n\n[^1]: 1986 年の国鉄の構内営業の資料による。\n';
const plain = '# 注釈なし\n\n一つ目の段落。\n\n末尾の段落\n';
// A heading with its text on the next line is the one thing the editor still cannot write back unchanged.
// marked drops a second definition of the same reference, so the file could not be written back.
const stuck = '# 読めない\n\n本文です。\n\n[参考]: https://example.com/a\n[参考]: https://example.com/b\n';
const other = '# 別の記事\n\n本文です。\n\n<div>別のブロック</div>\n\n末尾の段落\n';
// One HTML block of 3,000 lines (about 80 KB): kept as written, and drawn a part at a time as it scrolls into view.
const longBlock = ['<div>', ...Array.from({ length: 3000 }, (_, i) => `  <p>行 ${i + 1}：保存された原文のまま残す長い表の一行です。</p>`), '</div>'].join('\n');
const long = `# 長い記事\n\n最初の段落。\n\n${longBlock}\n\n最後の段落。\n`;
const sources = { station, plain, stuck, other, long };
type Id = keyof typeof sources;
let temp: string, run: string, server: Awaited<ReturnType<typeof createEditorServer>>;

test.beforeEach(async () => {
  await mkdir(evidence, { recursive: true });
  temp = await mkdtemp(path.join(os.tmpdir(), 'bragi-protected-'));
  run = path.join(temp, 'run');
  await cp(fixture, run, { recursive: true });
});
test.afterEach(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  if (temp) await rm(temp, { recursive: true, force: true });
});

const saved = (id: Id) => readFile(path.join(run, `05_final/editor/${id}/nat-final.md`), 'utf8');
const editor = (page: Page) => page.locator('.ProseMirror');
const settled = (page: Page) => expect(page.getByRole('status').first()).toHaveAttribute('data-save-state', 'saved', { timeout: 5000 });

async function open(page: Page, id: Id, query = '') {
  await writeFile(path.join(run, `05_final/${id}.md`), sources[id]);
  await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify({ targets: [{ id, title: id === 'station' ? '駅そばの経済学' : id, medium: 'note', version: 'draft', source: `05_final/${id}.md` }] }));
  server = await createEditorServer({ run, port: 0 });
  await page.goto(`http://127.0.0.1:${server.address().port}/${query}`);
  await expect(editor(page)).toContainText({ station: '値段を上げない店', plain: '末尾の段落', stuck: '本文です', long: '最後の段落' }[id]);
}

test('an article with HTML and a footnote stays editable and says how many blocks are kept as written', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, 'station');
  await expect(editor(page)).toHaveAttribute('contenteditable', 'true');
  await expect(page.locator('.unsupported')).toHaveCount(0);
  await expect(page.locator('.protected-block')).toHaveCount(2);
  await expect(page.locator('.top .protected-notice')).toHaveText('2 か所を原文のまま保っています');
  await expect(page.locator('.protected-block[data-protected="details"] .protected-kind')).toHaveText('HTML の折りたたみ');
  await expect(page.locator('.protected-block[data-protected="details"] .protected-body')).toContainText('<summary>調べた店の一覧</summary>');
  await expect(page.locator('.protected-block[data-protected="footnote"] .protected-kind')).toHaveText('脚注');
  await expect(page.locator('.protected-block[data-protected="footnote"] .protected-body')).toHaveText('[^1]: 1986 年の国鉄の構内営業の資料による。');
  await expect(page.locator('.footnote-ref')).toHaveText('［注 1］');
});

test('an edit in the prose changes only that character, and the protected blocks come back untouched', async ({ page }) => {
  await open(page, 'station');
  const p = editor(page).locator('p').filter({ hasText: '値段を上げない店' });
  await p.click();
  await p.evaluate(el => {
    const r = document.createRange();
    r.selectNodeContents(el);
    r.collapse(false);
    const s = getSelection()!;
    s.removeAllRanges();
    s.addRange(r);
  });
  await page.keyboard.type('Q');
  await settled(page);
  await expect.poll(() => saved('station')).toBe(station.replace('二度だけ仕込む。', '二度だけ仕込む。Q'));
  await page.keyboard.press('Backspace');
  await expect.poll(() => saved('station'), { timeout: 5000 }).toBe(station);
});

test('「元のテキストで直す」 edits the raw text of one block, and it persists across a reload', async ({ page }) => {
  await open(page, 'station');
  const block = page.locator('.protected-block[data-protected="details"]');
  await block.hover();
  await block.getByRole('button', { name: /元のテキストで直す/ }).click();
  const box = block.getByRole('textbox');
  await expect(box).toBeFocused();
  await expect(box).toHaveValue(/<summary>調べた店の一覧<\/summary>/);
  await box.fill('<details>\n  <summary>調べた店の一覧（改）</summary>\n  東京駅の 12 店。\n</details>');
  await block.getByRole('button', { name: '反映する' }).click();
  await expect(block.locator('.protected-body')).toContainText('（改）');
  await settled(page);
  const expected = station.replace('  <summary>調べた店の一覧</summary>\n  東京駅・品川駅・新宿駅の 12 店。2026 年 11 月の値段。\n', '  <summary>調べた店の一覧（改）</summary>\n  東京駅の 12 店。\n');
  await expect.poll(() => saved('station')).toBe(expected);
  await page.reload();
  await expect(page.locator('.protected-block[data-protected="details"] .protected-body')).toContainText('（改）');
  await expect(page.locator('.unsupported')).toHaveCount(0);
});

test('cancelling leaves the block and the file as they were', async ({ page }) => {
  await open(page, 'station');
  const block = page.locator('.protected-block[data-protected="footnote"]');
  await block.getByRole('button', { name: /元のテキストで直す/ }).click();
  await block.getByRole('textbox').fill('[^1]: 書き換えた');
  await block.getByRole('button', { name: 'やめる' }).click();
  await expect(block.locator('.protected-body')).toHaveText('[^1]: 1986 年の国鉄の構内営業の資料による。');
  await expect(page.getByRole('status').first()).not.toHaveAttribute('data-save-state', 'dirty');
});

test('an article with nothing to keep shows no notice', async ({ page }) => {
  await open(page, 'plain');
  await expect(page.locator('.protected-notice, .protected-strip')).toHaveCount(0);
});

test('in English the same article reads in English', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, 'station', '?lang=en');
  await expect(page.locator('.top .protected-notice')).toHaveText('2 sections kept exactly as written');
  await expect(page.locator('.footnote-ref')).toHaveText('[Note 1]');
  await expect(page.locator('.protected-block[data-protected="footnote"] .protected-title')).toHaveText('Kept as written');
  await expect(page.locator('.protected-block[data-protected="footnote"] .protected-kind')).toHaveText('Footnote');
  await expect(page.getByRole('button', { name: 'Edit Footnote as plain text' })).toBeVisible();
});

test('an article that cannot be written back safely is still read-only as a whole', async ({ page }) => {
  await open(page, 'stuck');
  await expect(page.locator('.unsupported')).toBeVisible();
  await expect(editor(page)).toHaveAttribute('contenteditable', 'false');
});

for (const [name, width, height] of [['1440', 1440, 900], ['820', 820, 1100], ['390', 390, 844]] as const) {
  test(`at ${name}px nothing overflows and the blocks stay readable`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await open(page, 'station');
    await expect(page.locator('.protected-block')).toHaveCount(2);
    const overflow = await page.evaluate(() => ({ page: document.documentElement.scrollWidth - document.documentElement.clientWidth, blocks: [...document.querySelectorAll('.protected-block')].map(el => el.scrollWidth - el.clientWidth) }));
    expect(overflow.page).toBeLessThanOrEqual(0);
    for (const value of overflow.blocks) expect(value).toBeLessThanOrEqual(0);
    const visibleNotices = await page.locator('.protected-notice:visible, .protected-strip:visible').count();
    expect(visibleNotices).toBe(1);
    await page.locator('.protected-block').first().hover();
    await page.screenshot({ path: path.join(evidence, `protected-blocks-${name}.png`) });
  });
}

test('an open edit is closed when another article is opened, and the new block shows its own text', async ({ page }) => {
  await writeFile(path.join(run, '05_final/station.md'), station);
  await writeFile(path.join(run, '05_final/other.md'), other);
  await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify({ targets: [
    { id: 'station', title: '駅そば', medium: 'note', version: 'draft', source: '05_final/station.md' },
    { id: 'other', title: '別の記事', medium: 'note', version: 'draft', source: '05_final/other.md' },
  ] }));
  server = await createEditorServer({ run, port: 0 });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const block = page.locator('.protected-block').first();
  await block.getByRole('button', { name: /元のテキストで直す/ }).click();
  await block.getByRole('textbox').fill('<details>書きかけ</details>');
  await page.getByRole('button', { name: /^駅そば ／/ }).click();
  await page.getByRole('button', { name: /^別の記事 ノート/ }).click();
  await expect(editor(page)).toContainText('末尾の段落');
  await expect(page.locator('.protected-text')).toHaveCount(0);
  await expect(page.locator('.protected-block').first().locator('.protected-body')).toHaveText('<div>別のブロック</div>');
});

test('Escape and Enter that belong to the IME do not close or apply the raw-text edit', async ({ page }) => {
  await open(page, 'station');
  const block = page.locator('.protected-block[data-protected="footnote"]');
  await block.getByRole('button', { name: /元のテキストで直す/ }).click();
  const box = block.getByRole('textbox');
  await box.fill('[^1]: 変換中');
  await box.dispatchEvent('keydown', { key: 'Escape', isComposing: true, keyCode: 229 });
  await box.dispatchEvent('keydown', { key: 'Enter', metaKey: true, isComposing: true, keyCode: 229 });
  await expect(box).toHaveValue('[^1]: 変換中');
  await expect(page.getByRole('status').first()).not.toHaveAttribute('data-save-state', 'dirty');
  await box.press('Escape');
  await expect(block.getByRole('textbox')).toHaveCount(0);
});

test('undoing a raw-text edit while another edit is open closes it and shows the restored text', async ({ page }) => {
  await open(page, 'station');
  await page.waitForTimeout(700);
  const block = page.locator('.protected-block[data-protected="footnote"]');
  await block.getByRole('button', { name: /元のテキストで直す/ }).click();
  await block.getByRole('textbox').fill('[^1]: 直した');
  await block.getByRole('button', { name: '反映する' }).click();
  await expect(block.locator('.protected-body')).toHaveText('[^1]: 直した');
  await page.waitForTimeout(700);
  await block.getByRole('button', { name: /元のテキストで直す/ }).click();
  await block.getByRole('textbox').fill('[^1]: 書きかけ');
  await editor(page).locator('p').filter({ hasText: '値段を上げない店' }).click();
  await page.keyboard.press('Meta+z');
  await expect(block.locator('.protected-body')).toHaveText('[^1]: 1986 年の国鉄の構内営業の資料による。');
  await expect(block.getByRole('textbox')).toHaveCount(0);
});

test('a kept block of thousands of lines shows exactly its text, laid out a part at a time', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, 'long');
  const body = page.locator('.protected-block .protected-body');
  await expect(body).toHaveClass(/is-long/);
  expect(await body.evaluate(el => el.textContent)).toBe(longBlock);
  const parts = body.locator('.protected-part');
  expect(await parts.count()).toBe(Math.ceil(3002 / 200));
  expect(await parts.last().evaluate(el => getComputedStyle(el).contentVisibility)).toBe('auto');
  // Its lines are still found and selected where they are.
  await parts.last().scrollIntoViewIfNeeded();
  await expect(page.getByText('行 3000：保存された原文のまま残す長い表の一行です。')).toBeVisible();
  await editor(page).locator('p').last().click();
  await page.keyboard.press('End');
  await page.keyboard.type('追記');
  await settled(page);
  expect(await saved('long')).toBe(long.replace('最後の段落。', '最後の段落。追記'));
});
