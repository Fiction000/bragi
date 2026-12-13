import { test, expect } from '@playwright/test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error editor is an ESM service
import { createEditorServer } from '../../server.mjs';
import { testSecrets } from '../fixtures/secret-store.mjs';

for (const width of [390, 768, 1440]) {
  test(`bundled journal live proof at ${width}px from ${width === 1440 ? 'CMS' : 'first launch'}`, async ({ page }, info) => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'bragi-journal-'));
    const draftsRoot = path.join(home, 'drafts');
    await mkdir(draftsRoot);
    const configFile = path.join(home, 'app', 'bragi.config.json');
    const setup = { home, configFile, env: { HOME: home, BRAGI_CONFIG: configFile }, secrets: testSecrets() };
    const server = await createEditorServer({
      port: 0, github: null, desktopToken: null, copySources: [], webhookUrl: null,
      ...(width === 1440 ? { draftsRoot } : { setup }),
    });
    const requests: string[] = [];
    page.on('request', r => {
      if (r.url().includes('/api/copy/') && !r.url().endsWith('/api/copy/catalogs')) requests.push(r.url());
    });
    const capture = async (state: string) => {
      await page.evaluate(async () => {
        await document.fonts.ready;
        await Promise.allSettled(document.getAnimations().filter(a => a.effect?.getTiming().iterations === 1).map(a => a.finished));
      });
      await page.screenshot({ path: path.join(process.env.BRAGI_EVIDENCE_DIR ?? info.outputDir, `demo-${width}-${state}.png`) });
    };
    try {
      const english = width === 768;
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
      await page.goto(`http://127.0.0.1:${server.address().port}/?lang=${english ? 'en' : 'ja'}`);
      if (width === 1440) {
        const libToggle = page.getByTestId('side-library-toggle');
        await expect(libToggle).toBeVisible();
        if (await libToggle.getAttribute('aria-expanded') === 'false') await libToggle.click();
      }
      const open = page.getByRole('link', { name: english ? /Try editing app copy/ : /画面の文言を試しに直す/ });
      await open.click();
      const image = page.locator('.cs-shot-img');
      async function expectShot(variant: string) {
        await expect(image).toHaveAttribute('src', '/copy-demo/journal@' + variant + '.png');
        await expect(image).toHaveJSProperty('naturalWidth', 800);
        await expect(page.locator('.cs-target')).toBeVisible();
      }
      await expectShot('ja-light');
      await expect(page.locator('.cs-hotspot')).toHaveCount(5);
      await expect(page.locator('.cp-mast-primary,.cp-dock')).toHaveCount(0);
      const slip = page.getByTestId(width === 1440 ? 'spread-slip' : 'spread-sheet');
      await expect(slip).toBeInViewport();
      if (width === 1440) await expect(page.getByTestId('spread-leader')).toBeVisible();
      const field = slip.locator('.cs-slip-ja');
      await field.fill('読書を始める');
      const patch = page.getByTestId('spread-patch-title');
      await expect(patch).toHaveText('読書を始める');
      await expect(patch).toBeInViewport({ ratio: 1 });
      await capture('edit');
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
      const clipped = await page.locator('.cs-demo button, .cs-sheet-nav button, .cs-patch-text').evaluateAll(nodes =>
        nodes.filter(el => {
          const r = el.getBoundingClientRect();
          return r.left < 0 || r.right > innerWidth || r.bottom > innerHeight || el.scrollWidth > el.clientWidth + 1;
        }).map(el => el.textContent));
      expect(clipped).toEqual([]);
      await field.press('Tab');
      await expect(slip).toHaveAttribute('data-entry-id', 'hint');
      await expect(patch.locator('span')).toHaveCSS('text-decoration-line', 'underline');
      await field.press('Shift+Tab');
      await expect(slip).toHaveAttribute('data-entry-id', 'title');
      await page.getByRole('button', { name: english ? 'Dark' : 'ダーク', exact: true }).click();
      await expectShot('ja-dark');
      await page.getByTestId('spread-lang-seg').getByRole('button').last().click();
      await expectShot('en-dark');
      await expect(patch).toHaveCount(0);
      await slip.locator('.cs-slip-en').fill('Start reading');
      await expect(patch).toHaveText('Start reading');
      await capture('dark');
      await page.getByRole('button', { name: english ? 'Light' : 'ライト', exact: true }).click();
      await expectShot('en-light');
      await page.locator('.cs-unanchored-ja').fill('記録しました');
      await expect(page.locator('.cs-unanchored-ja')).toHaveText('記録しました');
      await page.locator('.cs-demo .cp-mast-back').click();
      await open.click();
      await expectShot('ja-light');
      await expect(field).toHaveText('読書の記録を開始する');
      await expect(page.locator('.cs-unanchored-ja')).toHaveText('読書時間を記録しました。');
      expect(requests).toEqual([]);
    } finally {
      await new Promise(resolve => server.close(resolve));
      await rm(home, { recursive: true, force: true });
    }
  });
}
