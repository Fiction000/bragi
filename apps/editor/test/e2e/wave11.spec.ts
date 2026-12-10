// Wave 11 of the /impeccable pass: B and I say they are on the moment they are tapped at a bare caret, the desktop toolbar shows
// a pressed B, a bad link address is reported inside its popover and on its field, ＋ closes the insert sheet it opened, the phone
// link popover gives its field a full row, a kept block's raw text opens tall enough to read, search on a 375×667 phone keeps
// its hits in sight, the empty ask card closes one way, and the ledger searches show their / key.
import { test, expect, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openLibrary, ARTICLE, type Library } from './wave3-fixture.ts';

const QA = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results/wave11');
type Size = { width: number; height: number };
type Scheme = 'light' | 'dark';
const PHONE = { width: 390, height: 844 };
const SMALL = { width: 375, height: 667 };
const DESKTOP = { width: 1440, height: 900 };
const LONG_NOTE = `<!-- 編集メモ：${'この段落は取材先の確認が済むまで言い回しを変えないでください。'.repeat(14)} -->`;
const CODE = ['```js', `const timetable = ${JSON.stringify(Array.from({ length: 12 }, (_, i) => `${String(i + 5).padStart(2, '0')}:00 発の終電を確かめる`))};`, '```'].join('\n');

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
const inside = (inner: { x: number; y: number; width: number; height: number }, outer: { x: number; y: number; width: number; height: number }) =>
  inner.x >= outer.x - 0.5 && inner.y >= outer.y - 0.5 && inner.x + inner.width <= outer.x + outer.width + 0.5 && inner.y + inner.height <= outer.y + outer.height + 0.5;
