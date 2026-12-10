// Wave 3 of the /impeccable pass: nothing clipped or overlapping at any width (the ledger's filters at 390px, margin notes,
// the masthead, the section pill, the first-use tip), readable contrast and 44px targets on a phone, `/` that stays on the
// ledger, search that opens ready to type, focus that comes back from every dialog and popover, one way to search, filter
// and retire on both ledger tabs, and copy and excerpts that read as prose.
import { test, expect, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { openLibrary, addNotes, addVersion, type Library } from './wave3-fixture.ts';
import { smallTargets } from './tap-audit.ts';

const QA = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results/wave3');
const VIEWPORTS = { 1440: { width: 1440, height: 900 }, 1280: { width: 1280, height: 900 }, 1200: { width: 1200, height: 900 }, 1100: { width: 1100, height: 900 }, 1024: { width: 1024, height: 768 }, 900: { width: 900, height: 800 }, 768: { width: 768, height: 800 }, 390: { width: 390, height: 844 } } as const;
type Width = keyof typeof VIEWPORTS;

let lib: Library;
const contexts: BrowserContext[] = [];
test.beforeEach(async () => { lib = await openLibrary(); });
test.afterEach(async () => { for (const c of contexts.splice(0)) await c.close(); await lib.close(); });

const open = async (browser: Browser, url: string, width: Width = 1440, colorScheme: 'light' | 'dark' = 'light') => {
  const context = await browser.newContext({ viewport: VIEWPORTS[width], locale: 'ja-JP', colorScheme });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(url);
  return page;
};
const openEditor = async (browser: Browser, width: Width = 1440, colorScheme: 'light' | 'dark' = 'light') => {
  const page = await open(browser, `${lib.editor}/`, width, colorScheme);
  await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
  return page;
};
const settled = async (page: Page) => { for (let i = 0; i < 2; i++) { await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => null)))); await page.waitForTimeout(120); } };
const shot = async (page: Page, name: string, fullPage = false) => { await mkdir(QA, { recursive: true }); await settled(page); await page.screenshot({ path: path.join(QA, name), fullPage }); };
const rect = async (l: Locator) => (await l.boundingBox())!;
const overlap = (a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }) =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
// After an edit the browser may still carry the page down a little; wait until it stops, then go to the top.
const toTop = async (page: Page) => {
  let last = -1;
  await expect.poll(async () => { const y = await page.evaluate(() => scrollY); const still = y === last; last = y; return still; }, { intervals: [200] }).toBe(true);
  await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
};
const edit = async (page: Page) => { await page.locator('.ProseMirror p').first().click(); await page.keyboard.press('End'); await page.keyboard.insertText('追記'); await expect(page.locator('.diff-legend-trigger')).toBeVisible(); };

/** WCAG contrast of an element's text against what is painted behind it, with every opacity on the way applied, once the
    entrance animations have finished. */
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

