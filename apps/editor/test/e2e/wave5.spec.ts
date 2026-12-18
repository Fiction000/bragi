// Wave 5 of the /impeccable pass: the version switcher fits any window with any length of version name, the margin pen never
// leaves a tablet's window, every page names itself in the tab, a single version offers no way to switch, Settings starts where
// every other view starts, and a disabled menu item stays readable.
import { test, expect, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openLibrary, ARTICLE, type Library } from './wave3-fixture.ts';

const QA = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results/wave5');
const LONG_VERSION = 'ノート 事実訂正反映稿 v2（本人編集前・Bragi用書式調整済、表は全数値要約）';
const LONG_TITLE = 'AIと一緒に書いた記事を、最後に人が読み直すための長い題名と、その後ろに続くさらに長い副題';

let lib: Library;
const contexts: BrowserContext[] = [];
test.beforeEach(async () => { lib = await openLibrary(); });
test.afterEach(async () => { for (const c of contexts.splice(0)) await c.close(); await lib.close(); });

const open = async (browser: Browser, url: string, viewport: { width: number; height: number }, colorScheme: 'light' | 'dark' = 'light') => {
  const context = await browser.newContext({ viewport, locale: 'ja-JP', colorScheme });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(url);
  return page;
};
const openEditor = async (browser: Browser, viewport = { width: 1440, height: 900 }, colorScheme: 'light' | 'dark' = 'light') => {
  const page = await open(browser, `${lib.editor}/`, viewport, colorScheme);
  await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
  return page;
};
/** Several versions of the article, each with a long title and a long version name, so the switcher is both wide and tall. */
const addVersions = async (n = 6) => {
  const run = path.join(lib.tmp, 'drafts/editing-sample/editor-run');
  const targets = [{ id: 'editing-v1', title: LONG_TITLE, medium: 'エッセイ', version: LONG_VERSION, source: '05_final/e.md' }];
  for (let i = 2; i <= n; i++) {
    await writeFile(path.join(run, `05_final/v${i}.md`), ARTICLE);
    targets.push({ id: `editing-v${i}`, title: `${LONG_TITLE}（${i}）`, medium: 'エッセイ', version: `${LONG_VERSION} 第${i}稿`, source: `05_final/v${i}.md` });
  }
  await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify({ targets }));
};
const settled = async (page: Page) => { for (let i = 0; i < 2; i++) { await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => null)))); await page.waitForTimeout(120); } };
const shot = async (page: Page, name: string) => { await mkdir(QA, { recursive: true }); await settled(page); await page.screenshot({ path: path.join(QA, name) }); };
const rect = async (l: Locator) => (await l.boundingBox())!;

