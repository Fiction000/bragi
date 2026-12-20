// Item 326: every view's top bar is the window's title bar. One 38px row with the sidebar's, room for the macOS traffic lights,
// blank space that drags the window and controls that do not, and a plain flat bar on the web and on a phone.
import { test, expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDecision, proposeDecision } from '@wle/core';
import { createEditorServer } from '../../server.mjs';

const LIGHTS_END = 73; // the right edge of the third light, measured in the real window
let origin = '';
let close = async () => {};

test.beforeAll(async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-titlebar-e2e-'));
  const drafts = path.join(tmp, 'drafts'), ledger = path.join(tmp, 'ledger'), proposals = path.join(tmp, 'proposals'), app = path.join(tmp, 'sample-app');
  for (const dir of [ledger, proposals, path.join(app, 'App')]) await mkdir(dir, { recursive: true });
  for (const [slug, title, medium] of [['a', '活版の見出しを画面で組むときの三つの約束と、そのあとに残った長い題名の原稿', 'ノート'], ['b', 'UI の引き算メモ', 'X']]) {
    const run = path.join(drafts, slug, 'editor-run');
    await mkdir(path.join(run, '05_final'), { recursive: true });
    await writeFile(path.join(run, '05_final', 'draft.md'), `# ${title}\n\n本文の段落です。\n\n${'もう一つの段落です。\n\n'.repeat(40)}`);
    await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify({ targets: [{ id: `${slug}-v1`, title, version: '第1稿', source: '05_final/draft.md', medium }] }));
  }
  const rule = { scope: 'global', medium: null, draft: null, kind: 'phrasing', source: 'a' };
  await createDecision(ledger, { ...rule, id: 'D-2026-12-20-rule-1', status: 'active', decided_by: '著者', decided_at: '2026-12-20', body: '主語を短く保つ。' });
  await proposeDecision(proposals, ledger, { ...rule, slug: 'p1', proposed_by: 'Bragi', body: '見出しは体言止めで揃える。' }, '2026-12-20');
  await copyFile(path.resolve('../../packages/store/test/fixtures/copy/sample-app.xcstrings'), path.join(app, 'App/Localizable.xcstrings'));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: app, stdio: 'ignore' });
  git('init', '--initial-branch=main'); git('add', '.'); git('commit', '-m', 'fixture');
  const server = await createEditorServer({
    draftsRoot: drafts, ledgerDir: ledger, proposalsDir: proposals, port: 0, github: null, taskNotesDir: null, author: '著者', storeDir: path.join(tmp, 'state'),
    copySources: [{ id: 'sample-ios', label: 'Sample iOS', adapter: 'xcstrings', repo: app, files: ['App/Localizable.xcstrings'], locales: ['ja', 'en'], github: { owner: 'example-org', repo: 'sample-app', base: 'main' } }],
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  close = async () => { await new Promise(r => server.close(r)); await rm(tmp, { recursive: true, force: true }); };
});
test.afterAll(() => close());

// The preload sets this attribute before the page runs; the layout reads nothing else to know it is the Mac app.
const asMacApp = (page: Page) => page.addInitScript(() => {
  const mark = () => document.documentElement?.setAttribute('data-desktop-platform', 'darwin');
  mark(); new MutationObserver(mark).observe(document, { childList: true });
});

const openCopy = async (page: Page) => {
  const menu = page.locator('.mhead-menu');
  if (await menu.isVisible()) await menu.click();
  await page.getByText('Sample iOS').last().click();
};
const VIEWS: [string, string, ((page: Page) => Promise<void>)?][] = [
  ['drafts', '#/'], ['done', '#/done'], ['archive', '#/archived'], ['rules', '#/ledger'], ['proposals', '#/proposals'], ['settings', '#/settings'],
  ['editor', '#/', async page => { await page.locator('.q-row[data-slug="a"] a.open').click(); await expect(page.locator('.ProseMirror')).toBeVisible(); }],
  ['UI copy', '#/', openCopy],
];

