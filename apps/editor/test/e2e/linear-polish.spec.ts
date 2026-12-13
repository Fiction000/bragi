// Regression suite for item 208: Linear-grade sidebar slimming, quiet icon-only refresh,
// :focus-visible-only focus rings (zero mouse-click white border), and slim 40-48px list density.
import { test, expect } from '@playwright/test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDecision, proposeDecision } from '@wle/core';
import { createEditorServer } from '../../server.mjs';

let tmp: string;
let server: any;
let origin: string;

test.beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-item208-e2e-'));
  const drafts = path.join(tmp, 'drafts');
  const ledger = path.join(tmp, 'ledger');
  const proposals = path.join(tmp, 'proposals');
  await mkdir(drafts, { recursive: true });
  await mkdir(ledger, { recursive: true });
  await mkdir(proposals, { recursive: true });

  const mediums = ['SNS（X）', 'Zenn', 'note', 'garden.example'];
  for (let i = 0; i < 8; i++) {
    const slug = `draft-${String(i + 1).padStart(2, '0')}`;
    const dir = path.join(drafts, slug, 'editor-run');
    await mkdir(path.join(dir, '05_final'), { recursive: true });
    const title = `原稿タイトル ${i + 1}：Linear 密度の検証用ロングタイトルテキスト`;
    await writeFile(path.join(dir, 'editor-targets.json'), JSON.stringify({
      targets: [{ id: 'main-v1', title, medium: mediums[i % mediums.length], version: 'v1', source: '05_final/article.md' }],
    }));
    await writeFile(path.join(dir, '05_final', 'article.md'), `# ${title}\n\n本文です。\n`);
  }

  await createDecision(ledger, {
    id: 'D-2026-12-14-rule-1',
    scope: 'global',
    medium: null,
    draft: null,
    kind: 'phrasing',
    status: 'active',
    decided_by: '著者',
    decided_at: '2026-12-14',
    source: 'draft-01',
    body: '主語を短く保つ。',
  });
  await proposeDecision(proposals, ledger, {
    slug: 'prop-1',
    proposed_by: 'Bragi',
    scope: 'global',
    draft: null,
    medium: null,
    kind: 'phrasing',
    source: 'draft-01',
    body: '見出しは体言止めで揃える。',
    evidence: [{ before: '〜について説明します', after: '〜の説明' }],
  }, '2026-12-14');

  server = await createEditorServer({
    draftsRoot: drafts,
    ledgerDir: ledger,
    proposalsDir: proposals,
    port: 0,
    github: null,
    taskNotesDir: null,
    author: '著者',
  });
  origin = `http://127.0.0.1:${server.address().port}`;
});

test.afterEach(async () => {
  await new Promise(r => server.close(r));
  await rm(tmp, { recursive: true, force: true });
});

