// Wave 10 of the /impeccable pass: the ledger keeps its rule readable on a tablet and filters 種類 from one select, the phone
// toolbar steps aside while a kept block is edited and shows when B or I is on, every phone target is 44px, search can select
// or clear every hit at once and says its count once, the ⋯ menu says why 別の版を開く is off, Source mode always describes its
// field, the masthead title never leaves one letter alone, and the phone link popover closes from its own ×.
import { test, expect, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { openLibrary, addVersion, type Library } from './wave3-fixture.ts';

const QA = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results/wave10');
type Size = { width: number; height: number };
const PHONE = { width: 390, height: 844 };
const SMALL = { width: 375, height: 667 };
type Scheme = 'light' | 'dark';

let lib: Library;
const contexts: BrowserContext[] = [];
test.beforeEach(async () => { lib = await openLibrary(); });
test.afterEach(async () => { for (const c of contexts.splice(0)) await c.close(); await lib.close(); });

const open = async (browser: Browser, url: string, viewport: Size, colorScheme: Scheme = 'light', lang = '') => {
  const phone = viewport.width < 760;
  const context = await browser.newContext({ viewport, locale: lang === 'en' ? 'en-US' : 'ja-JP', colorScheme, hasTouch: phone, isMobile: phone });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(lang ? `${url}${url.includes('?') ? '&' : '?'}lang=${lang}` : url);
  return page;
};
const openEditor = async (browser: Browser, viewport: Size, colorScheme: Scheme = 'light', lang = '') => {
  const page = await open(browser, `${lib.editor}/`, viewport, colorScheme, lang);
  await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
  return page;
};
const settled = async (page: Page) => { for (let i = 0; i < 2; i++) { await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => null)))); await page.waitForTimeout(120); } };
const shot = async (page: Page, name: string) => { await mkdir(QA, { recursive: true }); await settled(page); await page.screenshot({ path: path.join(QA, name) }); };
const rect = async (l: Locator) => (await l.boundingBox())!;
const noOverflow = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
const overlap = (a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }) =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
/** WCAG contrast of an element's text against the backgrounds painted behind it, every opacity on the way applied. */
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
const openMenu = async (page: Page, name = '編集メニュー') => { await page.getByRole('button', { name }).click(); await expect(page.getByRole('menu')).toBeVisible(); };
const openSearch = async (page: Page, name = '編集メニュー', item = '検索・置換') => { await openMenu(page, name); await page.getByRole('menuitem', { name: item }).click(); await expect(page.locator('.search-replace')).toBeVisible(); };
// On a phone the search sheet opens folded; unfold it to reach the fields.
const unfoldSearch = async (page: Page) => { const unfold = page.locator('.search-sheet-peek button[aria-label="検索・置換を展開"], .search-sheet-peek button[aria-label="Expand find and replace"]'); if (await unfold.isVisible()) await unfold.click(); };

