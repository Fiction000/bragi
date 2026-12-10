// Wave 12 of the /impeccable pass: the desktop link popover stays on screen, below the top bar and clear of the margin rail, with
// the selection toolbar out of its way; ＋ on an empty line sits in the gutter right beside the text; the selection toolbar never
// lands on the rail; every ledger row names its kind once at every width; a disabled button reads in the muted ink, never faded,
// and 開く waits for an address.
import { test, expect, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { openLibrary, type Library } from './wave3-fixture.ts';

const QA = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results/wave12');
type Size = { width: number; height: number };
type Scheme = 'light' | 'dark';
type Box = { x: number; y: number; width: number; height: number };
const DESKTOP = { width: 1440, height: 900 };

let lib: Library;
const contexts: BrowserContext[] = [];
test.beforeEach(async () => { lib = await openLibrary(); });
test.afterEach(async () => { for (const c of contexts.splice(0)) await c.close(); await lib.close(); });

const open = async (browser: Browser, url: string, viewport: Size, colorScheme: Scheme = 'light') => {
  const phone = viewport.width < 760;
  const context = await browser.newContext({ viewport, locale: 'ja-JP', colorScheme, hasTouch: phone, isMobile: phone });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(url);
  return page;
};
const openEditor = async (browser: Browser, viewport: Size, colorScheme: Scheme = 'light') => {
  const page = await open(browser, `${lib.editor}/`, viewport, colorScheme);
  await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
  return page;
};
const settled = async (page: Page) => { for (let i = 0; i < 2; i++) { await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => null)))); await page.waitForTimeout(120); } };
const shot = async (page: Page, name: string) => { await mkdir(QA, { recursive: true }); await settled(page); await page.screenshot({ path: path.join(QA, name) }); };
const rect = async (l: Locator) => (await l.boundingBox())!;
const overlap = (a: Box, b: Box) =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
const noOverflow = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
/** The open margin rail on the left, or null when it is folded away. */
const railBox = (page: Page) => page.evaluate(() => {
  const el = document.querySelector('.judgments-rail');
  const r = el?.getBoundingClientRect();
  return r && r.width > 0 && r.height > 0 && r.left < window.innerWidth / 2 ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
});
const headerBottom = (page: Page) => page.evaluate(() => document.querySelector('header.top')!.getBoundingClientRect().bottom);
/** WCAG contrast of an element's text (or one of its pseudo elements) against the backgrounds painted behind it, opacity applied. */
const contrastOf = async (l: Locator, pseudo: string | null = null) => { await settled(l.page()); return l.evaluate((el, pseudo) => {
  const parse = (c: string) => { const m = c.match(/[\d.]+/g)!.map(Number); const k = c.startsWith('color(') ? 255 : 1; return { r: m[0] * k, g: m[1] * k, b: m[2] * k, a: m[3] ?? 1 }; };
  const over = (top: { r: number; g: number; b: number; a: number }, under: { r: number; g: number; b: number }) => ({ r: top.r * top.a + under.r * (1 - top.a), g: top.g * top.a + under.g * (1 - top.a), b: top.b * top.a + under.b * (1 - top.a), a: 1 });
  let bg = { r: 255, g: 255, b: 255, a: 1 };
  const layers: { r: number; g: number; b: number; a: number }[] = [];
  for (let at: Element | null = el; at; at = at.parentElement) layers.push(parse(getComputedStyle(at).backgroundColor));
  for (const layer of layers.reverse()) if (layer.a > 0) bg = over(layer, bg);
  let alpha = 1;
  for (let at: Element | null = el; at; at = at.parentElement) alpha *= Number(getComputedStyle(at).opacity);
  const fg = parse(getComputedStyle(el, pseudo).color);
  const seen = over({ ...fg, a: fg.a * alpha }, bg);
  const lum = (c: { r: number; g: number; b: number }) => { const f = (v: number) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
  const [a, b] = [lum(seen), lum(bg)].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
}, pseudo); };
/** Selects the first `n` characters of the first paragraph, as a drag would. */
const selectStart = async (page: Page, n = 5) => page.locator('.ProseMirror p').first().evaluate((el, end) => { const r = document.createRange(); r.setStart(el.firstChild!, 0); r.setEnd(el.firstChild!, end); const s = getSelection()!; s.removeAllRanges(); s.addRange(r); }, n);
/** Scrolls so the first paragraph's top sits `gap` px under the top bar. */
const firstLineUnderBar = async (page: Page, gap: number) => {
  await page.locator('.ProseMirror p').first().evaluate((el, gap) => {
    const bar = document.querySelector('header.top')!.getBoundingClientRect().bottom;
    let box: HTMLElement | null = el.parentElement;
    while (box && !(box.scrollHeight > box.clientHeight && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
    const scroller = box ?? document.scrollingElement!;
    scroller.scrollTop += el.getBoundingClientRect().top - bar - gap;
  }, gap);
  await settled(page);
};
const formatBar = (page: Page) => page.getByRole('toolbar', { name: '書式' });
const openLinkPopover = async (page: Page) => {
  await selectStart(page);
  const link = formatBar(page).getByRole('button', { name: 'リンク' });
  await expect(link).toBeEnabled();
  await link.click();
  const popover = page.locator('.writer-link-popover');
  await expect(popover).toBeVisible();
  return popover;
};

test.describe('the desktop link popover', () => {
  const cases = [
    { size: { width: 768, height: 800 }, scheme: 'light', top: false, name: 'linkpop-768-light.png' },
    { size: { width: 1024, height: 768 }, scheme: 'light', top: false, name: 'linkpop-1024-light.png' },
    { size: DESKTOP, scheme: 'light', top: false, name: null },
    { size: DESKTOP, scheme: 'dark', top: false, name: 'linkpop-1440-dark.png' },
    { size: { width: 768, height: 800 }, scheme: 'light', top: true, name: null },
    { size: { width: 1024, height: 768 }, scheme: 'dark', top: true, name: null },
    { size: DESKTOP, scheme: 'light', top: true, name: 'linkpop-1440-top-light.png' },
  ] as const;
  for (const { size, scheme, top, name } of cases) {
    test(`R11-F1 stays on screen, under the top bar and clear of the rail, ${size.width}px ${scheme}${top ? ' near the top' : ''}`, async ({ browser }) => {
      const page = await openEditor(browser, size, scheme);
      await page.locator('.ProseMirror p').first().click();
      if (top) await firstLineUnderBar(page, 12);
      const popover = await openLinkPopover(page);
      await settled(page);
      const box = await rect(popover);
      const rail = await railBox(page);
      if (size.width === DESKTOP.width && !top) expect(rail, 'the rail is open at 1440').not.toBeNull();
      expect(box.x, 'never clipped on the left, never on the rail').toBeGreaterThanOrEqual(rail ? rail.x + rail.width : 8);
      expect(box.x + box.width, 'never clipped on the right').toBeLessThanOrEqual(size.width - 8);
      expect(box.y, 'never over the top bar').toBeGreaterThanOrEqual(await headerBottom(page));
      expect(box.y + box.height).toBeLessThanOrEqual(size.height - 8);
      if (rail) expect(overlap(box, rail)).toBe(0);
      // Only the popover is up: the selection toolbar steps aside while it is open.
      await expect(page.locator('.writer-selection-tools:not(.writer-table-tools)')).toHaveCount(0);
      await expect(popover.locator('input')).toBeFocused();
      await noOverflow(page);
      if (name) await shot(page, name);
      // Closing the popover brings the toolbar back over the selection.
      await page.keyboard.press('Escape');
      await expect(popover).toHaveCount(0);
    });
  }
});

test.describe('＋ on an empty line', () => {
  for (const [size, scheme] of [[DESKTOP, 'light'], [DESKTOP, 'dark'], [{ width: 1280, height: 800 }, 'light'], [{ width: 1024, height: 768 }, 'light']] as const) {
    test(`R11-F2 sits in the gutter beside the text, ${size.width}px ${scheme}`, async ({ browser }) => {
      const page = await openEditor(browser, size, scheme);
      const plus = page.locator('.writer-empty-plus');
      const second = page.locator('.ProseMirror p').nth(1);
      // An Enter pressed while the article is still settling can be dropped, so the empty line is made until it holds.
      await expect(async () => {
        if (await second.textContent() !== '') {
          await page.locator('.ProseMirror p').first().click();
          // End stops at the wrapped line's end, so the caret is put after the paragraph's last letter.
          await page.locator('.ProseMirror p').first().evaluate(el => { const r = document.createRange(); r.setStart(el.firstChild!, el.firstChild!.textContent!.length); r.collapse(true); const s = getSelection()!; s.removeAllRanges(); s.addRange(r); });
          await page.keyboard.press('Enter');
        }
        await expect(second).toHaveText('', { timeout: 1000 });
      }).toPass({ timeout: 10000 });
      await expect(plus).toBeVisible();
      await settled(page);
      const box = await rect(plus);
      const prose = await rect(page.locator('.ProseMirror'));
      const rail = await railBox(page);
      if (size.width === DESKTOP.width) expect(rail, 'the rail is open at 1440').not.toBeNull();
      if (rail) expect(overlap(box, rail), 'never on the rail').toBe(0);
      expect(box.x + box.width, 'never on the text').toBeLessThanOrEqual(prose.x);
      expect(prose.x - (box.x + box.width), 'right beside the line').toBeLessThanOrEqual(16);
      // Level with the empty line it opens a menu for.
      const caret = await page.evaluate(() => { const r = getSelection()!.getRangeAt(0).getClientRects()[0] ?? (getSelection()!.anchorNode as Element).getBoundingClientRect(); return { y: r.y, height: r.height }; });
      expect(Math.abs((box.y + box.height / 2) - (caret.y + caret.height / 2))).toBeLessThanOrEqual(12);
      if (size.width === DESKTOP.width) await shot(page, `empty-plus-1440-${scheme}.png`);
      await plus.click();
      const menu = page.locator('.writer-insert-menu');
      await expect(menu).toBeVisible();
      const m = await rect(menu);
      expect(m.x).toBeGreaterThanOrEqual(rail ? rail.x + rail.width : 8);
      expect(m.x + m.width).toBeLessThanOrEqual(size.width - 8);
      expect(m.y).toBeGreaterThanOrEqual(await headerBottom(page));
      expect(m.y + m.height).toBeLessThanOrEqual(size.height - 8);
    });
  }
});

test.describe('the desktop selection toolbar at the start of a line', () => {
  test('R11-F3 never lands on the open rail', async ({ browser }) => {
    const page = await openEditor(browser, DESKTOP);
    await page.locator('.ProseMirror p').first().click();
    await selectStart(page);
    const tools = formatBar(page);
    await expect(tools).toBeVisible();
    await settled(page);
    const box = await rect(tools);
    const rail = await railBox(page);
    expect(rail, 'the rail is open at 1440').not.toBeNull();
    expect(box.x).toBeGreaterThanOrEqual(rail!.x + rail!.width);
    expect(overlap(box, rail!)).toBe(0);
    expect(box.x + box.width).toBeLessThanOrEqual(DESKTOP.width - 8);
    expect(box.y).toBeGreaterThanOrEqual(await headerBottom(page));
    await shot(page, 'sel-toolbar-left-1440-light.png');
  });
});

test.describe('the ledger kind', () => {
  const cases = [
    { width: 1440, scheme: 'light', name: 'ledger-1440-kind-light.png' },
    { width: 1000, scheme: 'light', name: null },
    { width: 900, scheme: 'dark', name: null },
    { width: 768, scheme: 'light', name: 'ledger-768-kind-light.png' },
    { width: 768, scheme: 'dark', name: 'ledger-768-kind-dark.png' },
    { width: 760, scheme: 'light', name: null },
    { width: 390, scheme: 'light', name: 'ledger-390-kind-light.png' },
  ] as const;
  for (const { width, scheme, name } of cases) {
    test(`R11-F4 every row names its kind exactly once, ${width}px ${scheme}`, async ({ browser }) => {
      const page = await open(browser, `${lib.origin}/#/ledger`, { width, height: width < 760 ? 844 : 800 }, scheme);
      await expect(page.locator('tbody tr')).toHaveCount(15);
      await expect(page.getByRole('combobox', { name: '種類' })).toBeVisible();
      const rows = await page.locator('tbody tr').evaluateAll(trs => trs.map(tr => {
        const label = tr.querySelector('.cell-kind')!.textContent!.trim();
        const kindCell = tr.querySelector<HTMLElement>('.cell-kind')!;
        const inCell = getComputedStyle(kindCell).display !== 'none' && kindCell.getClientRects().length > 0;
        const scope = tr.querySelector('.cell-scope')!;
        const after = getComputedStyle(scope, '::after');
        const inScope = after.display !== 'none' && after.content.replace(/^"|"$/g, '') === label;
        return { label, inCell, inScope };
      }));
      for (const row of rows) expect(Number(row.inCell) + Number(row.inScope), `${row.label} is shown once`).toBe(1);
      const first = page.locator('tbody tr').first();
      if (rows[0].inScope) expect(await contrastOf(first.locator('.cell-scope'), '::after')).toBeGreaterThanOrEqual(4.5);
      else expect(await contrastOf(first.locator('.cell-kind'))).toBeGreaterThanOrEqual(4.5);
      // At 1440 the kind keeps its own column; between 761 and 1000 it sits under the scope; on a phone it reads scope · kind.
      expect(rows[0].inCell).toBe(width > 1000 || width <= 760);
      if (width > 760) expect((await rect(first.locator('td.ledger-body'))).width).toBeGreaterThanOrEqual(280);
      const scope = await rect(first.locator('.cell-scope'));
      expect(overlap(scope, await rect(first.locator('td.ledger-body')))).toBe(0);
      await noOverflow(page);
      if (name) await shot(page, name);
    });
  }
});

test.describe('disabled buttons', () => {
  for (const scheme of ['light', 'dark'] as const) {
    test(`R11-F5 read in the muted ink at full opacity and 開く waits for an address, ${scheme}`, async ({ browser }) => {
      const page = await openEditor(browser, DESKTOP, scheme);
      await page.locator('.ProseMirror p').first().click();
      const popover = await openLinkPopover(page);
      const openBtn = popover.getByRole('button', { name: '開く' });
      const unlink = popover.getByRole('button', { name: '外す' });
      await expect(popover.locator('input')).toHaveValue('');
      await expect(openBtn, 'nothing to open yet').toBeDisabled();
      await expect(unlink).toBeDisabled();
      const muted = await page.evaluate(() => { const probe = document.body.appendChild(document.createElement('i')); probe.style.color = 'var(--ink-muted)'; const c = getComputedStyle(probe).color; probe.remove(); return c; });
      for (const button of [openBtn, unlink]) {
        expect(await button.evaluate(el => getComputedStyle(el).opacity)).toBe('1');
        expect(await button.evaluate(el => getComputedStyle(el).color)).toBe(muted);
        expect(await button.evaluate(el => getComputedStyle(el).cursor)).toBe('not-allowed');
        expect(await contrastOf(button)).toBeGreaterThanOrEqual(4.5);
      }
      await popover.locator('input').fill('https://example.com');
      await expect(openBtn).toBeEnabled();
      await popover.locator('input').fill('   ');
      await expect(openBtn).toBeDisabled();
      await page.keyboard.press('Escape');

      // The selection toolbar on the dark bar: a disabled button keeps its muted ink at full opacity.
      await selectStart(page);
      const bold = formatBar(page).getByRole('button', { name: '太字' });
      await expect(bold).toBeVisible();
      await bold.evaluate(el => el.setAttribute('disabled', ''));
      expect(await bold.evaluate(el => getComputedStyle(el).opacity)).toBe('1');
      expect(await bold.evaluate(el => getComputedStyle(el).cursor)).toBe('not-allowed');
      expect(await contrastOf(bold)).toBeGreaterThanOrEqual(4.5);
      await bold.evaluate(el => el.removeAttribute('disabled'));

      // A kept block's apply button.
      await page.locator('.ProseMirror .protected-edit').first().click();
      const apply = page.locator('.ProseMirror .protected-apply');
      await expect(apply).toBeVisible();
      await apply.evaluate(el => el.setAttribute('disabled', ''));
      expect(await apply.evaluate(el => getComputedStyle(el).opacity)).toBe('1');
      expect(await apply.evaluate(el => getComputedStyle(el).color)).toBe(muted);
      expect(await apply.evaluate(el => getComputedStyle(el).cursor)).toBe('not-allowed');
      expect(await contrastOf(apply)).toBeGreaterThanOrEqual(4.5);
    });
  }

  test('PR #123 a disabled phone toolbar button never shows the pressed fill', async ({ browser }) => {
    const page = await openEditor(browser, { width: 390, height: 844 });
    await page.locator('.ProseMirror p').first().tap();
    const bold = page.locator('.writer-mobile-toolbar').getByRole('button', { name: '太字' });
    await expect(bold).toBeVisible();
    await bold.evaluate(el => { el.setAttribute('aria-pressed', 'true'); el.setAttribute('disabled', ''); });
    const look = await bold.evaluate(el => { const s = getComputedStyle(el); return { bg: s.backgroundColor, shadow: s.boxShadow, weight: s.fontWeight }; });
    expect(look.bg).toBe('rgba(0, 0, 0, 0)');
    expect(look.shadow).toBe('none');
    expect(Number(look.weight)).toBeLessThan(700);
  });
});

test.describe('a kept block being edited', () => {
  test('PR #123 typing never re-adds the window resize listener', async ({ browser }) => {
    const page = await openEditor(browser, DESKTOP);
    await page.locator('.ProseMirror .protected-edit').first().click();
    const field = page.locator('.ProseMirror .protected-text');
    await expect(field).toBeFocused();
    await page.evaluate(() => {
      const w = window as unknown as { __resizeAdds: number };
      w.__resizeAdds = 0;
      const add = window.addEventListener.bind(window);
      window.addEventListener = ((type: string, ...rest: unknown[]) => { if (type === 'resize') w.__resizeAdds += 1; return (add as (...a: unknown[]) => void)(type, ...rest); }) as typeof window.addEventListener;
    });
    const before = await field.evaluate(el => el.getBoundingClientRect().height);
    await page.keyboard.type('あいうえお'.repeat(1) + '\n'.repeat(6));
    expect(await page.evaluate(() => (window as unknown as { __resizeAdds: number }).__resizeAdds)).toBe(0);
    // The field still grows with what is typed.
    expect(await field.evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThan(before);
  });
});
