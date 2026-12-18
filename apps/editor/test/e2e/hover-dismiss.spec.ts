import { test, expect } from '@playwright/test';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';

let server: any, tmp: string, drafts: string, origin: string;

async function writeRun(
  articleDir: string,
  runName: string,
  targets: Array<{ id: string; title: string; medium?: string; finished?: boolean; edited?: boolean; finishedAt?: string }>,
  opts: { selection?: 'any' | 'all'; listedAt?: Date } = {},
) {
  const runDir = path.join(articleDir, runName);
  await mkdir(runDir, { recursive: true });
  const listingPath = path.join(runDir, 'editor-targets.json');
  await writeFile(listingPath, JSON.stringify({
    ...(opts.selection ? { selection: opts.selection } : {}),
    targets: targets.map(t => ({
      id: t.id,
      title: t.title,
      medium: t.medium ?? 'SNS（X）',
      version: 'v1',
      source: `05_final/${t.id}.md`,
    })),
  }, null, 2));
  if (opts.listedAt) await utimes(listingPath, opts.listedAt, opts.listedAt);
  for (const t of targets) {
    const src = path.join(runDir, '05_final', `${t.id}.md`);
    await mkdir(path.dirname(src), { recursive: true });
    await writeFile(src, `# ${t.title}\n\n本文です。\n`);
    if (t.finished || t.edited) {
      const ed = path.join(runDir, '05_final', 'editor', t.id);
      await mkdir(ed, { recursive: true });
      await writeFile(path.join(ed, 'nat-final.md'), `# ${t.title}\n\n編集済み本文です。\n`);
      if (t.finished) {
        await writeFile(path.join(ed, 'finished.json'), JSON.stringify({
          id: t.id,
          finishedAt: t.finishedAt ?? '2026-12-12T06:43:43.000Z',
        }));
      }
    }
  }
}

test.beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-item204-e2e-'));
  drafts = path.join(tmp, 'drafts');
  await mkdir(drafts, { recursive: true });

  // 1. Genuinely pending single-target draft (stays in author queue)
  await writeRun(path.join(drafts, 'pending-note'), 'editor-run-v1', [
    { id: 'note-1', title: 'App Store画像導入 3日間のデータ分解', medium: 'note', finished: false },
  ]);

  // 2. Genuinely pending multi-target draft with explicit selection="all" & 1/2 done (stays in author queue, shows 1/2)
  await writeRun(path.join(drafts, 'repo-batch'), 'editor-run-v1', [
    { id: 'page-1', title: '公式サイトLP：構成案 1/2', medium: 'LP', finished: true },
    { id: 'page-2', title: '公式サイトLP：構成案 2/2', medium: 'LP', finished: false },
  ]);
  await writeFile(path.join(drafts, 'repo-batch', 'article.yaml'), 'medium: LP\nrepo: example/site\n');

  // 3. Genuinely pending in-progress draft (edited nat-final.md, 0/2 finished -> stays in author queue)
  await writeRun(path.join(drafts, 'zenn-in-progress'), 'editor-run-v2', [
    { id: 'zenn-main', title: 'Bragi OSS 公開ローンチ記事（Zenn 技術版）', medium: 'Zenn', finished: false, edited: true },
    { id: 'x-thread', title: 'Bragi OSS X 告知スレッド', medium: 'SNS（X）', finished: false },
  ]);

  // 4. Completed non-repo multi-target WITHOUT selection/optional (real bug #1 -> must leave author queue!)
  await writeRun(path.join(drafts, 'mcp-watch-done'), 'editor-run', [
    { id: 'x-thread-5', title: 'MCPウォッチ #8：MCP Apps X 5投スレッド', medium: 'SNS（X）', finished: true },
    { id: 'x-reply-sources', title: 'MCPウォッチ #8：任意 6ポスト目（返信案）', medium: 'SNS（X）', finished: false },
  ]);

  // 5. Older versioned run confirmed AFTER untouched newer run was listed (real bug #2 -> must leave author queue!)
  await writeRun(path.join(drafts, 'site-version-race'), 'editor-run-v3', [
    { id: 'all', title: 'example.org 改稿 v3', medium: 'Site', finished: true, edited: true, finishedAt: '2026-12-12T12:47:02.000Z' },
  ], { listedAt: new Date('2026-12-12T09:19:16.000Z') });
  await writeRun(path.join(drafts, 'site-version-race'), 'editor-run-v4', [
    { id: 'all', title: 'example.org 改稿 v4', medium: 'Site', finished: false },
  ], { listedAt: new Date('2026-12-12T12:44:34.000Z') });

  server = await createEditorServer({ draftsRoot: drafts, port: 0, github: null, taskNotesDir: null });
  origin = `http://127.0.0.1:${server.address().port}`;
});

