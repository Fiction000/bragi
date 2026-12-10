// Wave 7 of the /impeccable pass, from tapping through the editor on a phone: the writing toolbar and the ask sheet sit on the
// bottom edge of the screen, the toolbar fits a 375px phone with every button whole, a broken search pattern reads as a small
// note with no empty list under it, a wrapped heading's pill stays off the heading's first line, and the ask sheet's controls
// are 44px targets.
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openLibrary, ARTICLE, type Library } from './wave3-fixture.ts';

const QA = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results/wave7');
type Size = { width: number; height: number };
const PHONE = { width: 390, height: 844 };
const SMALL_PHONE = { width: 375, height: 812 };
const WRAPPED = 'ペルソナを付けると正答率は下がった';
const THREE_LINES = '順位と比べると、全体では順位が強いが、節ごとに見ると逆になる場面もあった';

let lib: Library;
const contexts: BrowserContext[] = [];
test.beforeEach(async () => { lib = await openLibrary(); });
test.afterEach(async () => { for (const c of contexts.splice(0)) await c.close(); await lib.close(); });

const openEditor = async (browser: Browser, viewport: Size, colorScheme: 'light' | 'dark' = 'light') => {
  const phone = viewport.width < 760;
  const context = await browser.newContext({ viewport, locale: 'ja-JP', colorScheme, hasTouch: phone, isMobile: phone });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`${lib.editor}/`);
  await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
  return page;
};
const settled = async (page: Page) => { for (let i = 0; i < 2; i++) { await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => null)))); await page.waitForTimeout(120); } };
const shot = async (page: Page, name: string) => { await mkdir(QA, { recursive: true }); await settled(page); await page.screenshot({ path: path.join(QA, name) }); };
const toolbar = (page: Page) => page.getByRole('toolbar', { name: '編集' });
const openAskSheet = async (page: Page) => {
  await page.locator('.ProseMirror p').first().tap();
  await expect(toolbar(page)).toBeVisible();
  await toolbar(page).getByRole('button', { name: '尋ねる' }).tap();
  const sheet = page.locator('.ask-card.is-sheet');
  await expect(sheet).toBeVisible();
  await settled(page);
  return sheet;
};

test.describe('the bottom edge on a phone', () => {
  test('R6-F1 the writing toolbar sits on the bottom edge of the screen', async ({ browser }) => {
    const page = await openEditor(browser, PHONE);
    await page.locator('.ProseMirror p').first().tap();
    await expect(toolbar(page)).toBeVisible();
    await settled(page);
    const { bottom, inner } = await toolbar(page).evaluate(el => ({ bottom: el.getBoundingClientRect().bottom, inner: window.innerHeight }));
    expect(inner - bottom, 'no gap under the toolbar').toBe(0);
  });

  test('R6-F1 the ask sheet sits on the bottom edge of the screen', async ({ browser }) => {
    const page = await openEditor(browser, PHONE);
    const sheet = await openAskSheet(page);
    const { bottom, inner } = await sheet.evaluate(el => ({ bottom: el.getBoundingClientRect().bottom, inner: window.innerHeight }));
    expect(inner - bottom, 'no gap under the sheet').toBe(0);
  });
});

test.describe('the writing toolbar', () => {
  for (const [size, scheme] of [[PHONE, 'light'], [PHONE, 'dark'], [SMALL_PHONE, 'light']] as const) {
    test(`R6-F2 every button is whole and a 44px target, ${size.width}×${size.height} ${scheme}`, async ({ browser }) => {
      const page = await openEditor(browser, size, scheme);
      await page.locator('.ProseMirror p').first().tap();
      await expect(toolbar(page)).toBeVisible();
      await settled(page);
      const g = await toolbar(page).evaluate(bar => ({ scroll: bar.scrollWidth, client: bar.clientWidth, inner: window.innerWidth, bar: (() => { const r = bar.getBoundingClientRect(); return { left: r.left, right: r.right }; })(), buttons: [...bar.querySelectorAll('button')].map(b => { const r = b.getBoundingClientRect(); return { name: b.getAttribute('aria-label'), left: r.left, right: r.right, width: r.width, height: r.height }; }) }));
      expect(g.scroll, 'nothing scrolls inside the bar').toBeLessThanOrEqual(g.client);
      expect(g.bar.right).toBeLessThanOrEqual(g.inner);
      expect(g.buttons.length).toBeLessThanOrEqual(7);
      expect(g.buttons.at(-1)!.name, 'the keyboard button is last').toBe('キーボードを閉じる');
      for (const b of g.buttons) {
        expect(b.left, `${b.name} left`).toBeGreaterThanOrEqual(0);
        expect(b.right, `${b.name} right`).toBeLessThanOrEqual(g.inner);
        expect(b.width, `${b.name} width`).toBeGreaterThanOrEqual(44);
        expect(b.height, `${b.name} height`).toBeGreaterThanOrEqual(44);
      }
      await shot(page, `mobile-toolbar-${size.width}-${scheme}.png`);
    });
  }

  test('R6-F2 headings and lists stay one tap away in the insert sheet', async ({ browser }) => {
    const page = await openEditor(browser, PHONE);
    await page.locator('.ProseMirror p').first().tap();
    await toolbar(page).getByRole('button', { name: '挿入' }).tap();
    const menu = page.getByRole('menu', { name: '挿入' });
    await expect(menu.getByRole('menuitem', { name: '見出し' })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: '箇条書き' })).toBeVisible();
  });
});

