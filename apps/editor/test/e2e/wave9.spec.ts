// Wave 9 of the /impeccable pass: Source mode keeps exactly one 本文に戻る at every width, the switcher's focused row keeps
// its whole ring under the sticky header, Source mode is centred on wide screens, and a section question suggests a section question.
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { openLibrary, addVersion, type Library } from './wave3-fixture.ts';

const QA = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results/wave9');
type Size = { width: number; height: number };
const PHONE = { width: 390, height: 844 };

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
// Narrow screens reach Source through the ⋯ menu; wider screens through the masthead toggle.
const openSource = async (page: Page) => {
  if (await page.getByTestId('source-toggle').isVisible()) await page.getByTestId('source-toggle').click();
  else { await page.getByRole('button', { name: '編集メニュー' }).click(); await page.getByRole('menuitem', { name: /Markdown/ }).click(); }
  await expect(page.getByTestId('source-textarea')).toBeVisible();
  await settled(page);
};

test.describe('the way back from Source', () => {
  for (const width of [390, 760, 761, 768, 900, 901, 1024, 1440]) {
    test(`R8-F1 exactly one 本文に戻る is visible, ${width}px`, async ({ browser }) => {
      const page = await openEditor(browser, { width, height: 800 });
      await openSource(page);
      const back = page.getByRole('button', { name: '本文に戻る' });
      const visible = await back.evaluateAll(els => els.filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; }).length);
      expect(visible).toBe(1);
      await back.filter({ visible: true }).click();
      await expect(page.getByTestId('source-view')).toHaveCount(0);
    });
  }
  test('R8-F1 screenshot, 768×800', async ({ browser }) => {
    const page = await openEditor(browser, { width: 768, height: 800 });
    await openSource(page);
    await shot(page, 'source-768-light.png');
  });
});

test.describe('the version switcher', () => {
  for (const size of [{ width: 1440, height: 900 }, { width: 1024, height: 768 }, PHONE]) {
    test(`R8-F2 the focused first row keeps its whole ring under the header, ${size.width}×${size.height}`, async ({ browser }) => {
      await addVersion(lib);
      const page = await openEditor(browser, size);
      await page.locator('button.doc-title').click();
      const first = page.locator('.switcher > button').first();
      await expect(first).toBeFocused();
      // Arrowing down and back up lands on the first row with its keyboard ring showing.
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('ArrowUp');
      await expect(first).toBeFocused();
      expect(await first.evaluate(el => el.matches(':focus-visible'))).toBe(true);
      await settled(page);
      const g = await first.evaluate(el => {
        const s = getComputedStyle(el);
        const head = document.querySelector('.switcher-head')!.getBoundingClientRect();
        const r = el.getBoundingClientRect();
        return { offset: s.outlineOffset, style: s.outlineStyle, ringTop: r.top - parseFloat(s.outlineWidth) - parseFloat(s.outlineOffset), headBottom: head.bottom };
      });
      expect(g.offset).toBe('-2px');
      expect(g.style).not.toBe('none');
      expect(g.ringTop, 'the ring starts below the sticky header').toBeGreaterThanOrEqual(g.headBottom);
      if (size.width === 1440) await shot(page, 'switcher-focus-1440-light.png');
      if (size.width === 390) await shot(page, 'switcher-focus-390-light.png');
    });
  }
});

test.describe('Source mode is centred', () => {
  const cases = [[{ width: 1440, height: 900 }, 'light'], [{ width: 1440, height: 900 }, 'dark'], [{ width: 1280, height: 900 }, 'light'], [{ width: 1200, height: 900 }, 'light'], [{ width: 1024, height: 768 }, 'light'], [{ width: 768, height: 800 }, 'light'], [PHONE, 'light']] as const;
  for (const [size, scheme] of cases) {
    test(`R8-B1 the Source column sits evenly between the edges, ${size.width}×${size.height} ${scheme}`, async ({ browser }) => {
      const page = await openEditor(browser, size, scheme);
      await openSource(page);
      const g = await page.getByTestId('source-view').evaluate(el => { const r = el.getBoundingClientRect(); return { left: r.left, right: window.innerWidth - r.right }; });
      expect(Math.abs(g.left - g.right), `left ${g.left} vs right ${g.right}`).toBeLessThanOrEqual(1);
      if (size.width === 1440) await shot(page, `source-1440-${scheme}.png`);
    });
  }
});

test.describe('asking about a section', () => {
  for (const size of [{ width: 1440, height: 900 }, PHONE]) {
    test(`R8-F3 the question field suggests a section question, ${size.width}×${size.height}`, async ({ browser }) => {
      const page = await openEditor(browser, size);
      await page.locator('.ProseMirror h2').first().click();
      await page.keyboard.press('End');
      await page.locator('.section-pill.is-start .section-ask-trigger').click();
      const card = page.getByRole('dialog', { name: /尋ねる/ });
      await expect(card.getByTestId('ask-scope')).toHaveText(/^節/);
      await expect(card.locator('input')).toHaveAttribute('placeholder', 'この節の流れや主張は伝わる？');
      if (size === PHONE) await shot(page, 'ask-section-390-light.png');
    });
  }
});
