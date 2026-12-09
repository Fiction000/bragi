// The welcome screen as a two-page spread: the paper page's column sits centred both ways at desktop sizes, and no
// size, theme or recovery notice makes the page scroll sideways. Also the range step of a large vault.
// Screenshots are written only when BRAGI_EVIDENCE_DIR is set.
import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error a plain .mjs fixture shared with the unit tests
import { stopServer } from '../fixtures/stop-server.mjs';

let tmp: string, home: string, server: ChildProcess, origin: string;

async function start(config?: object) {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-welcome-e2e-')));
  home = path.join(tmp, 'home');
  const bin = path.join(tmp, 'bin');
  const file = path.join(home, 'Library', 'Bragi', 'bragi.config.json');
  await mkdir(path.dirname(file), { recursive: true });
  await mkdir(bin);
  await writeFile(path.join(bin, 'claude'), '#!/bin/sh\nexit 0\n');
  await chmod(path.join(bin, 'claude'), 0o755);
  if (config) await writeFile(file, JSON.stringify(config));
  server = spawn(process.execPath, [path.resolve('server.mjs'), '--desktop', '--port', '0'], { env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, TMPDIR: tmp, BRAGI_CONFIG: file }, stdio: ['ignore', 'pipe', 'pipe'] });
  let errors = '';
  server.stderr!.on('data', d => { errors += d; });
  origin = await new Promise((resolve, reject) => {
    server.stdout!.on('data', d => { const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(String(d)); if (m) resolve(m[1]); });
    server.on('exit', code => reject(new Error(`server exited ${code}: ${errors}`)));
  });
}
const missingFolder = () => ({ layout: 'plain', vault: path.join(home, 'notes'), drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', agent: 'claude', lang: 'ja' });

test.afterEach(async () => { await stopServer(server); await rm(tmp, { recursive: true, force: true }); });

async function settle(page: Page) {
  await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => {}))));
}
async function shot(page: Page, name: string) {
  if (!process.env.BRAGI_EVIDENCE_DIR) return;
  await mkdir(process.env.BRAGI_EVIDENCE_DIR, { recursive: true });
  await settle(page);
  await page.screenshot({ path: path.join(process.env.BRAGI_EVIDENCE_DIR, `${name}.png`) });
}
async function noSidewaysScroll(page: Page) {
  const widths = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, view: window.innerWidth, pane: (() => { const p = document.querySelector('.setup-pane'); return p ? p.scrollWidth - p.clientWidth : 0; })() }));
  expect(widths.doc, 'document width').toBeLessThanOrEqual(widths.view);
  expect(widths.pane, 'paper page width').toBeLessThanOrEqual(0);
}
// Gaps between the paper page and its column: left/right of the body, and above the step bar / below the last line.
async function gaps(page: Page) {
  await settle(page);
  return page.evaluate(() => {
    const pane = document.querySelector('.setup-pane')!.getBoundingClientRect();
    const top = document.querySelector('.setup-top')!.getBoundingClientRect();
    const body = document.querySelector('.setup-body')!.getBoundingClientRect();
    return { left: body.left - pane.left, right: pane.right - body.right, above: top.top - pane.top, below: pane.bottom - body.bottom, stepLeft: top.left - pane.left, fits: document.documentElement.scrollHeight <= window.innerHeight };
  });
}

const DESKTOP = [{ width: 1180, height: 780 }, { width: 1440, height: 900 }, { width: 1920, height: 1080 }];

for (const viewport of DESKTOP) {
  test(`at ${viewport.width}×${viewport.height} the welcome column is centred on the paper page`, async ({ page }) => {
    await start();
    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto(origin);
    await expect(page.getByRole('heading', { name: 'どこで書いていますか' })).toBeVisible();
    const g = await gaps(page);
    expect(Math.abs(g.left - g.right), JSON.stringify(g)).toBeLessThanOrEqual(12);
    expect(Math.abs(g.stepLeft - g.left), 'the step bar heads the same column').toBeLessThanOrEqual(1);
    expect(g.fits, 'the entry step fits without scrolling').toBe(true);
    expect(Math.abs(g.above - g.below), JSON.stringify(g)).toBeLessThanOrEqual(12);
    expect(g.above, 'not crammed at the top').toBeGreaterThan(48);
    await noSidewaysScroll(page);
    await shot(page, `welcome-${viewport.width}x${viewport.height}-dark`);
    if (viewport.width === 1180) {
      await page.emulateMedia({ colorScheme: 'light' });
      await shot(page, 'welcome-1180x780-light');
    }
  });
}