test.describe('search and replace', () => {
  for (const scheme of ['light', 'dark'] as const) {
    test(`R6-F3 a broken pattern reads as a small note with no empty list under it, ${scheme}`, async ({ browser }) => {
      const page = await openEditor(browser, { width: 1440, height: 900 }, scheme);
      await page.keyboard.press('ControlOrMeta+Shift+KeyH');
      const sheet = page.locator('.search-replace');
      await sheet.getByRole('checkbox', { name: '正規表現' }).check();
      await sheet.getByLabel('検索語', { exact: true }).fill('(');
      const error = sheet.locator('.search-error');
      await expect(error).toBeVisible();
      expect(await error.evaluate(el => getComputedStyle(el).fontSize)).toBe('12px');
      const hits = sheet.locator('ol.search-hits');
      expect(await hits.evaluate(el => el.getBoundingClientRect().height), 'the empty list takes no room').toBe(0);
      await page.mouse.move(0, 0);
      await shot(page, `search-regex-error-1440-${scheme}.png`);
    });
  }
});

test.describe('a wrapped heading on a phone', () => {
  for (const [text, scheme] of [[WRAPPED, 'light'], [WRAPPED, 'dark'], [THREE_LINES, 'light']] as const) {
    test(`R6-B1 the pill stays off every line of a wrapped heading and off the paragraph before, ${text.length} characters ${scheme}`, async ({ browser }) => {
      await writeFile(path.join(lib.tmp, 'drafts/editing-sample/editor-run/05_final/e.md'), ARTICLE.replace('## 時刻表の読み方', `## ${text}`));
      const page = await openEditor(browser, PHONE, scheme);
      const heading = page.locator('.ProseMirror h2', { hasText: text });
      await heading.click();
      await page.keyboard.press('End');
      const pill = page.locator('.section-pill.is-start');
      await expect(pill).toBeVisible();
      await settled(page);
      const g = await heading.evaluate(h => {
        const box = (r: DOMRect) => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
        const range = document.createRange(); range.selectNodeContents(h);
        const pill = document.querySelector('.section-pill.is-start')!;
        return { place: pill.getAttribute('data-place'), pill: box(pill.getBoundingClientRect()), buttons: [...pill.querySelectorAll('button')].map(b => box(b.getBoundingClientRect())), lines: [...range.getClientRects()].filter(r => r.width && r.height).map(box), before: box(h.previousElementSibling!.getBoundingClientRect()) };
      });
      expect(g.lines.length, 'the fixture heading wraps').toBeGreaterThan(1);
      expect(g.place).toBe('above');
      const overlap = (a: typeof g.pill, b: typeof g.pill) => Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
      for (const [i, line] of g.lines.entries()) expect(overlap(g.pill, line), `pill off line ${i}`).toBe(0);
      expect(overlap(g.pill, g.before), 'pill off the paragraph before').toBe(0);
      for (const b of g.buttons) { expect(b.right - b.left).toBeGreaterThanOrEqual(44 - 0.5); expect(b.bottom - b.top).toBeGreaterThanOrEqual(44 - 0.5); }
      if (text === WRAPPED) { await heading.evaluate(h => h.scrollIntoView({ block: 'center' })); await shot(page, `h2-wrapped-pill-390-${scheme}.png`); }
      else expect(new Set(g.lines.map(l => Math.round(l.top))).size, 'the fixture heading takes three lines').toBeGreaterThanOrEqual(3);
    });
  }
});

test.describe('the ask sheet', () => {
  for (const scheme of ['light', 'dark'] as const) {
    test(`R6-B4 every control in the sheet is a 44px target, ${scheme}`, async ({ browser }) => {
      const page = await openEditor(browser, PHONE, scheme);
      const sheet = await openAskSheet(page);
      await sheet.locator('.ask-input input').fill('この段落の主張は伝わる？');
      const g = await sheet.evaluate(el => ({ inner: window.innerWidth, sheet: el.getBoundingClientRect().right, controls: [...el.querySelectorAll('button, input')].filter(c => (c as HTMLElement).offsetParent !== null).map(c => { const r = c.getBoundingClientRect(); return { name: c.className || c.tagName, right: r.right, width: r.width, height: r.height }; }) }));
      expect(g.controls.length).toBeGreaterThanOrEqual(4);
      expect(g.sheet).toBeLessThanOrEqual(g.inner);
      for (const c of g.controls) {
        expect(c.width, `${c.name} width`).toBeGreaterThanOrEqual(44);
        expect(c.height, `${c.name} height`).toBeGreaterThanOrEqual(44);
        expect(c.right, `${c.name} inside`).toBeLessThanOrEqual(g.inner);
      }
      await shot(page, `ask-sheet-390-${scheme}.png`);
    });
  }
});
