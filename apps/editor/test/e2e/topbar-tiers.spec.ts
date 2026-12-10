import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';

// The editor masthead reads in three tiers: a quiet save status, soft secondary controls, and one primary.
// Screenshots are written only when BRAGI_EVIDENCE_DIR is set; BRAGI_EVIDENCE_PREFIX names them (before / after).
const EVIDENCE = process.env.BRAGI_EVIDENCE_DIR;
const PREFIX = process.env.BRAGI_EVIDENCE_PREFIX ?? 'after';
const fixture = path.resolve('test/fixtures/run');
const ARTICLE = '# 朝の散歩\n\n最初の段落です。川辺へ出る前の静かな道を歩きます。\n\n二つ目の段落です。\n';

let server: Awaited<ReturnType<typeof createEditorServer>> | undefined;
let tmp: string | undefined;
let port = 0;
const contexts: BrowserContext[] = [];

test.beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-topbar-'));
  const run = path.join(tmp, 'run');
  await cp(fixture, run, { recursive: true });
  await writeFile(path.join(run, '05_final', 'walk.md'), ARTICLE);
  await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify({ targets: [{ id: 'walk', title: '朝の散歩', medium: 'Zenn', version: 'draft', source: '05_final/walk.md' }] }));
  server = await createEditorServer({ run, port: 0 });
  const address = server.address();
  port = typeof address === 'object' && address ? address.port : 0;
});

test.afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.close();
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
  server = undefined;
  if (tmp) await rm(tmp, { recursive: true, force: true });
  tmp = undefined;
});

async function openEdited(browser: Browser, colorScheme: 'light' | 'dark', viewport = { width: 1280, height: 720 }): Promise<Page> {
  const context = await browser.newContext({ viewport, colorScheme, deviceScaleFactor: 2 });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await page.locator('.ProseMirror p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('追記');
  await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 5000 });
  await page.locator('.ProseMirror').blur();
  await page.mouse.move(640, 500);
  return page;
}

async function shoot(page: Page, name: string, full = false) {
  if (!EVIDENCE) return;
  await mkdir(EVIDENCE, { recursive: true });
  await page.waitForTimeout(250);
  const file = path.join(EVIDENCE, `${PREFIX}-${name}.png`);
  if (full) await page.screenshot({ path: file, clip: { x: 0, y: 0, width: page.viewportSize()!.width, height: 120 } });
  else await page.locator('.top').screenshot({ path: file });
}

type Box = { height: number; radius: string; weight: string; bg: string; shadow: string; border: string; tag: string };
const look = (page: Page, selector: string) => page.locator(selector).evaluate((el): Box => {
  const s = getComputedStyle(el), r = el.getBoundingClientRect();
  return { height: Math.round(r.height), radius: s.borderTopLeftRadius, weight: s.fontWeight, bg: s.backgroundColor, shadow: s.boxShadow, border: `${s.borderTopWidth} ${s.borderTopStyle} ${s.borderTopColor}`, tag: el.tagName };
});

for (const scheme of ['dark', 'light'] as const) {
  test(`${scheme}: save status is quiet text, secondary controls share one soft shape, the primary stands apart`, async ({ browser }) => {
    const page = await openEdited(browser, scheme);
    await shoot(page, scheme);

    const status = await look(page, '.top .save-state');
    expect(status.tag).toBe('SPAN');
    expect(status.bg).toBe('rgba(0, 0, 0, 0)');

    const legend = await look(page, '.top .diff-legend-trigger');
    const source = await look(page, '.top .source-toggle');
    const menu = await look(page, '.top .mobile-menu-trigger');
    const finish = await look(page, '.top .finish-primary');
    for (const control of [legend, source, menu, finish]) {
      expect(control.height).toBe(legend.height);
      expect(control.radius).toBe(legend.radius);
    }
    expect(source.weight).toBe(legend.weight);
    // No wireframe boxes at rest: secondaries carry no outline border.
    for (const control of [legend, source, menu]) expect(control.border.startsWith('0px')).toBe(true);
    // The primary is the only filled light surface, with a lift the secondaries do not have.
    expect(finish.bg).not.toBe(source.bg);
    expect(finish.shadow).not.toBe('none');
    expect(source.shadow).toBe('none');

    // 原文 on reads as on by tone, not by a border.
    await page.getByTestId('source-toggle').click();
    await expect(page.getByTestId('source-toggle')).toHaveAttribute('aria-pressed', 'true');
    // The pointer still rests on it after the click: on must not fall back to the hover tint.
    const toggleBg = async () => { await page.waitForTimeout(200); return (await look(page, '.top .source-toggle')).bg; };
    const pressedUnderPointer = await toggleBg();
    await page.mouse.move(640, 500);
    const pressedAlone = await toggleBg();
    expect(pressedAlone).not.toBe(source.bg);
    expect(pressedUnderPointer).toBe(pressedAlone);
    expect((await look(page, '.top .source-toggle')).border.startsWith('0px')).toBe(true);
    await page.locator('.top .mobile-menu-trigger').hover();
    await shoot(page, `${scheme}-active`);

    // Every control shows a focus ring from the keyboard.
    await page.getByTestId('source-toggle').focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    const ring = await page.getByTestId('source-toggle').evaluate(el => getComputedStyle(el).outlineStyle);
    expect(ring).toBe('solid');
  });
}

test('390px: the bar fits its title row and status row with no overflow', async ({ browser }) => {
  const page = await openEdited(browser, 'dark', { width: 390, height: 844 });
  await shoot(page, 'mobile-390', true);
  const fit = await page.locator('.top').evaluate(top => {
    const bar = top.getBoundingClientRect();
    const out = [...top.querySelectorAll('*')].filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.left < bar.left - 1 || r.right > bar.right + 1); }).map(el => el.className);
    const finish = top.querySelector('.finish-primary') as HTMLElement | null;
    const status = top.querySelector('.save-state') as HTMLElement;
    const title = top.querySelector('.doc-title') as HTMLElement;
    return { out, titleFits: title.scrollHeight <= title.clientHeight + 1, scroll: document.documentElement.scrollWidth, finishVisible: Boolean(finish && finish.offsetParent), statusH: status.getBoundingClientRect().height };
  });
  expect(fit.out).toEqual([]);
  expect(fit.scroll).toBeLessThanOrEqual(390);
  // F1: on a phone the save state sits on its own status row under the hairline, one 36px line.
  expect(fit.statusH).toBeLessThanOrEqual(36);
  // The softer controls must not squeeze the title past its two lines.
  expect(fit.titleFits).toBe(true);
});