async function visit(page: Page, hash: string, then?: (page: Page) => Promise<void>) {
  await page.goto(`${origin}/?lang=ja${hash}`);
  await page.reload();
  await expect(page.locator('.titlebar').filter({ visible: true }).first()).toBeVisible();
  if (then) { await expect(page.locator('.q-row').first()).toBeVisible(); await then(page); await page.waitForTimeout(150); }
}

const readBars = (page: Page) => page.evaluate(() => {
  const region = (el: Element) => (getComputedStyle(el) as any).webkitAppRegion || getComputedStyle(el).getPropertyValue('-webkit-app-region');
  // A 1px box is a heading kept for screen readers only.
  const visible = (el: Element) => el.getBoundingClientRect().width > 1 && el.getBoundingClientRect().height > 1 && getComputedStyle(el).visibility !== 'hidden';
  const bars = [...document.querySelectorAll<HTMLElement>('.titlebar')].filter(visible);
  const controls = bars.flatMap(bar => [...bar.querySelectorAll<HTMLElement>('a, button, input, select, textarea, label, summary, [role="button"], [tabindex]:not([tabindex="-1"])')].filter(visible));
  return {
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    bars: bars.map(bar => {
      const r = bar.getBoundingClientRect(), s = getComputedStyle(bar);
      return { name: bar.className, top: r.top, height: r.height, left: r.left, right: r.right, rule: `${s.borderBottomWidth} ${s.borderBottomColor}`, ground: s.backgroundColor, region: region(bar), radius: s.borderRadius, shadow: s.boxShadow };
    }),
    controls: controls.map(el => { const r = el.getBoundingClientRect(); return { name: el.className || el.tagName, region: region(el), left: r.left, right: r.right, top: r.top, bottom: r.bottom }; }),
    texts: bars.flatMap(bar => [...bar.querySelectorAll<HTMLElement>('.titlebar-title, .masthead-brand')].filter(visible)).map(el => el.getBoundingClientRect().left),
    titles: bars.flatMap(bar => [...bar.querySelectorAll<HTMLElement>('.titlebar-title')].filter(visible)).map(el => { const s = getComputedStyle(el); return `${s.fontWeight} ${s.fontSize}`; }),
  };
});

for (const width of [1440, 1024, 860, 780]) {
  test(`macOS app, ${width}px: every view has one 38px bar at the window's top edge, clear of the lights`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await asMacApp(page);
    for (const [name, hash, then] of VIEWS) {
      await visit(page, hash, then);
      const { bars, controls, texts, titles, overflow } = await readBars(page);
      expect(bars.length, name).toBeGreaterThan(0);
      for (const bar of bars) {
        expect(bar, `${name}: ${bar.name}`).toMatchObject({ top: 0, height: 38, region: 'drag', radius: '0px', shadow: 'none' });
        // Narrow windows lay the view's actions over the menu bar: that layer is clear, so the bar's own hairline shows through.
        if (bar.ground === 'rgba(0, 0, 0, 0)') expect(bar.rule, name).toMatch(/^0px/);
        else expect(bar.rule, `${name}: one hairline along the window`).toBe(bars[0].rule);
      }
      expect(bars[0].left, name).toBe(0);
      expect(Math.max(...bars.map(b => b.right)), name).toBe(await page.evaluate(() => document.documentElement.clientWidth));
      expect(controls.length, name).toBeGreaterThan(0);
      for (const c of controls) {
        expect(c.region, `${name}: ${c.name} must not drag the window`).toBe('no-drag');
        expect(c.left, `${name}: ${c.name} clears the lights`).toBeGreaterThanOrEqual(LIGHTS_END + 4);
        expect(c.top, `${name}: ${c.name}`).toBeGreaterThanOrEqual(0);
        expect(c.bottom, `${name}: ${c.name}`).toBeLessThanOrEqual(38);
      }
      // A label holds its own checkbox; any other two controls keep apart, also where the actions lie over the menu bar.
      const apart = controls.filter(c => c.name !== 'INPUT').sort((a, b) => a.left - b.left);
      for (const [i, c] of apart.slice(1).entries()) expect(c.left, `${name}: ${c.name} over ${apart[i].name}`).toBeGreaterThanOrEqual(apart[i].right - 0.5);
      for (const left of texts) expect(left, `${name}: text clears the lights`).toBeGreaterThanOrEqual(LIGHTS_END + 4);
      for (const font of titles) expect(font, name).toBe('500 13px');
      expect(overflow, name).toBe(0);
    }
  });
}