test.describe('the ledger', () => {
  test('R2-F1/F14 at 390px both filter rows wrap on a sunken track inside the screen; 種類 stays one word', async ({ browser }) => {
    for (const scheme of ['light', 'dark'] as const) {
      const page = await open(browser, `${lib.origin}/#/ledger`, 390, scheme);
      await expect(page.locator('tbody tr')).toHaveCount(15);
      // 種類 is a select since wave 10 (R9-F10); 範囲 keeps its track.
      for (const name of ['範囲']) {
        const group = page.getByRole('radiogroup', { name });
        await expect(group.locator('.seg-track')).toHaveCount(1);
        expect(await group.locator('.seg-track').evaluate(el => getComputedStyle(el).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)');
        const label = await rect(group.locator('.ledger-filter-label'));
        expect(label.height, `${name} is one line`).toBeLessThan(24);
        for (const radio of await group.getByRole('radio').all()) {
          const box = await rect(radio);
          expect(box.x, `${await radio.textContent()} starts on screen`).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width, `${await radio.textContent()} ends on screen`).toBeLessThanOrEqual(390);
        }
      }
      const kind = page.getByRole('combobox', { name: '種類' });
      await expect(kind).toBeInViewport();
      const box = await rect(kind);
      expect(box.x + box.width, '種類 ends on screen').toBeLessThanOrEqual(390);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await shot(page, `ledger-390-${scheme}.png`);
    }
  });

  test('R2-F19 at 1440 a kind is one line and the rule still holds half the table', async ({ browser }) => {
    const page = await open(browser, `${lib.origin}/#/ledger`);
    await expect(page.locator('tbody tr')).toHaveCount(15);
    const heights = await page.locator('td.cell-kind').evaluateAll(cells => cells.map(c => { const r = document.createRange(); r.selectNodeContents(c); return new Set([...r.getClientRects()].map(x => Math.round(x.top))).size; }));
    expect(heights.every(lines => lines === 1)).toBe(true);
    const share = await page.evaluate(() => (document.querySelector('td.ledger-body') as HTMLElement).offsetWidth / (document.querySelector('.decision-table') as HTMLElement).offsetWidth);
    expect(share).toBeGreaterThanOrEqual(0.5);
    await shot(page, 'ledger-1440-light.png');
  });

  test('R2-F18 under 1024px the page heading is left to the bar above; at 390 scope · kind read as one line and rows take no patchy hover', async ({ browser }) => {
    for (const [route, name] of [['/#/ledger', '判断台帳'], ['/#/ledger/examples', '判断台帳'], ['/#/proposals', '採否待ち'], ['/#/settings', '設定']] as const) {
      const page = await open(browser, `${lib.origin}${route}`, 390);
      const heading = page.getByRole('heading', { level: 1, name: new RegExp(name) });
      await expect(heading).toHaveCount(1);
      const area = await heading.evaluate(el => { const r = el.getBoundingClientRect(); return getComputedStyle(el).clipPath === 'inset(50%)' ? 0 : r.width * r.height; });
      expect(area, `${route} heading is visually hidden`).toBeLessThanOrEqual(1);
      if (route === '/#/ledger') {
        await expect(page.locator('.ledger-toggle')).toBeVisible();
        const row = page.locator('tbody tr').first();
        expect(await row.locator('.cell-scope').evaluate(el => getComputedStyle(el).display)).toBe('inline');
        expect(await row.locator('.cell-kind').evaluate(el => getComputedStyle(el).display)).toBe('inline');
        await row.hover();
        expect(await row.locator('td.ledger-body').evaluate(el => getComputedStyle(el).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
        // The corner action never sits on the scope line's text.
        const action = await rect(row.locator('.cell-action > *'));
        expect(overlap(action, await rect(row.locator('.cell-scope')))).toBe(0);
      }
      await shot(page, `h1-${route.replace(/\W+/g, '-')}-390.png`);
    }
  });

  test('R2-F3 / on the rules tab and on the examples tab finds there, never in the drafts list', async ({ browser }) => {
    const page = await open(browser, `${lib.origin}/#/ledger`);
    await expect(page.locator('tbody tr')).toHaveCount(15);
    await page.locator('body').click({ position: { x: 600, y: 10 } });
    await page.keyboard.press('/');
    await expect(page.getByRole('searchbox', { name: '判断ルールを探す' })).toBeFocused();
    expect(new URL(page.url()).hash).toBe('#/ledger');
    // The sidebar's hint names what / finds here.
    await expect(page.locator('.side-find')).toHaveText('/で判断ルールを探す');
    await page.getByRole('tab', { name: /修正事例/ }).click();
    await expect(page.locator('.example-card')).toHaveCount(3);
    await page.locator('body').click({ position: { x: 600, y: 10 } });
    await page.keyboard.press('/');
    await expect(page.getByRole('searchbox', { name: '修正事例を探す' })).toBeFocused();
    expect(new URL(page.url()).hash).toBe('#/ledger/examples');
    await expect(page.locator('.side-find')).toHaveText('/で修正事例を探す');
    // The list's own / still works on the list.
    await page.goto(`${lib.origin}/#/all`);
    await expect(page.locator('.q-row').first()).toBeVisible();
    await page.locator('body').click({ position: { x: 600, y: 10 } });
    await page.keyboard.press('/');
    await expect(page.getByRole('searchbox', { name: '記事を探す' })).toBeFocused();
    await expect(page.locator('.side-find')).toHaveText('/で記事を探す');
  });

  test('R2-F15/F14 the examples tab searches, filters by scope on the same track as the rules, and retires through the same dialog', async ({ browser }) => {
    const page = await open(browser, `${lib.origin}/#/ledger/examples`);
    await expect(page.locator('.example-card')).toHaveCount(3);
    const scope = page.getByRole('radiogroup', { name: '範囲' });
    await expect(scope.locator('.seg-track')).toHaveCount(1);
    await expect(page.locator('.example-filter-indicator')).toHaveCount(0);
    await scope.getByRole('radio', { name: '媒体' }).click();
    await expect(page.locator('.example-card')).toHaveCount(1);
    await scope.getByRole('radio', { name: 'すべて' }).click();
    const find = page.getByRole('searchbox', { name: '修正事例を探す' });
    await find.fill('340路線');
    await expect(page.locator('.example-card')).toHaveCount(1);
    await expect(page.getByRole('status').filter({ hasText: '件' })).toHaveText('1 / 3 件');
    await find.fill('見出しを文にする');
    await expect(page.locator('.example-card')).toHaveCount(1);
    await find.fill('どこにもない');
    await expect(page.getByText('条件に合う事例はありません。')).toBeVisible();
    await page.getByRole('button', { name: '絞り込みを解除' }).click();
    await expect(page.locator('.example-card')).toHaveCount(3);
    await expect(find).toHaveValue('');
    // 取り消す, as on the rules tab: a confirm dialog that gives focus back when cancelled.
    const retire = page.locator('.example-card').first().getByRole('button', { name: /^この事例を取り消す：/ });
    await expect(retire).toHaveText('取り消す');
    await retire.click();
    const dialog = page.getByRole('dialog', { name: 'この事例を取り消しますか' });
    await expect(dialog).toBeVisible();
    await shot(page, 'examples-retire-confirm-1440-light.png');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(retire).toBeFocused();
    await retire.click();
    await dialog.getByRole('button', { name: '取り消す' }).click();
    await expect(page.getByText('事例を取り消しました')).toBeVisible();
    await expect(page.locator('.example-card')).toHaveCount(2);
    await page.getByRole('checkbox', { name: '取り消し済みも表示' }).check();
    await expect(page.locator('.example-card[data-status="retired"]')).toContainText('取り消し済み');
  });

  test('R2-F8 the confirm dialog gives focus back to what opened it on Cancel and on Escape', async ({ browser }) => {
    const page = await open(browser, `${lib.origin}/#/ledger`);
    const retire = page.locator('tbody tr').first().locator('.ledger-retire');
    await retire.click();
    const dialog = page.getByRole('dialog', { name: 'この判断を取り消しますか' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'やめる' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(retire).toBeFocused();
    await retire.click();
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(retire).toBeFocused();
  });
});

test.describe('the list', () => {
  test('R2-F10 the drafts search has its own clear button; R2-F20 the row ⋯ menu opens on its first item, arrows move, Escape returns to ⋯', async ({ browser }) => {
    const page = await open(browser, `${lib.origin}/#/all`, 390);
    const find = page.getByRole('searchbox', { name: '記事を探す' });
    await find.fill('PR');
    const clear = page.locator('.dash-find').getByRole('button', { name: '検索語を消す' });
    await expect(clear).toBeVisible();
    const box = await rect(clear);
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
    await clear.click();
    await expect(find).toHaveValue('');
    await expect(find).toBeFocused();
    const trigger = page.locator('.q-row-menu-trigger').first();
    await trigger.click();
    const items = page.locator('.row-menu-list [role="menuitem"]');
    await expect(items.first()).toBeFocused();
    const n = await items.count();
    await page.keyboard.press('End');
    await expect(items.nth(n - 1)).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(items.first()).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(items.nth(n - 1)).toBeFocused();
    await page.keyboard.press('Home');
    await expect(items.first()).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.locator('.row-menu-list')).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });

  test('R2-B6/B7 on a phone the row ⋯ and the row arrow read clearly by day and by night', async ({ browser }) => {
    for (const scheme of ['light', 'dark'] as const) {
      const page = await open(browser, `${lib.origin}/#/all`, 390, scheme);
      await expect(page.locator('.q-row').first()).toBeVisible();
      expect(await contrastOf(page.locator('.q-row-menu-trigger').first()), `⋯ ${scheme}`).toBeGreaterThanOrEqual(4.5);
      const go = page.locator('.q-go').filter({ hasText: '→' }).first();
      expect(await go.count(), `→ ${scheme}`).toBeGreaterThan(0);
      expect(await contrastOf(go), `→ ${scheme}`).toBeGreaterThanOrEqual(4.5);
      await shot(page, `dash-all-390-${scheme}.png`);
    }
  });

  test('R2-F6 under 1024px the drawer shows when the list was read and reads it again, once per press', async ({ browser }) => {
    const page = await open(browser, `${lib.origin}/`, 390);
    await expect(page.locator('.q-row').first()).toBeVisible();
    await page.getByRole('button', { name: 'メニューを開く' }).click();
    const drawer = page.getByRole('dialog', { name: /メニュー|ナビゲーション|サイドバー/ });
    const reload = page.locator('.drawer-foot').getByRole('button', { name: /読み込み直す/ });
    await expect(reload).toBeVisible();
    await expect(reload).toContainText('に読み込み');
    const box = await rect(reload);
    expect(box.height).toBeGreaterThanOrEqual(44);
    let reads = 0;
    page.on('request', r => { if (new URL(r.url()).pathname === '/api/dashboard') reads += 1; });
    await page.route('**/api/dashboard', async route => { await new Promise(r => setTimeout(r, 300)); await route.continue(); });
    const read = page.waitForResponse(r => new URL(r.url()).pathname === '/api/dashboard');
    await reload.dblclick();
    await expect(reload).toHaveAttribute('aria-busy', 'true');
    await read;
    await expect(reload).toHaveAttribute('aria-busy', 'false', { timeout: 5000 });
    expect(reads).toBe(1);
    await expect(drawer).toBeVisible();
    await page.unroute('**/api/dashboard');
    await shot(page, 'drawer-synced-390-light.png');
  });

  test('R2-F21 the sidebar\'s two key caps share one border; phones show no key hints', async ({ browser }) => {
    const page = await open(browser, `${lib.origin}/`);
    const [find, help] = await Promise.all([page.locator('.side-find kbd').evaluate(el => getComputedStyle(el).borderTopColor), page.locator('.side-help-key').evaluate(el => getComputedStyle(el).borderTopColor)]);
    expect(find).toBe(help);
    const phone = await open(browser, `${lib.origin}/#/proposals`, 390);
    await expect(phone.locator('li.cand-row').first()).toBeVisible();
    await expect(phone.locator('.cand-keys')).toBeHidden();
  });

  test('R2-F14 a candidate\'s scope choices sit on a sunken track apart from the 範囲 label', async ({ browser }) => {
    const page = await open(browser, `${lib.origin}/#/proposals`);
    const scope = page.locator('li.cand-row').first().getByRole('radiogroup', { name: '範囲' });
    await expect(scope.locator('.seg-track [role="radio"]')).toHaveCount(2);
    expect(await scope.locator('.seg-track').evaluate(el => getComputedStyle(el).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)');
    await shot(page, 'proposals-1440-light.png');
  });
});

test.describe('the editor', () => {
  test('R2-B2 margin notes never run past the window: in the margin from 1200px, under the text below it', async ({ browser }) => {
    await addNotes(lib, [2, 8]);
    for (const width of [1440, 1280, 1200, 1100, 1024, 900, 768, 390] as const) {
      const page = await openEditor(browser, width);
      await expect(page.locator('.notes-layer .note')).toHaveCount(2);
      for (const sel of ['.notes-layer .note', '.note-remove']) {
        const rights = await page.locator(sel).evaluateAll(els => els.map(el => el.getBoundingClientRect().right));
        for (const right of rights) expect(right, `${sel} at ${width}`).toBeLessThanOrEqual(width);
      }
      if (width === 1100 || width === 1024) await shot(page, `editor-notes-${width}-light.png`, true);
    }
  });

  test('R2-F2/B3 the masthead: nothing overlaps at any width, the title stays readable at 1024, and the kept-blocks notice is never cut mid-letter', async ({ browser }) => {
    for (const width of [1440, 1280, 1024, 900, 768, 390] as const) {
      const page = await openEditor(browser, width);
      await edit(page);
      await toTop(page);
      await expect(page.locator('header.top')).not.toHaveClass(/is-hidden/);
      // Once the bar has settled, every box comes from one frame.
      await settled(page);
      const boxes = await page.locator('header.top').evaluate(top => [...top.querySelectorAll('.doc-title, .diff-legend-trigger, .judgments-chip, .source-toggle, .mobile-menu-trigger, .finish-primary, .save-state, .protected-notice')]
        .map(el => ({ name: el.className, r: el.getBoundingClientRect(), shown: getComputedStyle(el).visibility !== 'hidden' }))
        .filter(({ r, shown }) => shown && r.width > 0 && r.height > 0)
        .map(({ name, r }) => ({ name, box: { x: r.x, y: r.y, width: r.width, height: r.height } })));
      for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) expect(overlap(boxes[i].box, boxes[j].box), `${boxes[i].name} × ${boxes[j].name} at ${width}`).toBe(0);
      for (const { name, box } of boxes) expect(box.x + box.width, `${name} at ${width}`).toBeLessThanOrEqual(width);
      if (width === 1024) expect((await rect(page.locator('.top .doc-title'))).width).toBeGreaterThanOrEqual(140);
      const notice = page.locator('.top .protected-notice');
      if (await notice.isVisible()) {
        const text = notice.locator('.protected-notice-text');
        const [clipped, ellipsis] = await text.evaluate(el => [el.scrollWidth > el.clientWidth, getComputedStyle(el).textOverflow === 'ellipsis']);
        expect(!clipped || ellipsis, `notice at ${width}`).toBe(true);
        expect(clipped, `notice fits at ${width}`).toBe(false);
      } else {
        await expect(page.locator('.protected-strip')).toBeVisible();
      }
      await shot(page, `editor-masthead-${width}-light.png`);
    }
    const dark = await openEditor(browser, 768, 'dark');
    await edit(dark);
    await toTop(dark);
    await shot(dark, 'editor-masthead-768-dark.png');
  });

  test('R2-B4 the first section\'s pill never covers 記事の情報を追加', async ({ browser }) => {
    for (const width of [1440, 1280, 1024, 768, 390] as const) {
      const page = await openEditor(browser, width);
      await page.locator('.ProseMirror h1').click();
      await page.keyboard.press('End');
      const pill = page.locator('.section-pill.is-start').first();
      await expect(pill).toBeVisible();
      await expect(page.locator('.fm')).not.toHaveClass(/is-loading/);
      // One frame for every box: the click may still be scrolling the page, so separate reads could mix two frames.
      const boxes = await page.evaluate(() => {
        const box = (el: Element) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; };
        const pill = document.querySelector('.section-pill.is-start')!;
        return { fm: box(document.querySelector('.fm-toggle')!), pill: box(pill), buttons: [...pill.querySelectorAll('button')].map(box) };
      });
      expect(overlap(boxes.pill, boxes.fm), `pill at ${width}`).toBe(0);
      for (const b of boxes.buttons) expect(overlap(b, boxes.fm), `pill button at ${width}`).toBe(0);
      if (width === 390 || width === 1440) { await toTop(page); await expect(pill).toBeInViewport(); await shot(page, `editor-pill-${width}-light.png`); }
    }
  });

  test('R2-B5 the first-use tip never covers a margin note or the text while the article scrolls', async ({ browser }) => {
    await addNotes(lib, [2, 12]);
    for (const width of [1440, 1280, 1200, 1024] as const) {
      const page = await openEditor(browser, width);
      const max = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
      let seen = 0, firstSeen = -1;
      for (let y = 0; y <= max; y += 120) {
        await page.evaluate(top => scrollTo(0, top), y);
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
        const hit = await page.evaluate(() => {
          const tip = document.querySelector('.editor-tip');
          if (!tip) return null;
          const t = tip.getBoundingClientRect();
          return [...document.querySelectorAll('.notes-layer .note, .ProseMirror, .judgments-rail')].map(el => el.getBoundingClientRect())
            .filter(b => b.width && b.height && b.left < t.right && b.right > t.left && b.top < t.bottom && b.bottom > t.top).length;
        });
        if (hit === null) continue;
        seen += 1;
        if (firstSeen < 0) firstSeen = y;
        expect(hit, `tip at ${width}, scrolled ${y}`).toBe(0);
      }
      if (width === 1440) {
        expect(seen).toBeGreaterThan(0);
        // The evidence shows the tip where it was first free to appear.
        await page.evaluate(top => scrollTo({ top, behavior: 'instant' }), firstSeen);
        await expect(page.locator('.editor-tip')).toBeVisible();
        await shot(page, 'editor-tip-1440-light.png');
      }
    }
  });

  test('R2-F4 on a phone search opens unfolded, ready to type, under one header', async ({ browser }) => {
    const page = await openEditor(browser, 390);
    await page.getByRole('button', { name: '編集メニュー' }).click();
    await page.getByRole('menuitem', { name: '検索・置換', exact: true }).click();
    const sheet = page.locator('.search-replace');
    await expect(sheet).not.toHaveClass(/is-collapsed/);
    const input = sheet.getByLabel('検索語', { exact: true });
    await expect(input).toBeVisible();
    await expect(input).toBeFocused();
    await expect(sheet.getByText(/検索・置換/).filter({ visible: true })).toHaveCount(1);
    await sheet.getByRole('button', { name: /折りたたむ/ }).click();
    await expect(sheet).toHaveClass(/is-collapsed/);
    await sheet.getByRole('button', { name: /展開/ }).click();
    await expect(input).toBeVisible();
    await input.fill('存在しない言葉');
    const replace = sheet.getByRole('button', { name: /選択した 0 件を(置換|削除)/ });
    await expect(replace).toBeDisabled();
    expect(await contrastOf(replace)).toBeGreaterThanOrEqual(4.5);
    await shot(page, 'editor-search-390-light.png');
    const dark = await openEditor(browser, 390, 'dark');
    await dark.getByRole('button', { name: '編集メニュー' }).click();
    await dark.getByRole('menuitem', { name: '検索・置換', exact: true }).click();
    await dark.locator('.search-replace').getByLabel('検索語', { exact: true }).fill('存在しない言葉');
    expect(await contrastOf(dark.locator('.search-replace').getByRole('button', { name: /選択した 0 件を(置換|削除)/ }))).toBeGreaterThanOrEqual(4.5);
    await shot(dark, 'editor-search-390-dark.png');
  });

  test('R2-F9/F10 heading jump is a listbox of options, and its filter clears with one press', async ({ browser }) => {
    const page = await openEditor(browser, 390);
    await page.getByRole('button', { name: '編集メニュー' }).click();
    await page.getByRole('menuitem', { name: /見出しへ移動/ }).click();
    const jump = page.getByRole('dialog', { name: '見出しへ移動' });
    const list = jump.getByRole('listbox');
    await expect(list).toBeVisible();
    await expect(list.getByRole('option')).toHaveCount(4);
    await expect(list.getByRole('option', { selected: true })).toHaveCount(1);
    const find = jump.getByRole('combobox', { name: '見出しを絞り込む…' });
    // The filter points at the selected option; both are read in one frame, since the current heading can settle late.
    await expect.poll(() => jump.evaluate(el => {
      const selected = el.querySelector('[role="option"][aria-selected="true"]');
      return Boolean(selected?.id) && el.querySelector('[role="combobox"]')?.getAttribute('aria-activedescendant') === selected!.id;
    })).toBe(true);
    await find.fill('帰り');
    await expect(list.getByRole('option')).toHaveCount(1);
    const clear = jump.getByRole('button', { name: '検索語を消す' });
    expect(Math.min((await rect(clear)).width, (await rect(clear)).height)).toBeGreaterThanOrEqual(44);
    await shot(page, 'editor-heading-jump-390-light.png');
    await clear.click();
    await expect(find).toHaveValue('');
    await expect(find).toBeFocused();
    await expect(list.getByRole('option')).toHaveCount(4);
  });

  test('R2-F16 the judgments list under the chip closes with × or Escape back to the chip, and fades while more lies below', async ({ browser }) => {
    await addVersion(lib);
    const page = await openEditor(browser, 1024);
    const chip = page.getByTestId('judgments-chip');
    await chip.click();
    const pop = page.getByTestId('judgments-pop');
    await expect(pop).toBeVisible();
    await expect(pop).toHaveClass(/has-more/);
    await shot(page, 'editor-judgments-pop-1024-light.png');
    await page.keyboard.press('Escape');
    await expect(pop).toHaveCount(0);
    await expect(chip).toBeFocused();
    await chip.click();
    await pop.getByRole('button', { name: '閉じる' }).click();
    await expect(pop).toHaveCount(0);
    await expect(chip).toBeFocused();
    // Escape inside a dialog opened over the card closes only the dialog.
    await chip.click();
    await page.keyboard.press('ControlOrMeta+o');
    const switcher = page.getByRole('dialog', { name: /原稿を開く|版/ });
    await expect(switcher).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(switcher).toHaveCount(0);
    await expect(pop).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(pop).toHaveCount(0);
    const phone = await openEditor(browser, 390);
    await phone.getByTestId('judgments-chip').click();
    const close = phone.getByTestId('judgments-pop').getByRole('button', { name: '閉じる' });
    const box = await rect(close);
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
    await expect(phone.getByTestId('judgments-pop')).toHaveClass(/has-more/);
    // The fade is drawn inside the card, which stays opaque: the article never shows through its foot.
    const card = await phone.getByTestId('judgments-pop').evaluate(el => ({ mask: getComputedStyle(el).maskImage, fade: getComputedStyle(el, '::after').backgroundImage, bg: getComputedStyle(el).backgroundColor }));
    expect(card.mask).toBe('none');
    expect(card.fade).toContain('linear-gradient');
    expect(card.bg).not.toMatch(/rgba\(.*, 0\)|transparent/);
    // The title's rule runs under the × too.
    const head = await rect(phone.getByTestId('judgments-pop').locator('.judgments-head'));
    expect(head.x + head.width).toBeGreaterThanOrEqual(box.x + box.width - 1);
    expect(head.y + head.height).toBeGreaterThanOrEqual(box.y + box.height);
    await shot(phone, 'editor-judgments-pop-390-light.png');
  });

  test('R2-F17 the margin\'s examples read as prose, without Markdown marks', async ({ browser }) => {
    const page = await openEditor(browser, 1440);
    const examples = page.getByTestId('rail-examples');
    await expect(examples).toContainText('参照中の修正事例');
    await expect(examples).toContainText('言い切る形に直した');
    await expect(examples).not.toContainText('####');
    await expect(examples).not.toContainText('**');
    await shot(page, 'editor-rail-1440-light.png');
  });

  test('R2-F20 the version switcher has its own close button; R2-F11 help sits in the ⋯ menu like every other row', async ({ browser }) => {
    await addVersion(lib);
    const page = await openEditor(browser, 1440);
    await page.locator('.top .doc-title').click();
    const switcher = page.getByRole('dialog', { name: /原稿を開く|版/ });
    await expect(switcher).toBeVisible();
    await switcher.getByRole('button', { name: '閉じる' }).click();
    await expect(switcher).toHaveCount(0);
    await expect(page.locator('.top .doc-title')).toBeFocused();
    await page.getByRole('button', { name: '編集メニュー' }).click();
    const help = page.getByRole('menuitem', { name: /使い方とキー操作/ });
    const other = page.getByRole('menuitem', { name: /見出しへ移動/ });
    const [h, o] = [await rect(help), await rect(other)];
    expect(h.width).toBeCloseTo(o.width, 0);
    const [hk, ok] = [await rect(help.locator('kbd')), await rect(other.locator('kbd'))];
    expect(hk.x + hk.width).toBeCloseTo(ok.x + ok.width, 0);
    await shot(page, 'editor-menu-1440-light.png');
  });

  test('R2-F12/F22 help keeps ⌘ Enter together and names Esc, undo and what / finds', async ({ browser }) => {
    const page = await openEditor(browser, 390);
    await page.locator('body').click({ position: { x: 2, y: 700 } });
    await page.keyboard.press('?');
    const help = page.getByRole('dialog', { name: '使い方・ショートカット' });
    await expect(help).toBeVisible();
    const chord = help.locator('.help-chord');
    const [cmd, enter] = [await rect(chord.locator('kbd').first()), await rect(chord.locator('kbd').last())];
    expect(Math.abs(cmd.y - enter.y)).toBeLessThan(2);
    await expect(help).toContainText('Esc');
    await expect(help).toContainText('ダイアログ・ポップオーバーを閉じる');
    await expect(help).toContainText('元に戻す');
    await expect(help).toContainText('やり直す');
    await expect(help).toContainText('記事や台帳を探す');
    await shot(page, 'help-390-light.png');
  });

  test('R2-F5 Finish names at most three open slots and counts the rest; slots in code are not counted', async ({ browser }) => {
    const url = `${lib.editor}/api/drafts/editing-v1`;
    const first = await (await fetch(url)).json();
    const markdown = '# 終電の設計\n\n【体験談】と【数字】と【出典】と【結び】を書く。\n\n```text\n【検索語】で探す\n```\n\n設定は `【キー】` と書く。\n';
    const put = await fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json', origin: lib.origin }, body: JSON.stringify({ state: { markdown, notes: [] }, baseRevision: first.revision }) });
    expect(put.status).toBe(200);
    const page = await openEditor(browser, 1440);
    await page.getByRole('button', { name: '直し終えた' }).click();
    const risk = page.locator('[data-risk="placeholders"]');
    await expect(risk).toHaveText('未記入の箇所が 4 件あります（【体験談】 / 【数字】 / 【出典】 / ほか 1 件）');
    await shot(page, 'editor-finish-ask-1440-light.png');
  });
});

test.describe('44px for the thumb', () => {
  test('R2-F7/B8 at 390px every control on every view and editor state is at least 44×44', async ({ browser }) => {
    const report: Record<string, string[]> = {};
    for (const route of ['/', '/#/all', '/#/proposals', '/#/ledger', '/#/ledger/examples', '/#/settings']) {
      const page = await open(browser, `${lib.origin}${route}`, 390);
      await expect(page.getByRole('main').first()).toBeVisible();
      await page.waitForTimeout(400);
      report[route] = await smallTargets(page);
    }
    await addNotes(lib, [2]);
    const page = await openEditor(browser, 390);
    await edit(page);
    await toTop(page);
    report.editor = await smallTargets(page);
    await page.locator('.ProseMirror h1').click();
    await page.keyboard.press('End');
    await expect(page.locator('.section-pill.is-start')).toBeVisible();
    report.pill = await smallTargets(page);
    await page.getByTestId('judgments-chip').click();
    report.judgments = await smallTargets(page);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '編集メニュー' }).click();
    report.menu = await smallTargets(page);
    await page.getByRole('menuitem', { name: /見出しへ移動/ }).click();
    await page.keyboard.type('道');
    report.jump = await smallTargets(page);
    expect(report).toEqual(Object.fromEntries(Object.keys(report).map(k => [k, []])));
  });
});