test.afterEach(async () => {
  await new Promise(r => server.close(r));
  await rm(tmp, { recursive: true, force: true });
});

test('desktop hover dismiss: quiet right metadata, left ○→✓ hover & keyboard focus-visible, bottom undo toast, and completed items excluded', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${origin}/?lang=ja`);

  // Verify actual pointer/hover media capabilities on desktop
  const media = await page.evaluate(() => ({
    hover: matchMedia('(hover: hover)').matches,
    anyHover: matchMedia('(any-hover: hover)').matches,
    pointerFine: matchMedia('(pointer: fine)').matches,
    anyPointerFine: matchMedia('(any-pointer: fine)').matches,
  }));
  expect(media).toEqual({ hover: true, anyHover: true, pointerFine: true, anyPointerFine: true });

  // Only the 3 truly pending drafts appear in author queue; both completed real-bug shapes are excluded
  const rows = page.locator('main.dash .q-row[data-slug]');
  await expect(rows).toHaveCount(3);
  await expect(page.locator('.q-row[data-slug="mcp-watch-done"]')).toHaveCount(0);
  await expect(page.locator('.q-row[data-slug="site-version-race"]')).toHaveCount(0);

  // Right side has no inline 片付ける button; multi-target progress sits cleanly inside .q-row-end
  await expect(page.locator('.q-row .q-row-end .q-archive')).toHaveCount(0);
  await expect(page.locator('.q-row[data-slug="repo-batch"] .q-row-end [data-testid="draft-progress"]')).toHaveText('1/2');

  // Hovering the left dismiss icon transforms ○ → ✓ (1.25px SVG) and shows tooltip 「片付ける」
  const pendingRow = page.locator('.q-row[data-slug="pending-note"]');
  const dismissBtn = pendingRow.locator('button.q-dismiss');
  await expect(dismissBtn).toBeVisible();
  await expect(dismissBtn.locator('.q-ring')).toHaveCSS('opacity', '1');
  await expect(dismissBtn.locator('.q-dismiss-check')).toHaveCSS('opacity', '0');
  await expect(dismissBtn.locator('.q-dismiss-check')).toHaveAttribute('stroke-width', '1.25');
  await expect(dismissBtn.locator('.q-dismiss-tip')).toHaveText('アーカイブ');
  await expect(dismissBtn.locator('.q-dismiss-tip')).toHaveCSS('opacity', '0');

  await dismissBtn.hover();
  await expect(dismissBtn.locator('.q-ring')).toHaveCSS('opacity', '0');
  await expect(dismissBtn.locator('.q-dismiss-check')).toHaveCSS('opacity', '1');
  await expect(dismissBtn.locator('.q-dismiss-tip')).toHaveCSS('opacity', '1');

  // Clicking dismiss does NOT open the editor or change URL/hash; removes the row, persists archived, and shows fixed bottom toast
  const urlBeforeDismiss = page.url();
  await dismissBtn.click();
  await expect(page.locator('.ProseMirror')).toHaveCount(0);
  expect(page.url()).toBe(urlBeforeDismiss);
  await expect(pendingRow).toHaveCount(0);
  const toast = page.getByTestId('archive-toast');
  await expect(toast).toBeVisible();
  await expect(toast).toContainText('をアーカイブしました');
  await expect(toast).toHaveCSS('position', 'fixed');
  const toastBox = await toast.boundingBox();
  expect(toastBox!.y).toBeGreaterThan(600);

  const overridePath = path.join(drafts, 'pending-note', 'status.override.json');
  expect(JSON.parse(await readFile(overridePath, 'utf8'))).toEqual({ archived: true });

  // Clicking 元に戻す restores the row and removes archived state persistently
  await toast.getByRole('button', { name: '元に戻す' }).click();
  await expect(toast).toHaveCount(0);
  await expect(pendingRow).toHaveCount(1);
  await expect(readFile(overridePath, 'utf8')).rejects.toThrow();

  // Keyboard :focus-visible reveals ○→✓ and Enter triggers dismiss + toast
  const firstDismiss = page.locator('.q-row[data-slug="zenn-in-progress"] button.q-dismiss');
  await firstDismiss.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(firstDismiss).toBeFocused();
  await expect(firstDismiss.locator('.q-dismiss-check')).toHaveCSS('opacity', '1');
  await expect(firstDismiss.locator('.q-dismiss-tip')).toHaveCSS('opacity', '1');
  await page.keyboard.press('Enter');
  await expect(page.locator('.q-row[data-slug="zenn-in-progress"]')).toHaveCount(0);
  await expect(toast).toBeVisible();

  // Consecutive dismiss updates toast to latest row, and Undo restores the latest row
  await page.locator('.q-row[data-slug="pending-note"] button.q-dismiss').click();
  await expect(page.locator('.q-row[data-slug="pending-note"]')).toHaveCount(0);
  await expect(toast).toContainText('App Store画像導入');
  await toast.getByRole('button', { name: '元に戻す' }).click();
  await expect(page.locator('.q-row[data-slug="pending-note"]')).toHaveCount(1);
  await page.reload();
  await expect(page.locator('.q-row[data-slug="pending-note"]')).toHaveCount(1);
  await expect(page.locator('.q-row[data-slug="zenn-in-progress"]')).toHaveCount(0);

  // Navigating to an article while an undo toast is visible clears the toast cleanly
  await page.locator('.q-row[data-slug="pending-note"] button.q-dismiss').click();
  await expect(toast).toBeVisible();
  await page.locator('.q-row[data-slug="repo-batch"] a.open').click();
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await expect(toast).toHaveCount(0);
});

test('repo-backed draft with no PR yet: client opens v4 and shows 0/2 when v3 is only 1/2 finished (matching core)', async ({ page }) => {
  const dir = path.join(drafts, 'repo-v3-partial');
  await writeRun(dir, 'editor-run-v3', [
    { id: 'page-1', title: 'LP Page 1 v3', medium: 'LP', finished: true, edited: true, finishedAt: '2026-12-12T12:47:02.000Z' },
    { id: 'page-2', title: 'LP Page 2 v3', medium: 'LP', finished: false },
  ], { listedAt: new Date('2026-12-12T09:19:16.000Z') });
  await writeRun(dir, 'editor-run-v4', [
    { id: 'page-1', title: 'LP Page 1 v4', medium: 'LP', finished: false },
    { id: 'page-2', title: 'LP Page 2 v4', medium: 'LP', finished: false },
  ], { listedAt: new Date('2026-12-12T12:44:34.000Z') });
  await writeFile(path.join(dir, 'article.yaml'), 'medium: LP\nrepo: example/site\n');

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${origin}/?lang=ja`);
  const row = page.locator('.q-row[data-slug="repo-v3-partial"]');
  await expect(row).toBeVisible();
  await expect(row).toContainText('LP Page 1 v4');
  await expect(row.getByTestId('draft-progress')).toHaveText('0/2');
  await row.locator('a.open').click();
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await expect(page.locator('.doc-title')).toContainText('LP Page 1 v4');
});

