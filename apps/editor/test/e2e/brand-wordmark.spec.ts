// The horizontal wordmark: every masthead and the welcome screen show "[B]ragi" as one word, in both themes, at 1440 and 390,
// while links and text searches still find "Bragi". Screenshots are written only when BRAGI_EVIDENCE_DIR is set.
import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const SIZES = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const SCHEMES = ['light', 'dark'] as const;
// Retina, like the Macs the app ships to: the three grooves have to survive at 2x.
test.use({ deviceScaleFactor: 2 });
// The SVG box is 840 grid units high for a 496-unit cap height.
const boxHeight = (cap: number) => (cap * 840) / 496;

async function startDesktop(withSettings: boolean) {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-wordmark-')));
  const home = path.join(tmp, 'home'), vault = path.join(home, 'ブログ原稿'), bin = path.join(tmp, 'bin');
  await mkdir(vault, { recursive: true }); await mkdir(bin);
  for (let i = 1; i <= 3; i += 1) await writeFile(path.join(vault, `記事${i}.md`), `# 記事${i}\n\n本文です。\n`);
  const config = path.join(home, 'Library', 'Bragi', 'bragi.config.json');
  if (withSettings) { await mkdir(path.dirname(config), { recursive: true }); await writeFile(config, JSON.stringify({ layout: 'plain', vault, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', agent: 'claude', scope: { kind: 'obsidian', folders: [''] } })); }
  const child: ChildProcess = spawn(process.execPath, [path.resolve('server.mjs'), '--desktop', '--port', '0'], { env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, TMPDIR: tmp, BRAGI_CONFIG: config }, stdio: ['ignore', 'pipe', 'pipe'] });
  let errors = '';
  child.stderr!.on('data', d => { errors += d; });
  const origin = await new Promise<string>((resolve, reject) => {
    child.stdout!.on('data', d => { const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(String(d)); if (m) resolve(m[1]); });
    child.on('exit', code => reject(new Error(`server exited ${code}: ${errors}`)));
  });
  return { origin, close: async () => { child.removeAllListeners('exit'); child.kill(); await rm(tmp, { recursive: true, force: true }); } };
}

async function shot(page: Page, name: string) {
  if (!process.env.BRAGI_EVIDENCE_DIR) return;
  await mkdir(process.env.BRAGI_EVIDENCE_DIR, { recursive: true });
  await page.screenshot({ path: path.join(process.env.BRAGI_EVIDENCE_DIR, `${name}.png`) });
}

// One drawn word: the SVG is visible at the expected size, the name is present but takes no space, and no second B is drawn.
async function oneWord(scope: ReturnType<Page['locator']>, cap: number) {
  const word = scope.locator('.brand-wordmark');
  await expect(word).toHaveCount(1);
  await expect(word.locator('svg')).toBeVisible();
  await expect(word.locator('.brand-wordmark-name')).toHaveText('Bragi');
  const name = (await word.locator('.brand-wordmark-name').boundingBox())!;
  expect(name.width * name.height).toBeLessThanOrEqual(1);
  const svg = (await word.locator('svg').boundingBox())!;
  expect(Math.abs(svg.height - boxHeight(cap))).toBeLessThan(0.5);
  const drawnBs = await scope.evaluate(el => [...el.querySelectorAll('svg')].filter(svg => svg.getBoundingClientRect().width > 0 && getComputedStyle(svg).display !== 'none').length);
  expect(drawnBs).toBe(1);
}

async function noOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
}

test.describe('the wordmark in the mastheads', () => {
  let app: Awaited<ReturnType<typeof startDesktop>>;
  test.beforeEach(async ({ page }) => {
    app = await startDesktop(true);
    // The macOS app hides its title bar; the masthead then leaves room for the traffic lights.
    await page.addInitScript(() => { document.documentElement.dataset.desktopPlatform = 'darwin'; });
  });
  test.afterEach(async () => { await app.close(); });

  for (const size of SIZES) for (const scheme of SCHEMES) {
    test(`${size.width} ${scheme}: the list masthead and the editor bar read "Bragi" once`, async ({ page }) => {
      await page.setViewportSize(size);
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(app.origin);
      // An init script runs before <html> is parsed and its attribute is lost, so the frame is marked once the page is there.
      await page.evaluate(() => { document.documentElement.dataset.desktopPlatform = 'darwin'; });
      // Wide screens carry the name in the obsidian masthead; narrow ones in the drawer behind the menu button.
      const wide = size.width > 1024;
      if (!wide) await page.getByRole('button', { name: 'メニューを開く' }).click();
      const brand = page.locator(wide ? '.shell-masthead .masthead-brand' : '.drawer-head .masthead-brand');
      await expect(brand).toBeVisible();
      await oneWord(brand, size.width <= 640 ? 16 : 18.5);
      // The wordmark starts clear of the traffic lights.
      if (wide) expect((await brand.locator('.brand-wordmark svg').boundingBox())!.x).toBeGreaterThanOrEqual(84);
      await noOverflow(page);
      await shot(page, `list-${size.width}-${scheme}`);
      if (!wide) await page.keyboard.press('Escape');

      await page.locator('.q-row').first().click();
      await expect(page.locator('.ProseMirror')).toBeVisible();
      const back = page.getByRole('link', { name: 'Bragi 下書きへ戻る' });
      if (size.width <= 640) {
        // R3-F11: a phone's ← already goes back to the list, so the B beside it is dropped and the title takes the room.
        await expect(page.locator('header.top .masthead-back')).toBeVisible();
        await expect(back).toBeHidden();
      } else if (size.width > 760) {
        await expect(back).toBeVisible();
        await oneWord(back, 18.5);
        await expect(back.locator('.masthead-brand-emblem')).toBeHidden();
      } else {
        await expect(back).toBeVisible();
        // The narrow editor keeps the emblem alone; the name stays in the link.
        await expect(back.locator('.masthead-brand-emblem')).toBeVisible();
        await expect(back.locator('.brand-wordmark svg')).toBeHidden();
        await expect(back.locator('.brand-wordmark-name')).toHaveText('Bragi');
      }
      await noOverflow(page);
      await shot(page, `editor-${size.width}-${scheme}`);
    });
  }
});

test.describe('the wordmark on the welcome screen', () => {
  let app: Awaited<ReturnType<typeof startDesktop>>;
  test.beforeEach(async () => { app = await startDesktop(false); });
  test.afterEach(async () => { await app.close(); });

  for (const size of SIZES) for (const scheme of SCHEMES) {
    test(`${size.width} ${scheme}: the panel or the compact bar reads "Bragi" once`, async ({ page }) => {
      await page.setViewportSize(size);
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(app.origin);
      await expect(page.getByRole('heading', { name: 'どこで書いていますか' })).toBeVisible();
      // Wide screens name the product once, in the panel; the compact bar takes over only when the panel is gone.
      if (size.width >= 960) {
        await oneWord(page.locator('.setup-panel'), 52);
        await expect(page.locator('.setup-top .brand-wordmark')).toBeHidden();
      } else {
        await expect(page.locator('.setup-panel')).toBeHidden();
        await oneWord(page.locator('.setup-top'), 16);
      }
      await noOverflow(page);
      await shot(page, `welcome-${size.width}-${scheme}`);
    });
  }
});
