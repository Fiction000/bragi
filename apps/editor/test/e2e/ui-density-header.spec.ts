// Regression suite for item 315 (Option A):
// Linear-grade UI density, 13px system sans-serif chrome (serif editor preserved),
// single search entry + top-right Display/Sort popover, deduplicated 1-indicator row status,
// and tightened left sidebar proportions.
import { test, expect } from '@playwright/test';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDecision, proposeDecision } from '@wle/core';
import { createEditorServer } from '../../server.mjs';

const DAY_MS = 86_400_000;

async function makeFixture({ github = null as any } = {}) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-item315-e2e-'));
  let server: Awaited<ReturnType<typeof createEditorServer>> | null = null;
  try {
  const drafts = path.join(tmp, 'drafts');
  const ledger = path.join(tmp, 'ledger');
  const proposals = path.join(tmp, 'proposals');
  await mkdir(drafts, { recursive: true });
  await mkdir(ledger, { recursive: true });
  await mkdir(proposals, { recursive: true });

  const now = Date.now();
  const stamp = async (file: string, hoursAgo: number) => {
    const d = new Date(now - hoursAgo * 3_600_000);
    await utimes(file, d, d);
  };

  const items = [
    { slug: 'review-pr-unknown', title: 'Bragi のリスト密度とヘッダー設計メモ', medium: 'garden.example', hoursAgo: 1, pr: 161 },
    { slug: 'review-pr-unknown-2', title: '日本語 UI クロームと明朝体エディターの役割分担', medium: 'garden.example', hoursAgo: 2, pr: 164 },
    { slug: 'review-plain', title: '2026年の制作ログまとめ', medium: 'garden.example', hoursAgo: 4 },
    { slug: 'zenn-pr-unknown', title: 'GitHub Actions のテスト高速化記録', medium: 'Zenn', hoursAgo: 3, pr: 172 },
    { slug: 'zenn-clean-review', title: 'SQLite FTS5 でローカル検索を組む', medium: 'Zenn', hoursAgo: 6 },
    { slug: 'x-memo', title: 'UI の引き算メモ', medium: 'X', hoursAgo: 5 },
    { slug: 'note-essay', title: '活版印刷と画面の罫線', medium: 'ノート', hoursAgo: 8 },
    { slug: 'other-draft', title: '掲載先未定の下書き', medium: null, hoursAgo: 10 },
    { slug: 'clean-writing', title: '書きかけのクリーン下書き', medium: 'Vault Guide', hoursAgo: 7, writingOnly: true },
  ];

  for (const item of items) {
    const dir = path.join(drafts, item.slug);
    if (item.writingOnly) {
      await mkdir(dir, { recursive: true });
      const brief = path.join(dir, 'brief.md');
      await writeFile(brief, `# ${item.title}\n\n執筆中メモ。\n`);
      if (item.medium) await writeFile(path.join(dir, 'article.yaml'), `medium: ${JSON.stringify(item.medium)}\n`);
      await stamp(brief, item.hoursAgo);
      continue;
    }
    const runDir = path.join(dir, 'editor-run');
    await mkdir(path.join(runDir, '05_final'), { recursive: true });
    const target: Record<string, unknown> = {
      id: `${item.slug}-v1`,
      title: item.title,
      version: '第1稿',
      source: '05_final/draft.md',
    };
    if (item.medium !== null) target.medium = item.medium;
    await writeFile(path.join(runDir, 'editor-targets.json'), JSON.stringify({ targets: [target] }));
    const md = path.join(runDir, '05_final', 'draft.md');
    await writeFile(md, `# ${item.title}\n\n静かな明朝体の本文段落です。\n\n## 小見出し\n\n二つ目の段落です。\n`);
    const brief = path.join(dir, 'brief.md');
    await writeFile(brief, `# ${item.title}\n`);
    if (item.pr) {
      await writeFile(path.join(dir, 'article.yaml'), `repo: example/site\npr: [${item.pr}]\n`);
    }
    await stamp(md, item.hoursAgo);
    await stamp(brief, item.hoursAgo);
    await stamp(path.join(runDir, 'editor-targets.json'), item.hoursAgo);
  }

  // Done item with PR (for connected/disconnected GitHub tests)
  {
    const dir = path.join(drafts, 'done-open-pr');
    const runDir = path.join(dir, 'editor-run');
    const edDir = path.join(runDir, '05_final', 'editor', 't1');
    await mkdir(edDir, { recursive: true });
    const md = path.join(runDir, '05_final', 'draft.md');
    await writeFile(md, '# オープン PR の完了記事\n\n本文。\n');
    await writeFile(path.join(runDir, 'editor-targets.json'), JSON.stringify({
      targets: [{ id: 't1', title: 'オープン PR の完了記事', medium: 'Zenn', version: 'v1', source: '05_final/draft.md' }],
    }));
    await writeFile(path.join(edDir, 'finished.json'), JSON.stringify({ finishedAt: new Date(now - DAY_MS).toISOString() }));
    await writeFile(path.join(dir, 'article.yaml'), 'repo: example/site\npr: [201]\n');
  }

  await createDecision(ledger, {
    id: 'D-2026-12-20-rule-1',
    scope: 'global',
    medium: null,
    draft: null,
    kind: 'phrasing',
    status: 'active',
    decided_by: '著者',
    decided_at: '2026-12-20',
    source: 'review-pr-unknown',
    body: '主語を短く保つ。',
  });
  await proposeDecision(proposals, ledger, {
    slug: 'prop-1',
    proposed_by: 'Bragi',
    scope: 'global',
    draft: null,
    medium: null,
    kind: 'phrasing',
    source: 'review-pr-unknown',
    body: '見出しは体言止めで揃える。',
  }, '2026-12-20');

  server = await createEditorServer({
    draftsRoot: drafts,
    ledgerDir: ledger,
    proposalsDir: proposals,
    port: 0,
    github,
    taskNotesDir: null,
    author: '著者',
  });
  const liveServer = server;
  const origin = `http://127.0.0.1:${liveServer.address().port}`;
  return {
    origin,
    close: async () => {
      await new Promise(r => liveServer.close(r));
      await rm(tmp, { recursive: true, force: true });
    },
  };
  } catch (err) {
    if (server) await new Promise(r => server!.close(r));
    await rm(tmp, { recursive: true, force: true });
    throw err;
  }
}