test.describe('the ledger on a tablet', () => {
  for (const width of [761, 768, 900, 1000, 1001, 1440]) {
    test(`R9-F1 the rule keeps a readable column and no header collides, ${width}px`, async ({ browser }) => {
      const page = await open(browser, `${lib.origin}/#/ledger`, { width, height: 800 });
      await expect(page.locator('tbody tr')).toHaveCount(15);
      const body = await rect(page.locator('td.ledger-body').first());
      expect(body.width, 'the rule has room to read').toBeGreaterThanOrEqual(200);
      const date = await rect(page.locator('td.cell-date').first());
      expect(overlap(body, date), 'the rule never runs over the date').toBe(0);
      const heads = await page.locator('.decision-table thead th').evaluateAll(ths => ths.filter(th => getComputedStyle(th).display !== 'none').map(th => { const r = th.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, text: th.textContent }; }));
      for (let i = 1; i < heads.length; i++) expect(overlap(heads[i - 1], heads[i]), `${heads[i - 1].text} / ${heads[i].text}`).toBe(0);
      for (const h of heads.filter(x => x.text)) expect(h.width, `${h.text} has its own room`).toBeGreaterThan(24);
      await noOverflow(page);
    });
  }
  for (const [size, scheme] of [[{ width: 768, height: 800 }, 'light'], [{ width: 768, height: 800 }, 'dark'], [{ width: 1440, height: 900 }, 'light'], [PHONE, 'light']] as const) {
    test(`R9-F10 種類 is one labelled select, 範囲 stays a short radiogroup, ${size.width}px ${scheme}`, async ({ browser }) => {
      const page = await open(browser, `${lib.origin}/#/ledger`, size, scheme);
      await expect(page.locator('tbody tr')).toHaveCount(15);
      await expect(page.getByRole('radiogroup', { name: '種類' })).toHaveCount(0);
      const kind = page.getByRole('combobox', { name: '種類' });
      await expect(kind).toBeVisible();
      await expect(kind.locator('option')).toHaveText(['すべて', '言い回し', '構成', '事実', '事実の方針', 'タグの方針']);
      expect((await page.getByRole('radiogroup', { name: '範囲' }).getByRole('radio').all()).length).toBeLessThanOrEqual(4);
      const box = await rect(kind);
      expect(box.height).toBeGreaterThanOrEqual(size.width < 760 ? 44 : 32);
      expect(await contrastOf(kind)).toBeGreaterThanOrEqual(4.5);
      await kind.selectOption({ label: 'タグの方針' });
      await expect(page.locator('tbody tr')).toHaveCount(3);
      await expect(page.locator('tbody tr[data-kind="tag-policy"]')).toHaveCount(3);
      await kind.selectOption('all');
      await expect(page.locator('tbody tr')).toHaveCount(15);
      await noOverflow(page);
      await kind.evaluate(el => (el as HTMLElement).blur());
      await shot(page, `ledger-${size.width}-${scheme}.png`);
    });
  }
  test('R9-F10 at 375px the filter bar fits and both filters reach 44px', async ({ browser }) => {
    const page = await open(browser, `${lib.origin}/#/ledger`, SMALL);
    await expect(page.locator('tbody tr')).toHaveCount(15);
    await expect(page.getByRole('combobox', { name: '種類' })).toBeVisible({ timeout: 3000 });
    const kind = await rect(page.getByRole('combobox', { name: '種類' }));
    expect(kind.height).toBeGreaterThanOrEqual(44);
    expect(kind.x + kind.width).toBeLessThanOrEqual(375);
    await noOverflow(page);
  });
});

test.describe('a kept block on a phone', () => {
  test('R9-F2 the phone toolbar steps aside while the raw text is edited and returns after', async ({ browser }) => {
    const page = await openEditor(browser, PHONE);
    const toolbar = page.locator('.writer-mobile-toolbar');
    await page.locator('.ProseMirror p').first().tap();
    await expect(toolbar).toBeVisible();
    await page.locator('.ProseMirror .protected-edit').first().tap();
    await expect(page.locator('.ProseMirror .protected-text')).toBeFocused();
    await expect(toolbar).toHaveCount(0);
    await page.locator('.ProseMirror .protected-cancel').tap();
    await page.locator('.ProseMirror p').first().tap();
    await expect(toolbar).toBeVisible();
    // Back into the raw text, then straight into the prose.
    await page.locator('.ProseMirror .protected-edit').first().tap();
    await expect(toolbar).toHaveCount(0);
    await page.locator('.ProseMirror p').nth(1).tap();
    await expect(toolbar).toBeVisible();
  });
  for (const size of [PHONE, SMALL]) {
    test(`R9-F3 やめる and 反映する are 44px targets, ${size.width}px`, async ({ browser }) => {
      const page = await openEditor(browser, size);
      await page.locator('.ProseMirror .protected-edit').first().tap();
      for (const name of ['.protected-cancel', '.protected-apply']) {
        const box = await rect(page.locator(`.ProseMirror ${name}`));
        expect(box.width, name).toBeGreaterThanOrEqual(44);
        expect(box.height, name).toBeGreaterThanOrEqual(44);
        expect(box.x + box.width, `${name} inside the screen`).toBeLessThanOrEqual(size.width);
      }
      await noOverflow(page);
      if (size === PHONE) await shot(page, 'protected-edit-390-light.png');
    });
  }
});

