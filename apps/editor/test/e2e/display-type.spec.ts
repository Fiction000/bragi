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

const firstFamily = (target: Locator) => target.evaluate(el => getComputedStyle(el).fontFamily.split(',')[0].trim().replace(/["']/g, ''));

for (const lang of ['ja', 'en'] as const) {
  test(`${lang}: headings and figures are set in Bodoni Moda 500, and the face is actually loaded`, async ({ page }) => {
    await page.goto(`${origin}/?lang=${lang}`);
    await expect(page.locator('.dash-view-count').first()).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(() => document.fonts.check('500 1em "Bodoni Moda"'))).toBe(true);
    expect(await page.evaluate(() => [...document.fonts].some(f => f.family.replace(/["']/g, '') === 'Bodoni Moda' && f.weight === '500' && f.status === 'loaded'))).toBe(true);

    await expect.poll(() => firstFamily(page.getByRole('heading', { level: 1 }))).toBe('Bodoni Moda');
    await expect.poll(() => firstFamily(page.locator('.dash-view-count').first())).toBe('Bodoni Moda');
    expect(await page.locator('.dash-view-count').first().evaluate(el => getComputedStyle(el).fontVariantNumeric)).toBe('tabular-nums');
    await expect.poll(() => firstFamily(page.locator('.q-title').first())).toBe('Bodoni Moda');

    await page.getByTestId('side-library-toggle').click();
    await page.locator('nav.side a[data-view="ledger"]').click();
    await expect(page.getByRole('heading', { level: 1 })).toContainText(lang === 'ja' ? '判断台帳' : 'Decision ledger');
    await expect.poll(() => firstFamily(page.getByRole('heading', { level: 1 }))).toBe('Bodoni Moda');
    await expect.poll(() => firstFamily(page.locator('.cell-date .figures').first())).toBe('Bodoni Moda');
  });
}
