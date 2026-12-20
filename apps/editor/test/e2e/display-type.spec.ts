// Brand Book 1 and 5 (type): Latin letters and figures are set in Bodoni Moda 500, the only weight the app bundles.
// Page headings lead with it (Japanese falls through to Shippori Mincho), and counts, dates and elapsed time use its tabular figures.
import { test, expect, type Locator } from '@playwright/test';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDecision } from '@wle/core';
import { createEditorServer } from '../../server.mjs';

let tmp: string, server: any, origin: string;
test.beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-e2e-display-'));
  await cp(path.resolve('../../packages/core/test/fixtures/drafts'), path.join(tmp, 'drafts'), { recursive: true });
  const led = path.join(tmp, 'ledger');
  await createDecision(led, { id: 'D-2026-11-16-pages-q01', scope: 'global', kind: 'phrasing', status: 'active', decided_by: 'author', decided_at: '2026-11-16', source: 'synthetic', body: 'Do not print page numbers in the text.' });
  server = await createEditorServer({ draftsRoot: path.join(tmp, 'drafts'), port: 0, github: null, taskNotesDir: null, ledgerDir: led });
  origin = `http://127.0.0.1:${server.address().port}`;
});
test.afterEach(async () => { await new Promise(r => server.close(r)); await rm(tmp, { recursive: true, force: true }); });

// Option A typography contract: UI chrome (sidebar, headers, draft list rows, tabular figures) uses system sans-serif,
// while the writing/review prose editor strictly preserves Shippori Mincho serif.
const firstFamily = (target: Locator) => target.evaluate(el => getComputedStyle(el).fontFamily);

for (const lang of ['ja', 'en'] as const) {
  test(`${lang}: UI chrome and figures use system sans-serif with tabular-nums, while body editor prose preserves Shippori Mincho serif`, async ({ page }) => {
    await page.goto(`${origin}/?lang=${lang}`);
    await expect(page.locator('.dash-view-count').first()).toBeVisible();
    await page.evaluate(() => document.fonts.ready);

    for (const loc of [
      page.getByRole('heading', { level: 1 }),
      page.locator('.dash-view-count').first(),
      page.locator('.q-title').first(),
    ]) {
      const fam = await firstFamily(loc);
      expect(fam).toMatch(/-apple-system|Hiragino Sans|sans-serif/i);
      expect(fam).not.toMatch(/Bodoni Moda|Shippori Mincho|Noto Sans JP/i);
    }
    expect(await page.locator('.dash-view-count').first().evaluate(el => getComputedStyle(el).fontVariantNumeric)).toBe('tabular-nums');

    await page.locator('nav.side a[data-view="ledger"]').click();
    await expect(page.getByRole('heading', { level: 1 })).toContainText(lang === 'ja' ? 'スタイルルール' : 'Style rules');
    expect(await firstFamily(page.getByRole('heading', { level: 1 }))).toMatch(/-apple-system|Hiragino Sans|sans-serif/i);
    expect(await firstFamily(page.locator('.cell-date .figures').first())).toMatch(/-apple-system|Hiragino Sans|sans-serif/i);

    await page.locator('nav.side a[data-view="mine"]').click();
    await page.locator('.q-row a.open').first().click();
    await expect(page.locator('.ProseMirror')).toBeVisible();
    const proseFamily = await firstFamily(page.locator('.ProseMirror'));
    expect(proseFamily).toMatch(/Shippori Mincho|Hiragino Mincho ProN/i);
    expect(proseFamily).not.toMatch(/sans-serif|-apple-system|Hiragino Sans/i);
  });
}
