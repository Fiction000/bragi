// Wave 8 of the /impeccable pass, from Markdown Source mode: the protected-block strip does not claim locked blocks while the
// raw text is open, the phone's Source buttons are 44px targets, the Source column is framed evenly on a phone, a front matter
// error is the textarea's description, and asking about the whole article suggests a whole-article question.
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { openLibrary, ARTICLE, type Library } from './wave3-fixture.ts';

const QA = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results/wave8');
type Size = { width: number; height: number };
const PHONE = { width: 390, height: 844 };
const TABLET = { width: 768, height: 800 };
const LAPTOP = { width: 1024, height: 768 };
const DESKTOP = { width: 1440, height: 900 };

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
// Phones reach Source through the ⋯ menu; wider screens through the masthead toggle.
const openSource = async (page: Page) => {
  if (await page.getByTestId('source-toggle').isVisible()) await page.getByTestId('source-toggle').click();
  else { await page.getByRole('button', { name: '編集メニュー' }).click(); await page.getByRole('menuitem', { name: /Markdown/ }).click(); }
  await expect(page.getByTestId('source-textarea')).toBeVisible();
  await settled(page);
};
const leaveSource = async (page: Page) => {
  await page.getByRole('button', { name: '本文に戻る' }).first().click();
  await expect(page.getByTestId('source-view')).toHaveCount(0);
};

test.describe('the protected-block strip', () => {
  for (const size of [PHONE, LAPTOP]) {
    test(`R7-F1 hides while Source is open and returns after, ${size.width}×${size.height}`, async ({ browser }) => {
      const page = await openEditor(browser, size);
      await expect(page.locator('.protected-strip')).toBeVisible();
      await openSource(page);
      await expect(page.locator('.protected-strip')).toHaveCount(0);
      await leaveSource(page);
      await expect(page.locator('.protected-strip')).toBeVisible();
    });
  }
});

test.describe('Source mode on a phone', () => {
  test('R7-F2 the Source buttons are 44px targets', async ({ browser }) => {
    const page = await openEditor(browser, PHONE);
    await openSource(page);
    // A change offers 元に戻す beside 本文に戻る.
    await page.getByTestId('source-textarea').fill(`${ARTICLE}\n追記です。\n`);
    await expect(page.locator('.source-revert')).toBeVisible();
    const boxes = await page.locator('.source-view button').evaluateAll(els => els.filter(el => (el as HTMLElement).offsetParent).map(el => { const r = el.getBoundingClientRect(); return { name: el.textContent, width: r.width, height: r.height }; }));
    expect(boxes.map(b => b.name)).toEqual(expect.arrayContaining(['本文に戻る']));
    expect(boxes.length).toBeGreaterThanOrEqual(2);
    for (const b of boxes) {
      expect(b.width, `${b.name} width`).toBeGreaterThanOrEqual(44);
      expect(b.height, `${b.name} height`).toBeGreaterThanOrEqual(44);
    }
  });

  for (const [size, scheme] of [[PHONE, 'light'], [PHONE, 'dark'], [TABLET, 'light']] as const) {
    test(`R7-F3 the Source column is framed evenly, ${size.width}×${size.height} ${scheme}`, async ({ browser }) => {
      const page = await openEditor(browser, size, scheme);
      await openSource(page);
      const g = await page.getByTestId('source-view').evaluate(el => { const r = el.getBoundingClientRect(); return { left: r.left, right: window.innerWidth - r.right, scroll: document.documentElement.scrollWidth, inner: window.innerWidth }; });
      expect(Math.abs(g.left - g.right), `left ${g.left} vs right ${g.right}`).toBeLessThanOrEqual(1);
      expect(g.scroll, 'no sideways scroll').toBeLessThanOrEqual(g.inner);
      await shot(page, `source-${size.width}-${scheme}.png`);
    });
  }
});

test('R7-F4 a front matter error describes the Source textarea until it is fixed', async ({ browser }) => {
  const page = await openEditor(browser, DESKTOP);
  await openSource(page);
  const textarea = page.getByTestId('source-textarea');
  await textarea.fill(`---\ntitle: [\n---\n\n${ARTICLE}`);
  const error = page.locator('.source-error[role="alert"]');
  await expect(error).toBeVisible();
  await expect(textarea).toHaveAttribute('aria-invalid', 'true');
  const id = await error.getAttribute('id');
  expect(id, 'the error has an id').toBeTruthy();
  // Since wave 10 (R9-B2) the hint always describes the field; the error comes first while it lasts.
  const hint = await page.locator('.source-hint').getAttribute('id');
  await expect(textarea).toHaveAttribute('aria-describedby', `${id} ${hint}`);
  await expect(textarea).toHaveAccessibleDescription(new RegExp(`^${(await error.innerText()).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  await shot(page, 'source-error-1440-light.png');
  await textarea.fill(`---\ntitle: 終電\n---\n\n${ARTICLE}`);
  await expect(error).toHaveCount(0);
  await expect(textarea).not.toHaveAttribute('aria-invalid', /.*/);
  await expect(textarea).toHaveAttribute('aria-describedby', hint!);
});

test.describe('asking about the whole article', () => {
  for (const size of [DESKTOP, PHONE]) {
    test(`R7-F5 the question field suggests a whole-article question, ${size.width}×${size.height}`, async ({ browser }) => {
      const page = await openEditor(browser, size);
      await page.getByRole('button', { name: '編集メニュー' }).click();
      await page.getByRole('menuitem', { name: 'この記事について尋ねる' }).click();
      const card = page.getByRole('dialog', { name: /尋ねる/ });
      await expect(card.getByTestId('ask-scope')).toHaveText('記事全体');
      await expect(card.locator('input')).toHaveAttribute('placeholder', '全体の流れで引っかかる点は？');
      if (size === PHONE) await shot(page, 'ask-article-390-light.png');
    });
  }
});
