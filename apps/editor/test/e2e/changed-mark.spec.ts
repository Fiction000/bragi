import { test, expect } from '@playwright/test';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';

// A changed paragraph carries a brass rule in the left margin, visible in both themes.
const fixture = path.resolve('test/fixtures/run');
const evidence = process.env.BRAGI_EVIDENCE_DIR;

for (const [scheme, brass] of [['light', 'rgb(139, 103, 45)'], ['dark', 'rgb(212, 173, 99)']] as const) {
  test(`a changed paragraph shows the brass margin mark (${scheme})`, async ({ page }) => {
    const tmp = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), 'wle-changed-mark-'));
    const run = path.join(tmp, 'run'); await cp(fixture, run, { recursive: true });
    const listing = JSON.parse(await readFile(path.join(run, 'editor-targets.json'), 'utf8'));
    listing.targets = [{ id: 'mark-sample', title: 'Mark sample', medium: 'Synthetic', version: 'test', source: '05_final/mark-sample.md' }];
    await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify(listing));
    await writeFile(path.join(run, '05_final/mark-sample.md'), '# 韻の話\n\n日本語の押韻は母音の響きで揃えるのが基本です。\n\n英語は子音で揃えます。\n');
    const server = await createEditorServer({ run, port: 0 });
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(`http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}/`);
      const paragraph = page.locator('.ProseMirror p').first();
      await paragraph.click();
      await page.keyboard.press('End');
      await page.keyboard.insertText('響きが揃うと心地よく聞こえます。');
      const changed = page.locator('.ProseMirror [data-changed="true"]');
      await expect(changed).toHaveCount(1);
      const mark = await changed.evaluate(el => { const before = getComputedStyle(el, '::before'); return { width: before.width, background: before.backgroundColor, left: before.left }; });
      expect(mark).toEqual({ width: '2px', background: brass, left: '-18px' });
      await expect(page.locator('.ProseMirror p').nth(1)).not.toHaveAttribute('data-changed', 'true');
      if (evidence) { await mkdir(evidence, { recursive: true }); await page.screenshot({ path: path.join(evidence, `editor-changed-${scheme}-1440.png`) }); }
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(tmp, { recursive: true, force: true });
    }
  });
}