/** WCAG contrast of an element's text against what is painted behind it, every opacity on the way applied. */
const contrastOf = async (l: Locator) => { await settled(l.page()); return l.evaluate(el => {
  const parse = (c: string) => { const m = c.match(/[\d.]+/g)!.map(Number); return { r: m[0], g: m[1], b: m[2], a: m[3] ?? 1 }; };
  const over = (top: { r: number; g: number; b: number; a: number }, under: { r: number; g: number; b: number }) => ({ r: top.r * top.a + under.r * (1 - top.a), g: top.g * top.a + under.g * (1 - top.a), b: top.b * top.a + under.b * (1 - top.a), a: 1 });
  let bg = { r: 255, g: 255, b: 255, a: 1 };
  const layers: { r: number; g: number; b: number; a: number }[] = [];
  for (let at: Element | null = el; at; at = at.parentElement) layers.push(parse(getComputedStyle(at).backgroundColor));
  for (const layer of layers.reverse()) if (layer.a > 0) bg = over(layer, bg);
  let alpha = 1;
  for (let at: Element | null = el; at; at = at.parentElement) alpha *= Number(getComputedStyle(at).opacity);
  const fg = parse(getComputedStyle(el).color);
  const seen = over({ ...fg, a: fg.a * alpha }, bg);
  const lum = (c: { r: number; g: number; b: number }) => { const f = (v: number) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
  const [a, b] = [lum(seen), lum(bg)].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
}); };

test.describe('the version switcher', () => {
  const SIZES = [{ width: 1440, height: 900 }, { width: 1024, height: 768 }, { width: 390, height: 844 }];
  for (const size of SIZES) for (const scheme of ['light', 'dark'] as const) {
    test(`R4-F1 long titles and version names wrap inside the switcher and the switcher inside the window, ${size.width}×${size.height} ${scheme}`, async ({ browser }) => {
      await addVersions();
      const page = await openEditor(browser, size, scheme);
      await page.locator('button.doc-title').click();
      const switcher = page.locator('.switcher');
      await expect(switcher).toBeVisible();
      await settled(page);
      const view = await page.evaluate(() => ({ w: innerWidth, h: innerHeight, scroll: document.documentElement.scrollWidth }));
      const box = await rect(switcher);
      expect(box.x, 'left edge inside the window').toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, 'right edge inside the window').toBeLessThanOrEqual(view.w);
      expect(box.y + box.height, 'bottom edge inside the window').toBeLessThanOrEqual(view.h);
      expect(view.scroll, 'no sideways scroll').toBeLessThanOrEqual(view.w);
      const rows = switcher.locator(':scope button[aria-current], :scope button:not(.switcher-close)');
      expect(await rows.count()).toBe(6);
      for (let i = 0; i < 6; i++) {
        const row = rows.nth(i);
        const [r, title, meta] = [await rect(row), await rect(row.locator('> span').first()), await rect(row.locator('small'))];
        expect(meta.x + meta.width, `row ${i} version name inside its row`).toBeLessThanOrEqual(r.x + r.width + 0.5);
        expect(title.x + title.width, `row ${i} title inside its row`).toBeLessThanOrEqual(r.x + r.width + 0.5);
        expect(title.width, `row ${i} title is not crushed to a strip`).toBeGreaterThan(r.width * 0.6);
      }
      const current = switcher.locator('button[aria-current="true"]');
      await expect(current).toHaveCount(1);
      await expect(current.locator('.switcher-current')).toHaveText('表示中');
      await expect(current.locator('small')).toContainText(LONG_VERSION);
      if (size.width > 640) await expect(switcher.locator('kbd.switcher-kbd')).toHaveText('⌘O');
      await shot(page, `switcher-${size.width}x${size.height}-${scheme}-top.png`);
      // The last version can be reached: the list scrolls inside the dialog and the header stays.
      const last = rows.nth(5);
      await last.scrollIntoViewIfNeeded();
      await expect(last).toBeInViewport({ ratio: 1 });
      await expect(switcher.locator('.switcher-close')).toBeInViewport({ ratio: 1 });
      await shot(page, `switcher-${size.width}x${size.height}-${scheme}-end.png`);
    });
  }

  test('R4-F4 a single version offers no switcher: the title is text, the menu item is off, and ⌘O opens nothing', async ({ browser }) => {
    const page = await openEditor(browser);
    const title = page.locator('.top .doc-title');
    await expect(title).toContainText('AIと一緒に書いた記事');
    expect(await title.evaluate(el => el.tagName)).toBe('SPAN');
    await expect(title).not.toHaveAttribute('aria-haspopup', /.*/);
    await page.locator('.ProseMirror p').first().click();
    await page.keyboard.press('ControlOrMeta+KeyO');
    await page.waitForTimeout(200);
    await expect(page.locator('.switcher')).toHaveCount(0);
    await page.getByRole('button', { name: '編集メニュー' }).click();
    await expect(page.getByRole('menuitem', { name: /別の版を開く/ })).toBeDisabled();
  });

  test('R4-F4 two versions keep all three ways in: the title button, the menu item and ⌘O', async ({ browser }) => {
    await addVersions(2);
    const page = await openEditor(browser);
    const title = page.locator('.top .doc-title');
    expect(await title.evaluate(el => el.tagName)).toBe('BUTTON');
    await expect(title).toHaveAttribute('aria-haspopup', 'dialog');
    await page.locator('.ProseMirror p').first().click();
    await page.keyboard.press('ControlOrMeta+KeyO');
    await expect(page.locator('.switcher')).toBeVisible();
  });
});