test.describe('search and replace', () => {
  for (const [size, lang] of [[{ width: 1440, height: 900 }, ''], [PHONE, ''], [{ width: 1440, height: 900 }, 'en']] as const) {
    test(`R9-F4 one toggle selects or clears every hit, ${size.width}px ${lang || 'ja'}`, async ({ browser }) => {
      const en = lang === 'en';
      const page = await openEditor(browser, size, 'light', lang);
      await openSearch(page, en ? 'Editing menu' : '編集メニュー', en ? 'Find and replace' : '検索・置換');
      await unfoldSearch(page);
      await page.locator('.search-replace input').first().fill('段落');
      const boxes = page.locator('.search-hits input[type="checkbox"]');
      expect(await boxes.count()).toBeGreaterThan(1);
      const none = en ? 'Deselect all' : 'すべて解除', all = en ? 'Select all' : 'すべて選択';
      const toggle = page.getByRole('button', { name: none });
      await expect(toggle).toBeVisible();
      if (size.width < 760) expect((await rect(toggle)).height).toBeGreaterThanOrEqual(44);
      expect(await contrastOf(toggle)).toBeGreaterThanOrEqual(4.5);
      if (!en) await shot(page, `search-bulk-toggle-${size.width}-light.png`);
      await toggle.click();
      for (const box of await boxes.all()) await expect(box).not.toBeChecked();
      await expect(page.locator('.search-replace > footer button').first()).toBeDisabled();
      const back = page.getByRole('button', { name: all });
      await expect(back).toBeVisible();
      await back.click();
      for (const box of await boxes.all()) await expect(box).toBeChecked();
      await expect(page.getByRole('button', { name: none })).toBeVisible();
      await expect(page.locator('.search-replace > footer button').first()).toBeEnabled();
    });
  }
  test('R9-F4 a single hit offers no bulk toggle', async ({ browser }) => {
    const page = await openEditor(browser, { width: 1440, height: 900 });
    await openSearch(page);
    await page.locator('.search-replace input').first().fill('最初の段落');
    await expect(page.locator('.search-hits li')).toHaveCount(1);
    await expect(page.locator('.search-bulk-toggle')).toHaveCount(0);
  });
  test('R9-F9 a hit on a heading line shows no raw #, and a search for # keeps it', async ({ browser }) => {
    const page = await openEditor(browser, { width: 1440, height: 900 });
    await openSearch(page);
    await page.locator('.search-replace input').first().fill('設計');
    await expect(page.locator('.search-context').first()).toHaveText(/^終電の設計/);
    await page.locator('.search-replace input').first().fill('# 終電');
    await expect(page.locator('.search-context mark').first()).toHaveText('# 終電');
  });
  for (const size of [PHONE, SMALL]) {
    test(`R9-F9 on a phone the count is said once, in the peek bar, ${size.width}px`, async ({ browser }) => {
      const page = await openEditor(browser, size);
      await openSearch(page);
      await unfoldSearch(page);
      await page.locator('.search-replace input').first().fill('段落');
      await expect(page.locator('.search-sheet-peek span').first()).toHaveText(/検索・置換 \d+ 件/);
      const visibleCounts = await page.locator('.search-replace').evaluate(el => [...el.querySelectorAll('*')].filter(n => n.childElementCount === 0 && !n.closest('button') && /\d+ 件/.test(n.textContent ?? '') && n.getBoundingClientRect().width > 1 && n.getBoundingClientRect().height > 1).length);
      expect(visibleCounts).toBe(1);
      await expect(page.getByRole('button', { name: 'すべて解除' })).toBeVisible();
      await noOverflow(page);
    });
  }
});