test('touch-only phone (390px) and touch-only tablet (1024px): hover-none keeps static ring and exposes 44px ⋯ menu dismiss + undo toast', async ({ browser }) => {
  for (const cfg of [
    { name: 'phone', viewport: { width: 390, height: 844 }, isMobile: true },
    { name: 'tablet', viewport: { width: 1024, height: 768 }, isMobile: false },
  ]) {
    const context = await browser.newContext({ viewport: cfg.viewport, hasTouch: true, isMobile: cfg.isMobile });
    const page = await context.newPage();
    try {
      await page.goto(`${origin}/?lang=ja`);
      const media = await page.evaluate(() => ({
        hoverNone: matchMedia('(hover: none)').matches,
        anyHoverNone: matchMedia('(any-hover: none)').matches,
        pointerCoarse: matchMedia('(pointer: coarse)').matches,
        anyPointerCoarse: matchMedia('(any-pointer: coarse)').matches,
      }));
      expect(media.hoverNone, `${cfg.name} (hover: none)`).toBe(true);
      expect(media.pointerCoarse, `${cfg.name} (pointer: coarse)`).toBe(true);

      const row = page.locator('.q-row[data-slug="pending-note"]');
      await expect(row.locator('button.q-dismiss')).toBeHidden();
      await expect(row.locator('.q-ring-touch')).toBeVisible();

      const trigger = row.locator('.q-row-menu-trigger');
      await expect(trigger).toBeVisible();
      await expect(trigger).toHaveCSS('opacity', '1');
      const trigBox = await trigger.boundingBox();
      expect(Math.round(trigBox!.height), `${cfg.name} trigger height`).toBeGreaterThanOrEqual(44);

      await trigger.click();
      const item = row.getByRole('menuitem', { name: /をアーカイブ$/ });
      await expect(item).toBeVisible();
      expect(Math.round((await item.boundingBox())!.height)).toBeGreaterThanOrEqual(44);
      await item.click();

      const toast = page.getByTestId('archive-toast');
      await expect(toast).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(cfg.viewport.width);
      await toast.getByRole('button', { name: '元に戻す' }).click();
      await expect(row).toBeVisible();
    } finally {
      await context.close();
    }
  }
});