test('slim Linear-grade sidebar: 28px items, 12.5-13px type, 14px icons, flat search, borderless library, neutral active highlight, icon-only refresh', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const scheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto(`${origin}/?lang=ja`);
    await expect(page.locator('.q-row')).toHaveCount(8);

    const side = page.locator('.shell-frame > nav.side');
    const brand = side.locator('.side-brand');

    // Pillar 2: zero visible "に読み込み" timestamp text in sidebar header; quiet 14px refresh icon button with aria-label & title
    await expect(brand).not.toContainText('に読み込み');
    const reload = brand.locator('button.shell-synced.is-button');
    await expect(reload).toBeVisible();
    await expect(reload).toHaveText('');
    await expect(reload).toHaveAttribute('aria-label', /最終読み込み: \d{2}:\d{2}（再読み込み）/);
    await expect(reload).toHaveAttribute('title', /最終読み込み: \d{2}:\d{2}（再読み込み）/);
    const reloadIconBox = await reload.locator('svg.shell-synced-icon').boundingBox();
    expect(Math.round(reloadIconBox!.width)).toBe(14);
    expect(Math.round(reloadIconBox!.height)).toBe(14);

    // Pillar 1: sidebar item metrics, 14px icons, flat transparent search, borderless library toggle, subtle neutral active highlight
    const metrics = await side.evaluate(nav => {
      const activeItem = nav.querySelector<HTMLElement>('a.side-item[aria-current="page"]')!;
      const search = nav.querySelector<HTMLElement>('.side-search')!;
      const lib = nav.querySelector<HTMLElement>('.side-library-toggle')!;
      const icon = activeItem.querySelector<SVGElement>('.side-icon')!;
      const parseAlpha = (color: string) => {
        const slash = color.match(/\/\s*([\d.]+)\s*\)/);
        if (slash) return parseFloat(slash[1]);
        const rgba = color.match(/rgba?\([^,]+,[^,]+,[^,]+(?:,\s*([\d.]+))?\)/);
        if (!rgba) return 1;
        return rgba[1] === undefined ? 1 : parseFloat(rgba[1]);
      };
      return {
        itemHeight: Math.round(activeItem.getBoundingClientRect().height),
        itemFontSize: parseFloat(getComputedStyle(activeItem).fontSize),
        itemBorder: getComputedStyle(activeItem).borderTopWidth,
        activeBg: getComputedStyle(activeItem).backgroundColor,
        activeAlpha: parseAlpha(getComputedStyle(activeItem).backgroundColor),
        searchHeight: Math.round(search.getBoundingClientRect().height),
        searchFontSize: parseFloat(getComputedStyle(search).fontSize),
        searchBg: getComputedStyle(search).backgroundColor,
        searchBorder: getComputedStyle(search).borderTopWidth,
        libHeight: Math.round(lib.getBoundingClientRect().height),
        libFontSize: parseFloat(getComputedStyle(lib).fontSize),
        libBorder: getComputedStyle(lib).borderTopWidth,
        iconW: Math.round(icon.getBoundingClientRect().width),
        iconH: Math.round(icon.getBoundingClientRect().height),
        iconStroke: icon.getAttribute('stroke-width'),
      };
    });

    expect(metrics.itemHeight, `${scheme} item height`).toBeLessThanOrEqual(32);
    expect(metrics.itemHeight, `${scheme} item height`).toBeGreaterThanOrEqual(26);
    expect(metrics.itemFontSize, `${scheme} item font-size`).toBeGreaterThanOrEqual(12.5);
    expect(metrics.itemFontSize, `${scheme} item font-size`).toBeLessThanOrEqual(13);
    expect(metrics.itemBorder).toBe('0px');
    // Subtle neutral highlight (~6-8% opacity), NOT an opaque brown/amber pill
    expect(metrics.activeAlpha, `${scheme} active bg alpha`).toBeGreaterThanOrEqual(0.05);
    expect(metrics.activeAlpha, `${scheme} active bg alpha`).toBeLessThanOrEqual(0.1);

    expect(metrics.searchHeight).toBeLessThanOrEqual(32);
    expect(metrics.searchFontSize).toBeGreaterThanOrEqual(12.5);
    expect(metrics.searchFontSize).toBeLessThanOrEqual(13);
    expect(metrics.searchBg).toBe('rgba(0, 0, 0, 0)');
    expect(metrics.searchBorder).toBe('0px');

    expect(metrics.libHeight).toBeLessThanOrEqual(32);
    expect(metrics.libFontSize).toBeGreaterThanOrEqual(12.5);
    expect(metrics.libFontSize).toBeLessThanOrEqual(13);
    expect(metrics.libBorder).toBe('0px');

    expect(metrics.iconW).toBe(14);
    expect(metrics.iconH).toBe(14);
    expect(metrics.iconStroke).toBe('1.25');

    // Pillar 4: list row height 40-48px on 1440px desktop, thin section header bands, zero horizontal overflow
    const listMetrics = await page.evaluate(() => {
      const rows = [...document.querySelectorAll<HTMLElement>('.q-row')];
      const bands = [...document.querySelectorAll<HTMLElement>('.q-group-toggle')];
      return {
        rowHeights: rows.map(r => Math.round(r.getBoundingClientRect().height)),
        bandHeight: Math.round(bands[0].getBoundingClientRect().height),
        bandBg: getComputedStyle(bands[0]).backgroundColor,
        paperBg: getComputedStyle(document.body).backgroundColor,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    for (const h of listMetrics.rowHeights) {
      expect(h, `${scheme} row height`).toBeGreaterThanOrEqual(40);
      expect(h, `${scheme} row height`).toBeLessThanOrEqual(48);
    }
    expect(listMetrics.bandHeight).toBeGreaterThanOrEqual(28);
    expect(listMetrics.bandHeight).toBeLessThanOrEqual(36);
    expect(listMetrics.bandBg).not.toBe(listMetrics.paperBg);
    expect(listMetrics.overflow).toBeLessThanOrEqual(0);
  }
});

