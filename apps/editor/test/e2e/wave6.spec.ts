// Wave 6 of the /impeccable pass: the switcher's × sits at the right edge on every screen, a section's pill holds its own 44px
// buttons on a phone without spilling onto the heading, a broken pattern marks its field, the delete cue never breaks mid-word,
// and Settings starts at the same height as every other view.
import { test, expect, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { openLibrary, addVersion, type Library } from './wave3-fixture.ts';

const QA = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results/wave6');
type Size = { width: number; height: number };
const PHONE = { width: 390, height: 844 };

let lib: Library;
const contexts: BrowserContext[] = [];
test.beforeEach(async () => { lib = await openLibrary(); });
test.afterEach(async () => { for (const c of contexts.splice(0)) await c.close(); await lib.close(); });

const open = async (browser: Browser, url: string, viewport: Size, colorScheme: 'light' | 'dark' = 'light') => {
  const context = await browser.newContext({ viewport, locale: 'ja-JP', colorScheme, hasTouch: viewport.width <= 390 });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(url);
  return page;
};
const openEditor = async (browser: Browser, viewport: Size = { width: 1440, height: 900 }, colorScheme: 'light' | 'dark' = 'light') => {
  const page = await open(browser, `${lib.editor}/`, viewport, colorScheme);
  await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
  return page;
};
const settled = async (page: Page) => { for (let i = 0; i < 2; i++) { await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => null)))); await page.waitForTimeout(120); } };
const shot = async (page: Page, name: string) => { await mkdir(QA, { recursive: true }); await settled(page); await page.screenshot({ path: path.join(QA, name) }); };
const rect = async (l: Locator) => (await l.boundingBox())!;
const menu = async (page: Page, item: string) => {
  await page.getByRole('button', { name: '編集メニュー' }).click();
  await page.getByRole('menuitem', { name: item, exact: true }).click();
};
/** The resolved value of a colour token, as the browser computes it. */
const token = (l: Locator, name: string) => l.evaluate((el, name) => { const probe = document.createElement('span'); probe.style.color = `var(${name})`; el.parentElement!.append(probe); const c = getComputedStyle(probe).color; probe.remove(); return c; }, name);

test.describe('the version switcher', () => {
  for (const size of [{ width: 1440, height: 900 }, { width: 1024, height: 768 }, PHONE]) {
    test(`R5-F1 the × sits at the right edge of the header, ${size.width}×${size.height}`, async ({ browser }) => {
      await addVersion(lib);
      const page = await openEditor(browser, size);
      await page.locator('button.doc-title').click();
      const head = page.locator('.switcher-head');
      await expect(head).toBeVisible();
      await settled(page);
      const [h, close, title] = [await rect(head), await rect(head.locator('.switcher-close')), await rect(head.locator('h2'))];
      expect(h.x + h.width - (close.x + close.width), 'the × is flush with the header\'s right edge').toBeLessThanOrEqual(2);
      expect(close.x, 'the × sits right of the title').toBeGreaterThan(title.x + title.width);
      if (size.width === 390) await shot(page, 'switcher-390x844-light.png');
    });
  }
});

test.describe('the section pill', () => {
  const overlap = (a: DOMRectLike, b: DOMRectLike) => Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  type DOMRectLike = { left: number; right: number; top: number; bottom: number; width: number; height: number };
  /** The open pill, its buttons, the heading's lines of text and the drawer's toggle, all read in one frame. */
  const geometry = (page: Page, heading: string) => page.evaluate(heading => {
    const box = (r: DOMRect) => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height });
    const pill = document.querySelector('.section-pill.is-start')!;
    const range = document.createRange(); range.selectNodeContents(document.querySelector(heading)!);
    return { pill: box(pill.getBoundingClientRect()), buttons: [...pill.querySelectorAll('button')].map(b => box(b.getBoundingClientRect())), lines: [...range.getClientRects()].filter(r => r.width && r.height).map(box), fm: box(document.querySelector('.fm-toggle')!.getBoundingClientRect()) };
  }, heading);
  const SIZES = [PHONE, { width: 768, height: 800 }, { width: 1024, height: 768 }, { width: 1440, height: 900 }];
  for (const size of SIZES) {
    test(`R5-F2 the pill holds its buttons and stays off the heading and the drawer, ${size.width}×${size.height}`, async ({ browser }) => {
      const page = await openEditor(browser, size);
      await expect(page.locator('.fm')).not.toHaveClass(/is-loading/);
      for (const heading of ['.ProseMirror h1', '.ProseMirror h2', '.ProseMirror h3']) {
        await page.locator(heading).first().click();
        await page.keyboard.press('End');
        const pill = page.locator('.section-pill.is-start');
        await expect(pill).toBeVisible();
        await settled(page);
        // Pressed, hovered or focused, a button's fill must stay inside the pill.
        for (const state of ['rest', 'focus'] as const) {
          if (state === 'focus') { await pill.locator('.section-ask-trigger').focus(); await settled(page); }
          const g = await geometry(page, heading);
          for (const [i, b] of g.buttons.entries()) {
            const where = `${size.width} ${heading} button ${i} ${state}`;
            expect(b.top, `${where} top inside the pill`).toBeGreaterThanOrEqual(g.pill.top - 0.5);
            expect(b.bottom, `${where} bottom inside the pill`).toBeLessThanOrEqual(g.pill.bottom + 0.5);
            if (size.width <= 390) { expect(b.height, `${where} height`).toBeGreaterThanOrEqual(44 - 0.5); expect(b.width, `${where} width`).toBeGreaterThanOrEqual(44 - 0.5); }
            for (const line of g.lines) expect(overlap(b, line), `${where} off the heading's text`).toBe(0);
          }
          for (const line of g.lines) expect(overlap(g.pill, line), `${size.width} ${heading} pill off the heading's text`).toBe(0);
          if (heading.endsWith('h1')) expect(overlap(g.pill, g.fm), `${size.width} pill off the drawer's toggle`).toBe(0);
        }
        if (size.width === 390 && heading.endsWith('h2')) {
          await pill.locator('.section-ask-trigger').hover();
          await expect(pill).toBeInViewport({ ratio: 1 });
          await shot(page, 'section-pill-390x844-light-focus.png');
        }
      }
    });
  }

  test('R5-F2 a phone\'s pill, focused, in the dark', async ({ browser }) => {
    const page = await openEditor(browser, PHONE, 'dark');
    await page.locator('.ProseMirror h2').first().click();
    await page.keyboard.press('End');
    const pill = page.locator('.section-pill.is-start');
    await pill.scrollIntoViewIfNeeded();
    await pill.locator('.section-ask-trigger').hover();
    await pill.locator('.section-ask-trigger').focus();
    await expect(pill).toBeInViewport({ ratio: 1 });
    const [p, b] = [await rect(pill), await rect(pill.locator('.section-ask-trigger'))];
    expect(b.y).toBeGreaterThanOrEqual(p.y - 0.5);
    expect(b.y + b.height).toBeLessThanOrEqual(p.y + p.height + 0.5);
    await shot(page, 'section-pill-390x844-dark-focus.png');
  });
});