test('macOS app: menus opened from the bar do not drag the window, and the bar stays while the page scrolls', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 700 });
  await asMacApp(page);
  await visit(page, '#/');
  await page.getByTestId('dash-display-trigger').click();
  const menu = await page.getByTestId('dash-display-menu').evaluate(el => [el, ...el.querySelectorAll('[role^="menuitem"]')].map(n => getComputedStyle(n).getPropertyValue('-webkit-app-region')));
  expect(new Set(menu)).toEqual(new Set(['no-drag']));
  await page.keyboard.press('Escape');
  await VIEWS[6][2]!(page);
  await page.evaluate(() => window.scrollTo(0, 600));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(300);
  expect((await readBars(page)).bars).toEqual([expect.objectContaining({ top: 0, height: 38 })]);
});

test('web, 1440px: the same flat 38px bar, with no room kept for lights and nothing that drags', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const [name, hash, then] of VIEWS) {
    await visit(page, hash, then);
    const { bars, controls, overflow } = await readBars(page);
    for (const bar of bars) {
      expect(bar, `${name}: ${bar.name}`).toMatchObject({ top: 0, height: 38, radius: '0px', shadow: 'none' });
      expect(bar.region, name).not.toBe('drag');
      expect(bar.rule, name).toBe(bars[0].rule);
    }
    expect(Math.min(...controls.map(c => c.left)), name).toBeLessThan(LIGHTS_END);
    expect(overflow, name).toBe(0);
  }
});

test('phone, 390px: no sideways scroll, and every control in the bar stays on the screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const [name, hash, then] of VIEWS) {
    await visit(page, hash, then);
    const { bars, controls, overflow } = await readBars(page);
    expect(overflow, name).toBe(0);
    expect(bars[0], name).toMatchObject({ top: 0, left: 0 });
    for (const c of controls) {
      expect(c.left, `${name}: ${c.name}`).toBeGreaterThanOrEqual(0);
      expect(c.right, `${name}: ${c.name}`).toBeLessThanOrEqual(390);
    }
  }
});

test('the chrome reads in one scale: sidebar, group heads, rows and their meta', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await visit(page, '#/');
  await expect(page.locator('.q-row').first()).toBeVisible();
  const read = (selector: string) => page.locator(selector).first().evaluate(el => { const s = getComputedStyle(el); return { font: `${s.fontWeight} ${s.fontSize}`, height: Math.round(el.getBoundingClientRect().height) }; });
  expect((await read('.titlebar-count')).font).toBe('400 12px');
  expect((await read('.side-group-head')).font).toBe('500 11px');
  expect(await read('a.side-item[data-view="done"]')).toEqual({ font: '450 12.5px', height: 28 });
  expect((await read('.q-title')).font).toBe('450 13px');
  expect((await read('.q-row')).height).toBe(36);
  expect((await read('.q-time')).font).toBe('400 11.5px');
  const action = await read('[data-testid="dash-display-trigger"]');
  expect(action).toEqual({ font: '500 12px', height: 26 });
});

test('closing the search leaves no ring around the page', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await visit(page, '#/');
  await expect(page.locator('.q-row').first()).toBeVisible();
  const outline = await page.locator('main.dash').evaluate((el: HTMLElement) => { el.focus(); return [document.activeElement === el, getComputedStyle(el).outlineStyle]; });
  expect(outline).toEqual([true, 'none']);
});

for (const lang of ['ja', 'en']) {
  test(`the sidebar names the app-copy section UI (${lang})`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${origin}/?lang=${lang}#/`);
    await expect(page.locator('nav.side .side-group-toggle')).toHaveText('UI');
    await expect(page.locator('nav.side')).not.toContainText('画面の文言');
    await expect(page.getByRole('button', { name: 'UI', exact: true })).toBeVisible();
  });
}