test.describe('the ⋯ menu', () => {
  for (const [scheme, lang] of [['light', ''], ['dark', ''], ['light', 'en']] as const) {
    test(`R9-F5 with one version 別の版を開く is off, says why, and names no shortcut, ${scheme} ${lang || 'ja'}`, async ({ browser }) => {
      const en = lang === 'en';
      const page = await openEditor(browser, { width: 1440, height: 900 }, scheme, lang);
      await openMenu(page, en ? 'Editing menu' : '編集メニュー');
      const item = page.getByRole('menuitem', { name: en ? /Open another version/ : /別の版を開く/ });
      await expect(item).toBeDisabled();
      await expect(item.locator('kbd')).toHaveCount(0);
      await expect(item.locator('.menu-note')).toHaveText(en ? '1 version only' : '1版のみ');
      expect(await contrastOf(item.locator('.menu-label'))).toBeGreaterThanOrEqual(4.5);
      expect(await contrastOf(item.locator('.menu-note'))).toBeGreaterThanOrEqual(4.5);
      expect(await item.evaluate(el => getComputedStyle(el).cursor)).toBe('not-allowed');
      if (!en) await shot(page, `menu-disabled-1440-${scheme}.png`);
    });
  }
  test('R9-F5 with two versions 別の版を開く is on, shows ⌘O and opens the switcher', async ({ browser }) => {
    await addVersion(lib);
    const page = await openEditor(browser, { width: 1440, height: 900 });
    await openMenu(page);
    const item = page.getByRole('menuitem', { name: /別の版を開く/ });
    await expect(item).toBeEnabled();
    await expect(item.locator('kbd')).toHaveText('⌘O');
    await expect(item.locator('.menu-note')).toHaveCount(0);
    await item.click();
    await expect(page.locator('.switcher')).toBeVisible();
  });
});

test.describe('the phone toolbar', () => {
  test('R9-F6 B and I say when they are on', async ({ browser }) => {
    const page = await openEditor(browser, PHONE);
    const toolbar = page.locator('.writer-mobile-toolbar');
    await page.locator('.ProseMirror p').first().tap();
    await page.keyboard.press('End');
    const bold = toolbar.getByRole('button', { name: '太字' });
    const italic = toolbar.getByRole('button', { name: '斜体' });
    await expect(bold).toHaveAttribute('aria-pressed', 'false');
    await expect(italic).toHaveAttribute('aria-pressed', 'false');
    await bold.tap();
    await page.keyboard.insertText('太い言葉');
    await expect(page.locator('.ProseMirror p').first().locator('strong')).toHaveText('太い言葉');
    await page.keyboard.press('ArrowLeft');
    await expect(bold).toHaveAttribute('aria-pressed', 'true');
    const on = await bold.evaluate(el => getComputedStyle(el).backgroundColor);
    const off = await italic.evaluate(el => getComputedStyle(el).backgroundColor);
    expect(on, 'a pressed B has its own ground').not.toBe(off);
    await shot(page, 'mobile-toolbar-bold-390-light.png');
    await page.locator('.ProseMirror p').nth(1).tap();
    await expect(bold).toHaveAttribute('aria-pressed', 'false');
  });
  for (const size of [PHONE, SMALL]) {
    test(`R9-F8 the phone link popover closes from its own 44px ×, ${size.width}px`, async ({ browser }) => {
      const page = await openEditor(browser, size);
      const p = page.locator('.ProseMirror p').first();
      await p.tap();
      await p.evaluate(el => { const r = document.createRange(); r.setStart(el.firstChild!, 0); r.setEnd(el.firstChild!, 4); const s = getSelection()!; s.removeAllRanges(); s.addRange(r); });
      const link = page.locator('.writer-mobile-toolbar').getByRole('button', { name: 'リンク' });
      await expect(link).toBeEnabled();
      await link.tap();
      const popover = page.locator('.writer-link-popover.mobile');
      await expect(popover).toBeVisible();
      const close = popover.getByRole('button', { name: '閉じる' });
      await expect(close).toBeVisible({ timeout: 3000 });
      const box = await rect(close);
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.x + box.width).toBeLessThanOrEqual(size.width);
      await noOverflow(page);
      if (size === PHONE) await shot(page, 'mobile-link-close-390-light.png');
      await close.tap();
      await expect(popover).toHaveCount(0);
    });
  }
});