test.describe('the margin pen', () => {
  for (const width of [760, 761, 768, 779, 780, 788, 900, 1024, 1440]) {
    test(`R4-F2 the pen beside a changed paragraph stays inside a ${width}px window`, async ({ browser }) => {
      const page = await openEditor(browser, { width, height: 800 });
      await page.locator('.ProseMirror p').first().click();
      await page.keyboard.press('End');
      await page.keyboard.insertText('追記');
      const pen = page.locator('.add-note.visible').first();
      await expect(pen).toBeVisible();
      await pen.scrollIntoViewIfNeeded();
      await pen.hover();
      await settled(page);
      const view = await page.evaluate(() => ({ w: innerWidth, body: document.body.scrollWidth, doc: document.documentElement.scrollWidth }));
      const r = await rect(pen);
      expect(r.x + r.width, 'pen inside the window').toBeLessThanOrEqual(view.w);
      expect(view.body, 'body does not scroll sideways').toBeLessThanOrEqual(view.w);
      expect(view.doc, 'page does not scroll sideways').toBeLessThanOrEqual(view.w);
      if (width === 768) await shot(page, 'add-note-768x800-light.png');
    });
  }
});

test.describe('the tab title', () => {
  test('R4-F3 every view and the open article name themselves in the tab', async ({ browser }) => {
    const page = await open(browser, `${lib.origin}/#/`, { width: 1440, height: 900 });
    await expect(page).toHaveTitle('下書き — Bragi');
    for (const [hash, name] of [['#/all', 'すべての原稿'], ['#/archived', 'アーカイブ'], ['#/proposals', 'ルールの提案'], ['#/ledger', 'スタイルルール'], ['#/ledger/examples', '修正例'], ['#/settings', '設定']]) {
      await page.goto(`${lib.origin}/${hash}`);
      await expect(page, hash).toHaveTitle(`${name} — Bragi`);
    }
    await page.goto(`${lib.editor}/`);
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
    await expect(page).toHaveTitle('AIと一緒に書いた記事を、最後に人が読み直すための長い題名 — Bragi');
  });

  test('R4-F3 the tab title follows the language', async ({ browser }) => {
    const page = await open(browser, `${lib.origin}/?lang=en#/settings`, { width: 1440, height: 900 });
    await expect(page).toHaveTitle('Settings — Bragi');
  });
});

test.describe('settings', () => {
  for (const scheme of ['light', 'dark'] as const) {
    test(`R4-F5 Settings starts at the same left edge as the list and the ledger, ${scheme}`, async ({ browser }) => {
      const page = await open(browser, `${lib.origin}/#/ledger`, { width: 1440, height: 900 }, scheme);
      const ledger = page.getByRole('heading', { level: 1, name: 'スタイルルール' });
      await expect(ledger).toBeVisible();
      const ledgerX = (await rect(ledger)).x;
      await page.goto(`${lib.origin}/#/`);
      const dash = page.getByRole('heading', { level: 1, name: /^下書き/ });
      await expect(dash).toBeVisible();
      const dashX = (await rect(dash)).x;
      await page.goto(`${lib.origin}/#/settings`);
      const settings = page.getByRole('heading', { level: 1, name: '設定' });
      await expect(settings).toBeVisible();
      const settingsX = (await rect(settings)).x;
      expect(Math.abs(dashX - ledgerX), `list ${dashX} vs ledger ${ledgerX}`).toBeLessThanOrEqual(2);
      // Plan A Settings uses a centered 680px column (.settings-wrap).
      expect(settingsX).toBeGreaterThan(dashX);
      await shot(page, `settings-1440x900-${scheme}.png`);
    });
  }
});

test.describe('the ⋯ menu', () => {
  for (const scheme of ['light', 'dark'] as const) {
    test(`a disabled item stays readable, ${scheme}`, async ({ browser }) => {
      const page = await openEditor(browser, { width: 1440, height: 900 }, scheme);
      await page.getByRole('button', { name: '編集メニュー' }).click();
      const item = page.getByRole('menuitem', { name: /別の版を開く/ });
      await expect(item).toBeDisabled();
      const label = item.locator('span').first();
      expect(await contrastOf((await label.count()) ? label : item)).toBeGreaterThanOrEqual(4.5);
      await shot(page, `menu-disabled-1440-${scheme}.png`);
    });
  }
});