test('mouse click on > ライブラリ and sidebar items leaves zero outline/border, while keyboard Tab activates :focus-visible', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(`${origin}/?lang=ja`);
  await expect(page.locator('.q-row')).toHaveCount(8);

  const side = page.locator('.shell-frame > nav.side');
  const lib = side.getByTestId('side-library-toggle');

  // Mouse click on > ライブラリ: zero focus ring / outline / border, even after a modifier key press
  await lib.click();
  await expect(lib).toHaveAttribute('aria-expanded', 'true');
  const afterLibClick = await lib.evaluate(el => {
    const s = getComputedStyle(el);
    return {
      outlineStyle: s.outlineStyle,
      borderWidth: s.borderWidth,
      boxShadow: s.boxShadow,
      focusVisible: el.matches(':focus-visible'),
    };
  });
  expect(afterLibClick).toEqual({
    outlineStyle: 'none',
    borderWidth: '0px',
    boxShadow: 'none',
    focusVisible: false,
  });

  // Mouse click on a sidebar nav item: zero focus ring / outline / border
  const proposals = side.locator('a.side-item[data-view="proposals"]');
  await proposals.click();
  await expect(proposals).toHaveAttribute('aria-current', 'page');
  const afterNavClick = await proposals.evaluate(el => {
    const s = getComputedStyle(el);
    return {
      outlineStyle: s.outlineStyle,
      borderWidth: s.borderWidth,
      boxShadow: s.boxShadow,
      focusVisible: el.matches(':focus-visible'),
    };
  });
  expect(afterNavClick).toEqual({
    outlineStyle: 'none',
    borderWidth: '0px',
    boxShadow: 'none',
    focusVisible: false,
  });

  // Keyboard Tab navigation MUST activate :focus-visible with a clear outline ring
  let hitLibWithFocusVisible = false;
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab');
    const state = await page.evaluate(() => {
      const a = document.activeElement as HTMLElement | null;
      if (!a) return null;
      const s = getComputedStyle(a);
      return {
        testId: a.getAttribute('data-testid'),
        focusVisible: a.matches(':focus-visible'),
        outlineStyle: s.outlineStyle,
        outlineWidth: parseFloat(s.outlineWidth),
      };
    });
    if (state?.testId === 'side-library-toggle') {
      expect(state.focusVisible).toBe(true);
      expect(state.outlineStyle).toBe('solid');
      expect(state.outlineWidth).toBeGreaterThanOrEqual(2);
      hitLibWithFocusVisible = true;
      break;
    }
  }
  expect(hitLibWithFocusVisible, 'keyboard Tab must reach side-library-toggle with :focus-visible ring').toBe(true);
});

test('PR #160 hover-dismiss and undo toast remain intact on slim rows, and 390px mobile has zero overflow in light & dark', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(`${origin}/?lang=ja`);

  const row = page.locator('.q-row[data-slug="draft-01"]');
  const dismiss = row.locator('button.q-dismiss');
  await dismiss.hover();
  await expect(dismiss.locator('.q-dismiss-check')).toHaveCSS('opacity', '1');
  await dismiss.click();
  await expect(row).toHaveCount(0);
  const toast = page.getByTestId('archive-toast');
  await expect(toast).toBeVisible();
  await toast.getByRole('button', { name: '元に戻す' }).click();
  await expect(row).toHaveCount(1);

  // 390px mobile dark & light zero overflow
  await page.setViewportSize({ width: 390, height: 844 });
  for (const scheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto(`${origin}/?lang=ja`);
    await expect(page.locator('.q-row').first()).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `390px ${scheme} overflow`).toBeLessThanOrEqual(0);
  }
});