/** WCAG contrast of an element's text against the backgrounds painted behind it, every opacity on the way applied. */
const contrastOf = async (l: Locator) => { await settled(l.page()); return l.evaluate(el => {
  const parse = (c: string) => { const m = c.match(/[\d.]+/g)!.map(Number); const k = c.startsWith('color(') ? 255 : 1; return { r: m[0] * k, g: m[1] * k, b: m[2] * k, a: m[3] ?? 1 }; };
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
const phoneBar = (page: Page) => page.locator('.writer-mobile-toolbar');
/** Selects the first `n` characters of the first paragraph, as a drag would. */
const selectStart = async (page: Page, n = 4) => page.locator('.ProseMirror p').first().evaluate((el, end) => { const r = document.createRange(); r.setStart(el.firstChild!, 0); r.setEnd(el.firstChild!, end); const s = getSelection()!; s.removeAllRanges(); s.addRange(r); }, n);
const openSearch = async (page: Page) => {
  await page.getByRole('button', { name: '編集メニュー' }).click();
  await page.getByRole('menuitem', { name: '検索・置換' }).click();
  await expect(page.locator('.search-replace')).toBeVisible();
  const unfold = page.locator('.search-sheet-peek button[aria-label="検索・置換を展開"]');
  if (await unfold.isVisible()) await unfold.click();
};

test.describe('B and I at a bare caret on a phone', () => {
  for (const scheme of ['light', 'dark'] as const) {
    test(`R10-F1 tapping B or I says it is on before a letter is typed, ${scheme}`, async ({ browser }) => {
      const page = await openEditor(browser, PHONE, scheme);
      await page.locator('.ProseMirror p').first().tap();
      await page.keyboard.press('End');
      const bold = phoneBar(page).getByRole('button', { name: '太字' });
      const italic = phoneBar(page).getByRole('button', { name: '斜体' });
      await expect(bold).toHaveAttribute('aria-pressed', 'false');
      const offGround = await bold.evaluate(el => getComputedStyle(el).backgroundColor);
      await bold.tap();
      await expect(bold).toHaveAttribute('aria-pressed', 'true');
      expect(await bold.evaluate(el => getComputedStyle(el).backgroundColor), 'a pressed B has its own ground').not.toBe(offGround);
      await italic.tap();
      await expect(italic).toHaveAttribute('aria-pressed', 'true');
      await shot(page, `mobile-bi-collapsed-390-${scheme}.png`);
      await bold.tap();
      await expect(bold).toHaveAttribute('aria-pressed', 'false');
      await italic.tap();
      await expect(italic).toHaveAttribute('aria-pressed', 'false');
      // Nothing was typed, so nothing changed in the text.
      await expect(page.locator('.ProseMirror p').first().locator('strong, em')).toHaveCount(0);
    });
  }
});

test.describe('the desktop selection toolbar', () => {
  for (const scheme of ['light', 'dark'] as const) {
    test(`R10-F2 a pressed B looks pressed, ${scheme}`, async ({ browser }) => {
      const page = await openEditor(browser, DESKTOP, scheme);
      await page.locator('.ProseMirror p').first().click();
      await selectStart(page, 6);
      const tools = page.getByRole('toolbar', { name: '書式' });
      await expect(tools).toBeVisible();
      const bold = tools.getByRole('button', { name: '太字' });
      const italic = tools.getByRole('button', { name: '斜体' });
      await bold.click();
      await expect(bold).toHaveAttribute('aria-pressed', 'true');
      await expect(italic).toHaveAttribute('aria-pressed', 'false');
      const look = (l: Locator) => l.evaluate(el => { const s = getComputedStyle(el); return { bg: s.backgroundColor, shadow: s.boxShadow, weight: s.fontWeight }; });
      const on = await look(bold), off = await look(italic);
      expect(on.bg, 'its own ground').not.toBe(off.bg);
      expect(on.shadow, 'a brass rule under it').not.toBe('none');
      expect(off.shadow).toBe('none');
      expect(Number(on.weight)).toBeGreaterThanOrEqual(700);
      expect(await contrastOf(bold)).toBeGreaterThanOrEqual(4.5);
      // The brass rule is a 3:1 mark against the bar.
      const rule = await bold.evaluate(el => {
        const lum = (c: number[]) => { const f = (v: number) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
        const nums = (c: string) => { const k = c.includes('color(') ? 255 : 1; return c.replace(/.*?(rgba?\(|color\(srgb )/, '').match(/[\d.]+/g)!.slice(0, 3).map(n => Number(n) * k); };
        const brass = nums(getComputedStyle(el).boxShadow), bar = nums(getComputedStyle(el.parentElement!).backgroundColor);
        const [a, b] = [lum(brass), lum(bar)].sort((x, y) => y - x);
        return (a + 0.05) / (b + 0.05);
      });
      expect(rule).toBeGreaterThanOrEqual(3);
      await shot(page, `desktop-sel-toolbar-bold-1440-${scheme}.png`);
    });
  }
});

test.describe('a bad link address', () => {
  for (const [size, scheme] of [[PHONE, 'light'], [SMALL, 'dark'], [DESKTOP, 'light'], [DESKTOP, 'dark']] as const) {
    test(`R10-F3 the error sits inside the popover and marks the field, ${size.width}px ${scheme}`, async ({ browser }) => {
      const page = await openEditor(browser, size, scheme);
      const phone = size.width < 760;
      if (phone) await page.locator('.ProseMirror p').first().tap(); else await page.locator('.ProseMirror p').first().click();
      await selectStart(page);
      const link = phone ? phoneBar(page).getByRole('button', { name: 'リンク' }) : page.getByRole('toolbar', { name: '書式' }).getByRole('button', { name: 'リンク' });
      await expect(link).toBeEnabled();
      if (phone) await link.tap(); else await link.click();
      const popover = page.locator('.writer-link-popover');
      await expect(popover).toBeVisible();
      const input = popover.locator('input');
      await input.fill('javascript:alert(1)');
      const save = popover.getByRole('button', { name: '保存' });
      if (phone) await save.tap(); else await save.click();
      const alert = popover.locator('p[role="alert"]');
      await expect(alert).toBeVisible();
      await expect(input).toHaveAttribute('aria-invalid', 'true');
      const id = await alert.getAttribute('id');
      expect(id).toBeTruthy();
      await expect(input).toHaveAttribute('aria-describedby', id!);
      expect(inside(await rect(alert), await rect(popover)), 'the error is inside the popover').toBe(true);
      if (phone) expect(overlap(await rect(alert), await rect(phoneBar(page))), 'the error never covers the toolbar').toBe(0);
      if (phone) expect(overlap(await rect(popover), await rect(phoneBar(page))), 'the popover never covers the toolbar').toBe(0);
      expect(await contrastOf(alert)).toBeGreaterThanOrEqual(4.5);
      const danger = await page.evaluate(() => { const probe = document.body.appendChild(document.createElement('i')); probe.style.color = 'var(--danger)'; const c = getComputedStyle(probe).color; probe.remove(); return c; });
      expect(await alert.evaluate(el => getComputedStyle(el).color)).toBe(danger);
      expect(await input.evaluate(el => getComputedStyle(el).borderTopColor)).toBe(danger);
      await noOverflow(page);
      if (size === PHONE) await shot(page, 'mobile-link-badurl-390-light.png');
      if (size === SMALL) await shot(page, 'mobile-link-badurl-375-dark.png');
      if (size === DESKTOP) await shot(page, `desktop-link-badurl-1440-${scheme}.png`);
      // A corrected address clears the error and its marks.
      await input.fill('https://example.com');
      await expect(alert).toHaveCount(0);
      await expect(input).not.toHaveAttribute('aria-invalid', /.*/);
      await expect(input).not.toHaveAttribute('aria-describedby', /.*/);
    });
  }
});

test.describe('the phone insert sheet', () => {
  test('R10-F4 ＋ opens the sheet and ＋ again closes it', async ({ browser }) => {
    const page = await openEditor(browser, PHONE);
    await page.locator('.ProseMirror p').first().tap();
    await page.keyboard.press('End');
    const plus = phoneBar(page).getByRole('button', { name: '挿入' });
    const sheet = page.locator('.writer-insert-menu.mobile');
    await expect(plus).toHaveAttribute('aria-expanded', 'false');
    await plus.tap();
    await expect(sheet).toBeVisible();
    await expect(plus).toHaveAttribute('aria-expanded', 'true');
    // Focus lands on an item, never on the sheet itself, so the whole sheet is never ringed.
    await expect.poll(() => sheet.evaluate(el => document.activeElement?.getAttribute('role') === 'menuitem' && el.contains(document.activeElement))).toBe(true);
    const look = (l: Locator) => l.evaluate(el => { const s = getComputedStyle(el); return { bg: s.backgroundColor, shadow: s.boxShadow }; });
    const on = await look(plus), off = await look(phoneBar(page).getByRole('button', { name: '斜体' }));
    expect(on.bg).not.toBe(off.bg);
    expect(on.shadow).not.toBe('none');
    await shot(page, 'mobile-insert-open-390-light.png');
    await plus.tap();
    await expect(sheet).toHaveCount(0);
    await expect(plus).toHaveAttribute('aria-expanded', 'false');
    await expect(phoneBar(page)).toBeVisible();
    await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest('.ProseMirror'))).toBe(true);
    await plus.tap();
    await expect(sheet).toBeVisible();
  });
});

test.describe('the phone link popover', () => {
  for (const [size, lang] of [[PHONE, ''], [SMALL, ''], [PHONE, 'en'], [SMALL, 'en']] as const) {
    test(`R10-F5 the address has a full row and every button is 44px, ${size.width}px ${lang || 'ja'}`, async ({ browser }) => {
      const en = lang === 'en';
      const page = await openEditor(browser, size, 'light', lang);
      await page.locator('.ProseMirror p').first().tap();
      await selectStart(page);
      const link = page.getByRole('toolbar', { name: en ? 'Edit' : '編集' }).getByRole('button', { name: en ? 'Link' : 'リンク' });
      await expect(link).toBeEnabled();
      await link.tap();
      const popover = page.locator('.writer-link-popover.mobile');
      await expect(popover).toBeVisible();
      const input = await rect(popover.locator('input'));
      expect(input.height).toBeGreaterThanOrEqual(44);
      expect(input.width).toBeGreaterThanOrEqual(300);
      const buttons = await popover.locator('button').evaluateAll(bs => bs.map(b => { const r = b.getBoundingClientRect(); return { name: b.textContent || b.getAttribute('aria-label'), x: r.x, y: r.y, width: r.width, height: r.height }; }));
      expect(buttons.length).toBe(4);
      for (const b of buttons) {
        expect(b.width, `${b.name} width`).toBeGreaterThanOrEqual(44);
        expect(b.height, `${b.name} height`).toBeGreaterThanOrEqual(44);
        expect(b.x + b.width, `${b.name} inside`).toBeLessThanOrEqual(size.width);
        expect(b.y, `${b.name} below the field`).toBeGreaterThanOrEqual(input.y + input.height);
      }
      expect(overlap(await rect(popover), await rect(phoneBar(page)))).toBe(0);
      await noOverflow(page);
      if (size === SMALL && en) await shot(page, 'mobile-link-en-375-light.png');
    });
  }
});

test.describe('a long kept block', () => {
  for (const size of [PHONE, DESKTOP]) {
    test(`R10-F6 the raw text opens tall enough to read, ${size.width}px`, async ({ browser }) => {
      await writeFile(path.join(lib.tmp, 'drafts/editing-sample/editor-run/05_final/e.md'), ARTICLE.replace('<!-- 編集メモ：ここは触らない -->', LONG_NOTE));
      const page = await openEditor(browser, size);
      const edit = page.locator('.ProseMirror .protected-edit').first();
      if (size === PHONE) await edit.tap(); else await edit.click();
      const field = page.locator('.ProseMirror .protected-text');
      await expect(field).toBeFocused();
      const g = await field.evaluate(el => ({ height: el.getBoundingClientRect().height, scroll: el.scrollHeight, client: el.clientHeight, vh: window.innerHeight }));
      expect(g.height, 'shows the wrapped lines').toBeGreaterThanOrEqual(160);
      expect(g.height, 'capped').toBeLessThanOrEqual(Math.min(420, g.vh * 0.5) + 2);
      if (g.height < Math.min(420, g.vh * 0.5)) expect(g.scroll - g.client, 'all of it in sight').toBeLessThanOrEqual(1);
      await noOverflow(page);
      if (size === PHONE) await shot(page, 'mobile-protected-wrapped-390-light.png');
    });
  }
});

test.describe('search on a small phone', () => {
  for (const scheme of ['light', 'dark'] as const) {
    test(`R10-B1 the hits stay in sight at 375×667, ${scheme}`, async ({ browser }) => {
      const page = await openEditor(browser, SMALL, scheme);
      await openSearch(page);
      await page.locator('.search-replace input').first().fill('段落');
      const sheet = page.locator('.search-replace');
      const hits = sheet.locator('.search-hits');
      await expect.poll(() => hits.locator('li').count()).toBeGreaterThan(3);
      await settled(page);
      const g = await sheet.evaluate(el => { const h = el.querySelector('.search-hits') as HTMLElement; const r = el.getBoundingClientRect(); return { hits: h.clientHeight, sheet: el.scrollHeight - el.clientHeight, top: r.top, bottom: r.bottom, vh: window.innerHeight }; });
      expect(g.hits, 'two or three hits in sight').toBeGreaterThanOrEqual(140);
      expect(g.sheet, 'only the hits scroll').toBeLessThanOrEqual(1);
      expect(g.bottom).toBeLessThanOrEqual(g.vh + 0.5);
      await expect(sheet.locator('.search-sheet-peek')).toBeInViewport();
      await expect(sheet.locator('> footer button').first()).toBeInViewport();
      const second = await rect(hits.locator('li').nth(1).locator('.search-show'));
      const list = await rect(hits);
      expect(second.y + second.height, 'the second hit is whole').toBeLessThanOrEqual(list.y + list.height);
      const controls = await sheet.evaluate(el => [...el.querySelectorAll('button, input:not([type="checkbox"]), .search-options label')].filter(c => (c as HTMLElement).offsetParent !== null).map(c => { const r = c.getBoundingClientRect(); return { name: c.textContent || c.getAttribute('aria-label') || c.tagName, top: r.top, bottom: r.bottom, height: r.height, width: r.width }; }));
      for (const c of controls) {
        expect(c.height, `${c.name} height`).toBeGreaterThanOrEqual(44);
        expect(c.width, `${c.name} width`).toBeGreaterThanOrEqual(44);
      }
      await noOverflow(page);
      await shot(page, `search-mobile-375-${scheme}.png`);
    });
  }
  test('R10-B1 a single hit leaves no empty strip under the fields', async ({ browser }) => {
    const page = await openEditor(browser, SMALL);
    await openSearch(page);
    await page.locator('.search-replace input').first().fill('最初の段落');
    await expect(page.locator('.search-hits li')).toHaveCount(1);
    const row = page.locator('.search-count-row');
    const g = await row.evaluate(el => ({ height: el.getBoundingClientRect().height, border: getComputedStyle(el).borderTopWidth }));
    expect(g.height).toBeLessThanOrEqual(1);
    expect(g.border).toBe('0px');
    await expect(row.getByRole('status')).toHaveText('該当 1 件');
  });
});

test.describe('the empty ask card', () => {
  test('R10-F7 closes one way until there is an answer', async ({ browser }) => {
    const page = await openEditor(browser, DESKTOP);
    await page.locator('.ProseMirror p').first().click();
    await selectStart(page, 6);
    await page.getByRole('toolbar', { name: '書式' }).getByRole('button', { name: '尋ねる' }).click();
    const card = page.getByRole('dialog', { name: /尋ねる|質問/ }).or(page.locator('.ask-card'));
    await expect(card.first()).toBeVisible();
    await expect(page.locator('.ask-card').getByRole('button', { name: '閉じる' })).toHaveCount(1);
    await expect(page.locator('.ask-card .ask-close')).toBeVisible();
    await shot(page, 'ask-empty-1440-light.png');
    await page.keyboard.press('Escape');
    await expect(page.locator('.ask-card')).toHaveCount(0);
  });
});

test.describe('the ledger searches', () => {
  for (const route of ['#/ledger', '#/ledger/examples']) {
    test(`R10-F8 shows its / key until something is typed, ${route}`, async ({ browser }) => {
      const page = await open(browser, `${lib.origin}/${route}`, DESKTOP);
      const find = page.locator('.ledger-find');
      await expect(find).toBeVisible();
      const key = find.locator('kbd');
      await expect(key).toHaveText('/');
      await expect(key).toBeVisible();
      expect(await contrastOf(key)).toBeGreaterThanOrEqual(4.5);
      if (route === '#/ledger') await shot(page, 'ledger-kbd-1440-light.png');
      await find.locator('input').fill('段落');
      await expect(key).toHaveCount(0);
    });
  }
  test('R10-F8 a phone has no / key to show', async ({ browser }) => {
    const page = await open(browser, `${lib.origin}/#/ledger`, PHONE);
    await expect(page.locator('.ledger-find')).toBeVisible();
    await expect(page.locator('.ledger-find kbd')).toBeHidden();
  });
});

test.describe('a wide code block', () => {
  test('R10-F9 a line that runs past the edge says it scrolls', async ({ browser }) => {
    await writeFile(path.join(lib.tmp, 'drafts/editing-sample/editor-run/05_final/e.md'), ARTICLE.replace('## 時刻表の読み方', `${CODE}\n\n## 時刻表の読み方`));
    const page = await openEditor(browser, PHONE);
    const block = page.locator('.ProseMirror .language-code-block').first();
    await expect(block).toBeVisible();
    const g = await block.evaluate(el => ({ over: el.scrollWidth - el.clientWidth, image: getComputedStyle(el).backgroundImage, attach: getComputedStyle(el).backgroundAttachment }));
    expect(g.over).toBeGreaterThan(0);
    expect(g.image).toContain('gradient');
    expect(g.attach).toContain('local');
    await block.scrollIntoViewIfNeeded();
    await shot(page, 'mobile-code-scroll-390-light.png');
  });
});