test.describe('help on a small phone', () => {
  for (const size of [SMALL, PHONE]) {
    test(`R9-B1 the close button keeps its 44px, ${size.width}px`, async ({ browser }) => {
      const page = await openEditor(browser, size);
      await openMenu(page);
      await page.getByRole('menuitem', { name: /使い方とキー操作/ }).click();
      const close = page.locator('.help-close');
      await expect(close).toBeVisible();
      const box = await rect(close);
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
      // Holding its width must not push the title onto a second line.
      const title = page.locator('.help-head h2');
      expect(await title.evaluate(el => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight))), 'the title is one line').toBe(1);
      if (size === SMALL) await shot(page, 'help-375-light.png');
    });
  }
});

test.describe('Source mode', () => {
  test('R9-B2 the field is always described by its hint, and by the error too when the YAML breaks', async ({ browser }) => {
    const page = await openEditor(browser, { width: 1440, height: 900 });
    await openMenu(page);
    await page.getByTestId('source-toggle-menu').click();
    const field = page.getByTestId('source-textarea');
    await expect(field).toBeVisible();
    const hintId = await page.locator('.source-hint').getAttribute('id');
    expect(hintId).toBeTruthy();
    await expect(field).toHaveAttribute('aria-describedby', hintId!);
    await field.evaluate(el => { (el as HTMLTextAreaElement).setSelectionRange(0, 0); });
    await field.focus();
    await page.keyboard.press('Control+Home');
    await page.keyboard.insertText('---\ntitle: [壊れた\n---\n');
    await expect(page.getByTestId('source-error')).toBeVisible();
    const errId = await page.getByTestId('source-error').getAttribute('id');
    const ids = (await field.getAttribute('aria-describedby'))!.split(/\s+/);
    expect(ids).toEqual([errId, hintId]);
  });
});

test.describe('the masthead title', () => {
  // Any title, of any length: a title one letter too long for the first line must not leave that letter alone on the second.
  for (const width of [761, 768, 820, 900, 390]) {
    test(`R9-F7 the title never leaves one letter on a line, ${width}px`, async ({ browser }) => {
      const page = await openEditor(browser, { width, height: 800 });
      const widows = await page.locator('.top .doc-title-text').evaluate(el => {
        const base = 'AIと一緒に書いた記事を、最後に人が読み直すための長い題名とその続きがまだまだ長く続いていく';
        const lines = () => {
          const text = el.firstChild!;
          const bottom = el.getBoundingClientRect().bottom;
          const counts: number[] = [];
          let last = Number.NaN;
          for (let i = 0; i < (text.textContent ?? '').length; i++) {
            const r = document.createRange(); r.setStart(text, i); r.setEnd(text, i + 1);
            const box = r.getBoundingClientRect();
            if (box.top > bottom - 2) break;
            if (Math.round(box.top) !== last) { counts.push(0); last = Math.round(box.top); }
            counts[counts.length - 1] += 1;
          }
          return counts;
        };
        const original = el.textContent;
        const found: string[] = [];
        for (let n = 12; n <= base.length; n++) { el.textContent = base.slice(0, n); const l = lines(); if (l.length > 1 && Math.min(...l) <= 1) found.push(`${n} letters: ${l.join('/')}`); }
        el.textContent = original;
        return found;
      });
      expect(widows).toEqual([]);
      const title = await rect(page.locator('.top .doc-title'));
      for (const sel of ['.top .doc-medium', '.top .mobile-menu-trigger', '.top .finish-primary', '.top .save-state']) {
        const other = page.locator(sel).first();
        if (await other.isVisible()) expect(overlap(title, await rect(other)), sel).toBe(0);
      }
      await noOverflow(page);
      if (width === 768) await shot(page, 'editor-768-light.png');
    });
  }
});
