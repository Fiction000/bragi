// Regression suite for Phase 2 Plan 2 (A+C Hybrid) subtraction redesign.
import { test, expect } from '@playwright/test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDecision, proposeDecision } from '@wle/core';
import { createEditorServer } from '../../server.mjs';

let tmp: string;
let server: any;
let origin: string;

async function setupFixture() {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-plan2-e2e-'));
  const drafts = path.join(tmp, 'drafts');
  const ledger = path.join(tmp, 'ledger');
  const proposals = path.join(tmp, 'proposals');
  await mkdir(drafts, { recursive: true });
  await mkdir(ledger, { recursive: true });
  await mkdir(proposals, { recursive: true });

  const now = Date.now();
  const mediums = ['X', 'Zenn', 'garden.example', 'エッセイ'];
  for (let i = 0; i < 16; i++) {
    const slug = `draft-${String(i + 1).padStart(2, '0')}`;
    const dir = path.join(drafts, slug, 'editor-run');
    await mkdir(path.join(dir, '05_final', 'editor', 'main-v1'), { recursive: true });
    const medium = mediums[i % mediums.length];
    const title = `原稿タイトル ${i + 1}：静かな設計の検証`;
    const body = `# ${title}\n\n最初の段落です。余白と密度のバランスを確かめます。\n\n二つ目の段落です。変更の記録も確認します。\n`;
    await writeFile(path.join(dir, 'editor-targets.json'), JSON.stringify({
      ...(i % 3 === 0 ? { selection: 'all' } : {}),
      targets: [
        { id: 'main-v1', title, medium, version: 'review', source: '05_final/article.md' },
        ...(i % 3 === 0 ? [{ id: 'sub-v1', title: `${title}（要約）`, medium, version: 'review', source: '05_final/article.md' }] : []),
      ],
    }));
    await writeFile(path.join(dir, '05_final', 'article.md'), body);
    await writeFile(path.join(dir, '05_final', 'editor', 'main-v1', 'nat-final.md'), body);
    await writeFile(path.join(dir, '05_final', 'editor', 'main-v1', 'nat-notes.json'), '[]\n');
    if (i % 3 === 0) {
      await mkdir(path.join(dir, '05_final', 'editor', 'sub-v1'), { recursive: true });
      await writeFile(path.join(dir, '05_final', 'editor', 'sub-v1', 'nat-final.md'), body);
      await writeFile(path.join(dir, '05_final', 'editor', 'sub-v1', 'nat-notes.json'), '[]\n');
      await writeFile(path.join(dir, '05_final', 'editor', 'sub-v1', 'finished.json'), JSON.stringify({ finishedAt: new Date(now - i * 60_000).toISOString(), changedBlocks: 0, notes: 0, unchanged: true }));
    }
  }

  for (let i = 0; i < 6; i++) {
    await createDecision(ledger, {
      id: `D-2026-12-13-rule-${i + 1}`,
      scope: i === 0 ? 'global' : i % 2 === 0 ? 'medium' : 'draft',
      medium: i % 2 === 0 && i !== 0 ? 'エッセイ' : null,
      draft: i % 2 === 1 ? 'draft-01' : null,
      kind: i % 2 === 0 ? 'phrasing' : 'structure',
      status: 'active',
      decided_by: '著者',
      decided_at: '2026-12-13',
      source: 'draft-01',
      body: `判断ルール ${i + 1}：主語を短く保ち、不要な前置きを置かない。`,
    });
  }

  for (let i = 0; i < 5; i++) {
    await proposeDecision(proposals, ledger, {
      slug: `prop-${i + 1}`,
      proposed_by: 'Bragi',
      scope: i === 0 ? 'draft' : 'medium',
      draft: i === 0 ? 'draft-01' : null,
      medium: i === 0 ? null : 'エッセイ',
      kind: i % 2 === 0 ? 'phrasing' : 'structure',
      source: 'draft-01',
      body: `採否候補 ${i + 1}：段落の結びを体言止めや短い断定で締める。`,
      evidence: [{ before: '〜ということになるのかもしれない。', after: '〜になる。' }],
    }, '2026-12-13');
  }

  server = await createEditorServer({ draftsRoot: drafts, ledgerDir: ledger, port: 0, github: null, taskNotesDir: null });
  origin = `http://127.0.0.1:${server.address().port}`;
}

test.beforeEach(setupFixture);
test.afterEach(async () => {
  await new Promise(r => server.close(r));
  await rm(tmp, { recursive: true, force: true });
});