test('the recovery notice keeps the column centred and the column width', async ({ page }) => {
  await start();
  await stopServer(server);
  await start(missingFolder());
  await page.setViewportSize({ width: 1180, height: 780 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(origin);
  const notice = page.locator('.setup-recovery');
  await expect(notice).toBeVisible();
  const g = await gaps(page);
  expect(Math.abs(g.left - g.right), JSON.stringify(g)).toBeLessThanOrEqual(12);
  if (g.fits) expect(Math.abs(g.above - g.below), JSON.stringify(g)).toBeLessThanOrEqual(12);
  const [noticeBox, sampleBox] = [await notice.boundingBox(), await page.locator('.setup-sample-card').boundingBox()];
  expect(Math.abs(noticeBox!.width - sampleBox!.width), 'the notice spans the column like the sample card').toBeLessThanOrEqual(1);
  await noSidewaysScroll(page);
  await shot(page, 'welcome-recovery-1180x780-dark');
});

const SIZES = [{ width: 1920, height: 1080 }, { width: 1440, height: 900 }, { width: 1180, height: 780 }, { width: 820, height: 1180 }, { width: 390, height: 844 }];
for (const recovery of [false, true]) {
  test(`no size or theme scrolls the ${recovery ? 'recovery ' : ''}welcome sideways`, async ({ page }) => {
    await start();
    if (recovery) { await stopServer(server); await start(missingFolder()); }
    await page.goto(origin);
    await expect(page.getByRole('heading', { name: 'どこで書いていますか' })).toBeVisible();
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      for (const size of SIZES) {
        await page.setViewportSize(size);
        await noSidewaysScroll(page);
        if (!recovery && scheme === 'light' && size.width === 390) await shot(page, 'welcome-390');
      }
    }
  });
}

test('a vault with forty folders: the range step starts empty, ticks all and none, and keeps its footer in view', async ({ page }) => {
  await start();
  const vault = path.join(home, 'Main');
  await mkdir(path.join(vault, '.obsidian'), { recursive: true });
  await Promise.all(Array.from({ length: 40 }, async (_, i) => {
    const dir = path.join(vault, `Folder ${String(i + 1).padStart(2, '0')}`);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'note.md'), `# Note ${i + 1}\n`);
  }));
  await page.setViewportSize({ width: 1180, height: 780 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(origin);
  await page.getByRole('radio', { name: 'Obsidian' }).check();
  await page.getByRole('textbox', { name: 'フォルダのパス' }).fill(vault);
  await page.getByRole('button', { name: '次へ' }).click();
  await expect(page.getByRole('heading', { name: '記事として扱うフォルダを選ぶ' })).toBeVisible();
  const boxes = page.locator('.setup-table input[type="checkbox"]');
  await expect(boxes).toHaveCount(40);
  await expect(page.locator('.setup-table input[type="checkbox"]:checked')).toHaveCount(0);
  await expect(page.getByText('0 フォルダを選択中', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'この範囲で進む' })).toBeDisabled();
  const g = await gaps(page);
  expect(Math.abs(g.left - g.right), JSON.stringify(g)).toBeLessThanOrEqual(12);
  await noSidewaysScroll(page);
  await shot(page, 'step2-scope-empty-1180x780-dark');

  await page.getByRole('button', { name: 'すべて選択' }).click();
  await expect(page.locator('.setup-table input[type="checkbox"]:checked')).toHaveCount(40);
  await expect(page.getByText('40 フォルダを選択中', { exact: true })).toBeVisible();
  await expect(page.getByText('40 本が一覧に並びます', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'すべて選択' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'この範囲で進む' })).toBeEnabled();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect(page.locator('.setup-foot')).toBeInViewport({ ratio: 1 });
  await expect(page.locator('.setup-top')).toBeInViewport({ ratio: 1 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await shot(page, 'step2-scope-selected-1180x780-dark');

  await page.getByRole('button', { name: '選択を解除' }).click();
  await expect(page.locator('.setup-table input[type="checkbox"]:checked')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '選択を解除' })).toBeDisabled();
});

// The views start a fixed gutter from the sidebar (Figma IA-1, IA-3) and never run into the window's right edge.
test('drafts, ledger and settings keep their gutter from the sidebar and room on the right at desktop sizes', async ({ page }) => {
  await start();
  await page.setViewportSize({ width: 1180, height: 780 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(origin);
  await page.getByRole('button', { name: /まずサンプルで試す/ }).click();
  await page.getByRole('button', { name: 'Bragi を始める' }).click();
  await expect(page.getByRole('heading', { level: 1, name: /の番|書いている/ })).toBeVisible();
  await noSidewaysScroll(page);
  await shot(page, 'drafts-1180x780-dark');
  for (const [hash, heading] of [['', /^書いている/], ['#/ledger', /^判断台帳$/], ['#/settings', /^設定$/]] as const) {
    await page.goto(`${origin}/${hash}`);
    await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
    for (const viewport of DESKTOP) {
      await page.setViewportSize(viewport);
      const g = await page.evaluate(() => {
        const frame = document.querySelector('.shell-main')!.getBoundingClientRect();
        const boxes = [...document.querySelectorAll('.shell-main main *')].map(e => e.getBoundingClientRect()).filter(r => r.width > 0 && r.height > 0);
        return { left: Math.min(...boxes.map(r => r.left)) - frame.left, right: frame.right - Math.max(...boxes.map(r => r.right)) };
      });
      expect(g.left, `${heading} ${viewport.width}: ${JSON.stringify(g)}`).toBeGreaterThanOrEqual(24);
      // Settings is one centred column; the drafts and the ledger hang from the sidebar.
      if (hash === '#/settings') expect(Math.abs(g.left - g.right), `${heading} ${viewport.width}: ${JSON.stringify(g)}`).toBeLessThanOrEqual(12);
      else expect(g.left, `${heading} ${viewport.width}: ${JSON.stringify(g)}`).toBeLessThanOrEqual(60);
      expect(g.right, `${heading} ${viewport.width}: ${JSON.stringify(g)}`).toBeGreaterThanOrEqual(24);
      await noSidewaysScroll(page);
    }
  }
});