test('Option A typography, density, sidebar tightening, and serif editor preservation', async ({ page }) => {
  const fx = await makeFixture();
  const errors: string[] = [];
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('pageerror', err => errors.push(err.message));

  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${fx.origin}/?lang=ja`);
    await expect(page.locator('.q-row')).toHaveCount(9);

    const metrics = await page.evaluate(() => {
      const side = document.querySelector<HTMLElement>('nav.side')!;
      const sideBrand = document.querySelector<HTMLElement>('nav.side .side-brand')!;
      const sideItem = document.querySelector<HTMLElement>('nav.side a.side-item')!;
      const dashHead = document.querySelector<HTMLElement>('.dash-head')!;
      const viewTitle = document.querySelector<HTMLElement>('.dash-view-title')!;
      const rows = [...document.querySelectorAll<HTMLElement>('.q-row')];
      const title = rows[0].querySelector<HTMLElement>('.q-title')!;
      const meta = document.querySelector<HTMLElement>('.q-meta')!;
      const time = rows[0].querySelector<HTMLElement>('.q-time')!;
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        sidebarWidth: Math.round(side.getBoundingClientRect().width),
        sidebarBrandHeight: Math.round(sideBrand.getBoundingClientRect().height),
        sidebarItemHeight: Math.round(sideItem.getBoundingClientRect().height),
        sidebarFontFamily: getComputedStyle(sideItem).fontFamily,
        sidebarFontSize: parseFloat(getComputedStyle(sideItem).fontSize),
        mainHeaderHeight: Math.round(dashHead.getBoundingClientRect().height),
        headerFontFamily: getComputedStyle(viewTitle).fontFamily,
        rowHeights: rows.map(r => Math.round(r.getBoundingClientRect().height)),
        rowTitleFontFamily: getComputedStyle(title).fontFamily,
        rowTitleFontSize: parseFloat(getComputedStyle(title).fontSize),
        rowMetaFontSize: parseFloat(getComputedStyle(meta).fontSize),
        rowTimeFontFamily: getComputedStyle(time).fontFamily,
        rowTimeFontSize: parseFloat(getComputedStyle(time).fontSize),
      };
    });

    expect(metrics.overflow).toBeLessThanOrEqual(0);
    // Sidebar proportions
    expect(metrics.sidebarWidth).toBeGreaterThanOrEqual(210);
    expect(metrics.sidebarWidth).toBeLessThanOrEqual(220);
    expect(metrics.sidebarBrandHeight).toBeGreaterThanOrEqual(40);
    expect(metrics.sidebarBrandHeight).toBeLessThanOrEqual(44);
    expect(metrics.sidebarItemHeight).toBeGreaterThanOrEqual(28);
    expect(metrics.sidebarItemHeight).toBeLessThanOrEqual(30);
    expect(metrics.sidebarFontSize).toBe(13);

    // Main header & row density
    expect(metrics.mainHeaderHeight).toBeGreaterThanOrEqual(40);
    expect(metrics.mainHeaderHeight).toBeLessThanOrEqual(44);
    for (const h of metrics.rowHeights) {
      expect(h).toBeGreaterThanOrEqual(36);
      expect(h).toBeLessThanOrEqual(40);
    }
    expect(metrics.rowTitleFontSize).toBe(13);
    expect(metrics.rowMetaFontSize).toBeGreaterThanOrEqual(11.5);
    expect(metrics.rowMetaFontSize).toBeLessThanOrEqual(12);
    expect(metrics.rowTimeFontSize).toBeGreaterThanOrEqual(11.5);
    expect(metrics.rowTimeFontSize).toBeLessThanOrEqual(12);

    // System sans-serif on UI chrome (no Bodoni Moda / Shippori Mincho / Noto Sans JP)
    for (const fam of [metrics.sidebarFontFamily, metrics.headerFontFamily, metrics.rowTitleFontFamily, metrics.rowTimeFontFamily]) {
      expect(fam).toMatch(/-apple-system|Hiragino Sans|sans-serif/i);
      expect(fam).not.toMatch(/Bodoni Moda|Shippori Mincho|Noto Sans JP/i);
    }

    // Open a draft into the prose editor: body prose MUST preserve Serif (Shippori Mincho)
    await page.locator('.q-row[data-slug="review-pr-unknown"] a.open').click();
    await expect(page.locator('.ProseMirror')).toBeVisible();
    const editorMetrics = await page.evaluate(() => {
      const pm = document.querySelector<HTMLElement>('.ProseMirror')!;
      const p = document.querySelector<HTMLElement>('.ProseMirror p')!;
      const h1 = document.querySelector<HTMLElement>('.ProseMirror h1')!;
      const back = document.querySelector<HTMLElement>('.top .masthead-back')!;
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        proseFamily: getComputedStyle(pm).fontFamily,
        pFamily: getComputedStyle(p).fontFamily,
        h1Family: getComputedStyle(h1).fontFamily,
        chromeFamily: getComputedStyle(back).fontFamily,
      };
    });
    expect(editorMetrics.overflow).toBeLessThanOrEqual(0);
    expect(editorMetrics.proseFamily).toMatch(/Shippori Mincho|Hiragino Mincho ProN/i);
    expect(editorMetrics.proseFamily).not.toMatch(/sans-serif|-apple-system|Hiragino Sans/i);
    expect(editorMetrics.pFamily).toMatch(/Shippori Mincho|Hiragino Mincho ProN/i);
    expect(editorMetrics.pFamily).not.toMatch(/sans-serif|-apple-system|Hiragino Sans/i);
    expect(editorMetrics.h1Family).toMatch(/Shippori Mincho|Hiragino Mincho ProN/i);
    expect(editorMetrics.h1Family).not.toMatch(/sans-serif|-apple-system|Hiragino Sans/i);
    expect(editorMetrics.chromeFamily).toMatch(/-apple-system|Hiragino Sans|sans-serif/i);
    expect(editorMetrics.chromeFamily).not.toMatch(/Mincho|Bodoni|Noto Sans JP/i);
    expect(errors).toEqual([]);
  } finally {
    await fx.close();
  }
});

test('Header consolidation: single search entry (sidebar/Cmd+K/slash), no すべての原稿 subtitle, Display/Sort popover keyboard & ARIA', async ({ page }) => {
  const fx = await makeFixture();
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${fx.origin}/?lang=ja`);
    await expect(page.locator('.q-row')).toHaveCount(9);

    // Zero duplicate search input in header at rest; zero すべての原稿 subtitle; zero inline 3-way sort buttons
    await expect(page.locator('.dash-head .dash-find input')).toHaveCount(0);
    await expect(page.getByTestId('dash-mobile-search')).toBeHidden();
    await expect(page.locator('.dash-all-switch')).toHaveCount(0);
    await expect(page.locator('.dash-head .dash-sort button')).toHaveCount(0);
    await expect(page.getByTestId('side-search')).toBeVisible();

    // Display / Sort trigger button & popover keyboard + ARIA flow
    const trigger = page.getByTestId('dash-display-trigger');
    await expect(trigger).toBeVisible();
    await expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');

    // Keyboard open with Enter
    await trigger.focus();
    await page.keyboard.press('Enter');
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const menu = page.getByTestId('dash-display-menu');
    await expect(menu).toBeVisible();
    await expect(menu).toHaveAttribute('role', 'menu');
    await expect(menu.getByRole('group', { name: '並べ替え' })).toBeVisible();

    const radios = menu.locator('[role="menuitemradio"]');
    await expect(radios).toHaveCount(3);
    await expect(radios.nth(0)).toHaveAttribute('aria-checked', 'true');
    await expect(radios.nth(0)).toBeFocused();

    // ArrowDown -> select 更新順 with Enter -> closes and returns focus to trigger
    await page.keyboard.press('ArrowDown');
    await expect(radios.nth(1)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(menu).toHaveCount(0);
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(trigger).toBeFocused();
    await expect(page.locator('.q-group')).toHaveCount(0);

    // Reopen with Space -> active option is 更新順 -> Escape closes and returns focus to trigger
    await page.keyboard.press('Space');
    await expect(menu).toBeVisible();
    await expect(radios.nth(1)).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(trigger).toBeFocused();

    // Click open -> click outside closes cleanly
    await trigger.click();
    await expect(menu).toBeVisible();
    await page.locator('.dash-view-title').click();
    await expect(menu).toHaveCount(0);

    // `/` shortcut opens on-demand search, filters list, 1st Escape clears, 2nd Escape closes
    await page.keyboard.press('/');
    const searchBox = page.getByRole('searchbox', { name: '原稿を検索' });
    await expect(searchBox).toBeVisible();
    await expect(searchBox).toBeFocused();
    await searchBox.fill('SQLite');
    await expect(page.locator('.q-row')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(searchBox).toHaveValue('');
    await expect(searchBox).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.locator('.dash-search-bar')).toHaveCount(0);
    // Closing search bar restores focus to sidebar search trigger instead of dropping to document.body
    await expect(page.getByTestId('side-search')).toBeFocused();

    // `⌘K` / sidebar search trigger opens search too
    await page.keyboard.press('ControlOrMeta+k');
    await expect(searchBox).toBeVisible();
    await expect(searchBox).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.locator('.dash-search-bar')).toHaveCount(0);
    await expect(page.getByTestId('side-search')).toBeFocused();

    // Regression: returning to a view with a saved search query keeps searchOpen synced so clearing
    // the query never unmounts the input mid-edit or drops focus to document.body.
    await page.keyboard.press('/');
    await expect(searchBox).toBeFocused();
    await searchBox.fill('Zenn');
    await expect(page.locator('.q-row')).toHaveCount(2);
    // Switch to Done view (no search text) -> bar hides
    await page.locator('nav.side a[data-view="done"]').click();
    await expect(page.locator('.dash-search-bar')).toHaveCount(0);
    // Return to Drafts view -> bar reappears with saved 'Zenn'
    await page.locator('nav.side a[data-view="mine"]').click();
    await expect(searchBox).toBeVisible();
    await expect(searchBox).toHaveValue('Zenn');
    // Click in-field clear button -> input MUST stay mounted & focused and accept new typing
    await page.locator('.dash-search-bar .ledger-find-clear').click();
    await expect(searchBox).toBeVisible();
    await expect(searchBox).toBeFocused();
    await expect(searchBox).toHaveValue('');
    await page.keyboard.type('X');
    await expect(searchBox).toHaveValue('X');
    // First Escape clears text (keeping bar open), second Escape closes bar and restores focus
    await page.keyboard.press('Escape');
    await expect(searchBox).toBeVisible();
    await expect(searchBox).toHaveValue('');
    await page.keyboard.press('Escape');
    await expect(page.locator('.dash-search-bar')).toHaveCount(0);
    await expect(page.getByTestId('side-search')).toBeFocused();

    // Mobile 390px: zero horizontal overflow, 1-tap mobile search, and Display button has clean vertical clearance inside .dash-head
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${fx.origin}/?lang=ja`);
    await expect(page.locator('.q-row').first()).toBeVisible();
    const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(mobileOverflow).toBeLessThanOrEqual(0);
    const mobileClearance = await page.evaluate(() => {
      const head = document.querySelector<HTMLElement>('.dash-head')!.getBoundingClientRect();
      const btn = document.querySelector<HTMLElement>('[data-testid="dash-display-trigger"]')!.getBoundingClientRect();
      return { topGap: btn.top - head.top, bottomGap: head.bottom - btn.bottom };
    });
    expect(mobileClearance.topGap).toBeGreaterThanOrEqual(4);
    expect(mobileClearance.bottomGap).toBeGreaterThanOrEqual(4);
    const mobileSearch = page.getByTestId('dash-mobile-search');
    await expect(mobileSearch).toBeVisible();
    await mobileSearch.click();
    await expect(page.getByRole('searchbox', { name: '原稿を検索' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.locator('.dash-search-bar')).toHaveCount(0);
    await expect(mobileSearch).toBeFocused();
  } finally {
    await fx.close();
  }
});

test('Row metadata deduplication: never shows both 確認が必要 and 要確認, and suppresses PR 状態不明 spam', async ({ page }) => {
  const fx = await makeFixture({ github: null });
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${fx.origin}/?lang=ja`);
    await expect(page.locator('.q-row')).toHaveCount(9);

    // Row with awaiting-confirm + unknown PR #161 (GitHub disconnected):
    // shows ONLY 確認が必要, NEVER 要確認, NEVER PR #161 状態不明 inline
    const prRow = page.locator('.q-row[data-slug="review-pr-unknown"]');
    const prMeta = prRow.locator('.q-meta');
    await expect(prMeta).toContainText('確認が必要');
    await expect(prMeta).not.toContainText('要確認');
    await expect(prMeta).not.toContainText('状態不明');
    await expect(prMeta).not.toContainText('PR #161');
    // Unknown PR note is calmly tucked in tooltip title AND PR link remains reachable in row ⋯ menu
    const tooltip = await prMeta.locator('[title]').first().getAttribute('title');
    expect(tooltip ?? '').toContain('PR #161');
    await prRow.hover();
    await prRow.locator('.q-row-menu-trigger').click();
    const prLink = prRow.locator('.row-menu-list a[role="menuitem"]');
    await expect(prLink).toHaveText('PR #161 を開く');
    await expect(prLink).toHaveAttribute('href', 'https://github.com/example/site/pull/161');
    await page.keyboard.press('Escape');

    // No row anywhere on Drafts shows duplicate 確認が必要 + 要確認 or 状態不明 spam
    const allRowTexts = await page.locator('.q-row').allInnerTexts();
    for (const text of allRowTexts) {
      expect(text).not.toContain('状態不明');
      expect(text.includes('確認が必要') && text.includes('要確認')).toBe(false);
    }

    // Clean writing draft shows zero status badges
    const cleanRow = page.locator('.q-row[data-slug="clean-writing"]');
    await expect(cleanRow.locator('.q-meta')).toHaveCount(0);

    // Desktop right-edge alignment: status labels (確認が必要) across rows with and without hidden PR links
    // share the exact same right-edge X coordinate (within 1px), and timestamps share the exact same right-edge X.
    const plainRow = page.locator('.q-row[data-slug="review-plain"]');
    const prMetaRight = (await prRow.locator('.q-meta').boundingBox())!;
    const plainMetaRight = (await plainRow.locator('.q-meta').boundingBox())!;
    expect(Math.abs((prMetaRight.x + prMetaRight.width) - (plainMetaRight.x + plainMetaRight.width))).toBeLessThanOrEqual(1);
    const prTimeBox = (await prRow.locator('.q-time').boundingBox())!;
    const plainTimeBox = (await plainRow.locator('.q-time').boundingBox())!;
    expect(Math.abs((prTimeBox.x + prTimeBox.width) - (plainTimeBox.x + plainTimeBox.width))).toBeLessThanOrEqual(1);

    // Done row with only unknown PR (status === null): attaches tooltipNotes to draft title link AND exposes PR URL in row ⋯ menu
    await page.goto(`${fx.origin}/?lang=ja#/done`);
    const donePrRow = page.locator('.q-row[data-slug="done-open-pr"]');
    await expect(donePrRow).toBeVisible();
    await expect(donePrRow.locator('.q-meta')).toHaveCount(0);
    const titleTooltip = await donePrRow.locator('a.open').getAttribute('title');
    expect(titleTooltip ?? '').toContain('PR #201');
    await donePrRow.hover();
    await donePrRow.locator('.q-row-menu-trigger').click();
    const donePrLink = donePrRow.locator('.row-menu-list a[role="menuitem"]');
    await expect(donePrLink).toHaveText('PR #201 を開く');
    await expect(donePrLink).toHaveAttribute('href', 'https://github.com/example/site/pull/201');
  } finally {
    await fx.close();
  }
});