test.describe('search and replace', () => {
  for (const scheme of ['light', 'dark'] as const) {
    test(`R5-F3 a broken pattern marks the field invalid, names the sentence that says why, and draws it in danger, ${scheme}`, async ({ browser }) => {
      const page = await openEditor(browser, { width: 1440, height: 900 }, scheme);
      await page.keyboard.press('ControlOrMeta+Shift+KeyH');
      const sheet = page.locator('.search-replace');
      const field = sheet.getByLabel('検索語', { exact: true });
      await sheet.getByRole('checkbox', { name: '正規表現' }).check();
      await field.fill('(');
      const error = sheet.locator('.search-error[role="alert"]');
      await expect(error).toBeVisible();
      await expect(field).toHaveAttribute('aria-invalid', 'true');
      const id = await error.getAttribute('id');
      expect(id).toBeTruthy();
      await expect(field).toHaveAttribute('aria-describedby', id!);
      await expect(field).toHaveAccessibleDescription(/正規表現の形が正しくありません/);
      await page.mouse.move(0, 0);
      await settled(page);
      const danger = await token(field, '--danger');
      expect(await field.evaluate(el => getComputedStyle(el).borderTopColor)).toBe(danger);
      await field.focus();
      await settled(page);
      expect(await field.evaluate(el => getComputedStyle(el).borderTopColor), 'focused, the border stays danger').toBe(danger);
      expect(await field.evaluate(el => getComputedStyle(el).outlineColor), 'focused, the ring is danger').toBe(danger);
      await shot(page, `search-regex-error-1440x900-${scheme}.png`);
      await field.fill('時刻');
      await expect(error).toHaveCount(0);
      await expect(field).not.toHaveAttribute('aria-invalid', /.*/);
      await expect(field).not.toHaveAttribute('aria-describedby', /.*/);
    });
  }

  test('R5-F4 （削除） stays on one line on a phone', async ({ browser }) => {
    const page = await openEditor(browser, PHONE);
    await menu(page, '検索・置換');
    const sheet = page.locator('.search-replace');
    await sheet.getByLabel('検索語', { exact: true }).fill('段落です');
    const cues = sheet.locator('.search-delete-cue');
    await expect(cues.first()).toHaveText('（削除）');
    for (let i = 0; i < await cues.count(); i++) {
      const cue = cues.nth(i);
      expect(await cue.evaluate(el => getComputedStyle(el).whiteSpace)).toBe('nowrap');
      expect(await cue.evaluate(el => el.getClientRects().length), `cue ${i} on one line`).toBe(1);
    }
    await shot(page, 'search-delete-390x844-light.png');
  });
});

test.describe('settings', () => {
  test('R5-F5 Settings\' heading starts at the same height as the list, the proposals and the ledger', async ({ browser }) => {
    const page = await open(browser, `${lib.origin}/#/settings`, { width: 1440, height: 900 });
    const top = async (hash: string, name: string | RegExp) => {
      await page.goto(`${lib.origin}/${hash}`);
      const h1 = page.getByRole('heading', { level: 1, name });
      await expect(h1).toBeVisible();
      await settled(page);
      return (await rect(h1)).y;
    };
    const listY = await top('#/', /^下書き/);
    await shot(page, 'settings-1440x900-light.png');
    for (const [hash, name] of [['#/proposals', /ルールの提案/], ['#/ledger', 'スタイルルール']] as const) {
      const other = await top(hash, name);
      expect(Math.abs(listY - other), `list ${listY} vs ${hash} ${other}`).toBeLessThanOrEqual(4);
    }
    const settingsY = await top('#/settings', '設定');
    expect(Math.abs(settingsY - listY), `settings ${settingsY} vs list ${listY}`).toBeLessThanOrEqual(1);
  });
});