test('tokens, two-inbox sidebar, and 1-line high-density list meet Plan 2 (A+C) targets', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/?lang=ja`);
  await expect(page.locator('.q-row')).toHaveCount(16);

  // --hair token in light and dark modes
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--hair').trim().toLowerCase())).toBe('#e4ded2');
  await page.emulateMedia({ colorScheme: 'dark' });
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--hair').trim().toLowerCase())).toBe('#2e2924');
  await page.emulateMedia({ colorScheme: 'light' });

  // No obsidian masthead; 220px sunken sidebar with zero right border
  await expect(page.locator('.shell-masthead')).toHaveCount(0);
  const side = page.locator('nav.side');
  const sideMetrics = await side.evaluate(el => ({
    width: Math.round(el.getBoundingClientRect().width),
    borderRight: getComputedStyle(el).borderRightWidth,
    y: Math.round(el.getBoundingClientRect().top),
  }));
  expect(sideMetrics).toEqual({ width: 220, borderRight: '0px', y: 0 });

  // Primary view: ONLY 2 attention inboxes + collapsed Library + Settings footer
  await expect(side.locator('a.side-item[data-view]')).toHaveCount(3);
  await expect(side.locator('a.side-item[data-view="mine"]')).toBeVisible();
  await expect(side.locator('a.side-item[data-view="proposals"]')).toBeVisible();
  await expect(side.locator('a.side-item[data-view="settings"]')).toBeVisible();
  await expect(side.getByTestId('side-library-toggle')).toHaveAttribute('aria-expanded', 'false');
  await expect(side.locator('a.side-item[data-view="ledger"]')).toHaveCount(0);

  // Expanding Library persists across reload
  await side.getByTestId('side-library-toggle').click();
  await expect(side.locator('a.side-item[data-view="ledger"]')).toBeVisible();
  await page.reload();
  await expect(side.getByTestId('side-library-toggle')).toHaveAttribute('aria-expanded', 'true');
  await expect(side.locator('a.side-item[data-view="ledger"]')).toBeVisible();

  // Closing Library, then navigating directly to #/ledger auto-opens it
  await side.getByTestId('side-library-toggle').click();
  await expect(side.getByTestId('side-library-toggle')).toHaveAttribute('aria-expanded', 'false');
  await page.goto(`${origin}/?lang=ja#/ledger`);
  await expect(side.getByTestId('side-library-toggle')).toHaveAttribute('aria-expanded', 'true');
  await expect(side.locator('a.side-item[data-view="ledger"]')).toHaveAttribute('aria-current', 'page');

  // List metrics: 1440x900 first row Y <= 115px and visible rows >= 13 in flat sort (and compact in grouped view)
  await page.goto(`${origin}/?lang=ja`);
  await expect(page.locator('.q-go')).toHaveCount(0);
  await expect(page.locator('.q-row .q-ring')).toHaveCount(16);
  const groupedFirstY = (await page.locator('.q-row').first().boundingBox())!.y;
  expect(groupedFirstY).toBeLessThanOrEqual(115);

  await page.getByRole('button', { name: '更新順' }).click();
  const flatMetrics = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('.q-row')].map(r => r.getBoundingClientRect());
    const visible = rows.filter(r => r.top >= 0 && r.bottom <= window.innerHeight).length;
    return { firstY: Math.round(rows[0].top), visible, height: Math.round(rows[0].height) };
  });
  expect(flatMetrics.firstY).toBeLessThanOrEqual(115);
  expect(flatMetrics.visible).toBeGreaterThanOrEqual(13);
  expect(flatMetrics.height).toBeLessThanOrEqual(46);

  // Zero border-left accent bands on rows or sidebar links
  const leftBorders = await page.evaluate(() => [...document.querySelectorAll('.side-item, .q-row')].filter(el => parseFloat(getComputedStyle(el).borderLeftWidth) > 0).length);
  expect(leftBorders).toBe(0);
});

test('editor paper bar, closed-by-default right inspector, Plan C proposals, Plan A ledger, and 390px overflow checks', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/?lang=ja`);
  await page.locator('.q-row[data-slug="draft-01"] a.open').click();
  await expect(page.locator('.ProseMirror')).toBeVisible();

  // Editor paper top bar (no obsidian bar, no persistent tip)
  const topStyle = await page.locator('header.top').evaluate(el => ({
    h: Math.round(el.getBoundingClientRect().height),
    bg: getComputedStyle(el).backgroundColor,
  }));
  expect(topStyle.h).toBe(52);
  expect(topStyle.bg).toBe('rgb(246, 243, 236)');
  await expect(page.locator('.editor-tip')).toHaveCount(0);

  // Right inspector starts closed, opens on toggle, persists across reload, switches tabs
  const toggle = page.getByTestId('inspector-toggle');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId('judgments-rail')).toHaveCount(0);
  await toggle.click();
  const rail = page.getByTestId('judgments-rail');
  await expect(rail).toBeVisible();
  await expect(rail).toHaveAttribute('aria-label', '判断と変更のパネル');
  const tabJudgments = rail.getByRole('tab', { name: /適用中の判断/ });
  const tabChanges = rail.getByRole('tab', { name: /変更/ });
  await expect(tabJudgments).toHaveAttribute('aria-controls', 'insp-panel-judgments');
  await expect(rail.locator('#insp-panel-judgments')).toHaveAttribute('aria-labelledby', 'insp-tab-judgments');
  // draft-01 receives the 1 global rule + 3 draft-specific rules (4 active judgments)
  await expect(rail.locator('li[data-decision-id]')).toHaveCount(4);
  await tabChanges.click();
  await expect(tabChanges).toHaveAttribute('aria-controls', 'insp-panel-changes');
  await expect(rail.locator('#insp-panel-changes')).toHaveAttribute('aria-labelledby', 'insp-tab-changes');
  await expect(rail.locator('.insp-empty')).toBeVisible();
  await page.reload();
  await expect(page.getByTestId('judgments-rail')).toBeVisible();
  // Escape respects defaultPrevented from inner overlays/popovers
  await page.evaluate(() => {
    const blockOnce = (e: KeyboardEvent) => { if (e.key === 'Escape') e.preventDefault(); };
    window.addEventListener('keydown', blockOnce, { capture: true, once: true });
  });
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('judgments-rail')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('judgments-rail')).toHaveCount(0);
  await expect(toggle).toBeFocused();

  // Plan C proposals: master-detail with only 1 adopt + 1 skip button, j/k/a/s keyboard triage
  await page.goto(`${origin}/?lang=ja#/proposals`);
  await expect(page.locator('li.cand-row')).toHaveCount(5);
  await expect(page.getByRole('button', { name: '採る' })).toHaveCount(1);
  await expect(page.getByRole('button', { name: '見送る' })).toHaveCount(1);
  await expect(page.getByTestId('cand-detail')).toBeVisible();
  await page.keyboard.press('j');
  await expect(page.locator('li.cand-row').nth(1)).toHaveAttribute('aria-current', 'true');
  await page.keyboard.press('k');
  await expect(page.locator('li.cand-row').first()).toHaveAttribute('aria-current', 'true');
  await page.keyboard.press('s');
  await expect(page.locator('.cand-toast')).toContainText('見送りました');
  await expect(page.locator('li.cand-row')).toHaveCount(4);

  // Plan A ledger: tr-only rules, <= 45 bordered elements, 1-line scope chip with full title
  await page.goto(`${origin}/?lang=ja#/ledger`);
  await expect(page.locator('.decision-table tbody tr')).toHaveCount(6);
  const borderedCells = await page.evaluate(() => [...document.querySelectorAll('.decision-table th, .decision-table td')].filter(el => parseFloat(getComputedStyle(el).borderBottomWidth) > 0).length);
  expect(borderedCells).toBe(0);
  const firstChip = page.locator('.decision-table .scope-chip').first();
  await expect(firstChip).toHaveAttribute('title', /.+/);

  // Settings: language and theme visual labels are aria-hidden so h2 is not double-announced
  await page.goto(`${origin}/?lang=ja#/settings`);
  await expect(page.locator('[data-section="language"] .settings-name')).toHaveAttribute('aria-hidden', 'true');
  await expect(page.locator('[data-section="theme"] .settings-name')).toHaveAttribute('aria-hidden', 'true');

  // 390px mobile zero horizontal overflow across all main routes + SR h1 kept on proposals
  await page.setViewportSize({ width: 390, height: 844 });
  for (const hash of ['', '#/proposals', '#/ledger', '#/settings']) {
    await page.goto(`${origin}/?lang=ja${hash}`);
    await expect(page.locator('main:visible').first()).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `390px overflow on ${hash || '#/'}`).toBeLessThanOrEqual(0);
    if (hash === '#/proposals') {
      const h1 = page.getByRole('heading', { level: 1, name: /採否待ち/ });
      await expect(h1).toHaveCount(1);
    }
  }
});
