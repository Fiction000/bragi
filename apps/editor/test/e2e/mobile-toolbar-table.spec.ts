import { test, expect, type Page } from '@playwright/test';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';

const fixture = path.resolve('test/fixtures/run');
const evidence = process.env.BRAGI_EVIDENCE_DIR || path.join('test-results', 'evidence');

const ARTICLE = [
  '# 終電の設計',
  '',
  '駅の時刻表を眺めていると、最後の行だけが妙に重く見える。',
  '',
  '## 最後の一本は、逆算で決まる',
  '',
  '終電の時刻は、始発から順に積み上げて決めるわけではないらしい。車両基地に戻る時間を足し、保守の作業時間を確保してから、最後の一本が決まる。',
  '',
  'つまり終電とは、何時まで走れるかではなく、何時に止まらなければならないかだ。',
  '',
  '| 路線 | 終電 | 車両基地まで | 保守の時間 |',
  '| :-- | --: | --: | --: |',
  '| 山手線 | 0:42 | 18 分 | 3 時間 10 分 |',
  '| 中央線 | 0:35 | 25 分 | 2 時間 50 分 |',
  '| 料金プラン | 1,200 円 | 45 分 | 12 時間 30 分 |',
  '',
  '| 項目 | 値 |',
  '| :-- | --: |',
  '| 始発 | 4:30 |',
  '',
  '| 項目 | 数値 | 説明 |',
  '| :-- | --: | :-- |',
  '| 保守作業 | 3 時間 10 分 | 終電の時刻は始発から順に積み上げて決めるのではなく保守の作業時間を確保してから決まります。 |',
  '| 達成率 | 42% | https://example.com/articles/2026/12/very-long-slug-for-schedule-design-and-maintenance |',
  '',
  '末尾の段落です。',
  '',
].join('\n');

let temp: string;
let run: string;
let server: Awaited<ReturnType<typeof createEditorServer>>;

test.beforeEach(async () => {
  await mkdir(evidence, { recursive: true });
  temp = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), 'bragi-mobile-toolbar-table-'));
  run = path.join(temp, 'run');
  await cp(fixture, run, { recursive: true });
  await writeFile(path.join(run, '05_final/mobile.md'), ARTICLE);
  await writeFile(
    path.join(run, 'editor-targets.json'),
    JSON.stringify({
      targets: [{ id: 'mobile', title: '終電の設計', medium: 'Zenn', version: 'draft', source: '05_final/mobile.md' }],
    }),
  );
  server = await createEditorServer({ run, port: 0 });
});

test.afterEach(async () => {
  await new Promise(resolve => server.close(resolve));
  await rm(temp, { recursive: true, force: true });
});

async function open(page: Page) {
  await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/`);
  await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
  await expect(page.locator('.ProseMirror')).toContainText('末尾の段落です。');
  await expect(page.getByRole('region', { name: '記事の情報' })).toBeVisible();
}

async function selectText(page: Page, exact: string) {
  await page.evaluate(text => {
    const root = document.querySelector('.ProseMirror')!;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.textContent!.indexOf(text);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + text.length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      (root as HTMLElement).focus();
      return;
    }
    throw new Error(`Text not found: ${text}`);
  }, exact);
}

for (const scheme of ['light', 'dark'] as const) {
  test(`390x844 (${scheme}): selection toolbar stays inside viewport, avoids heading and top bar, and adapts to narrow resize`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await open(page);

    const toolbar = page.locator('.writer-selection-tools');
    const header = page.locator('header.top');
    const heading = page.locator('.ProseMirror h2', { hasText: '最後の一本は、逆算で決まる' });

    // 1. Select near the start of the paragraph directly below an H2 heading.
    await heading.scrollIntoViewIfNeeded();
    await selectText(page, '終電の時刻は、始発から順に');
    await expect(toolbar).toBeVisible();

    const [barBox, headerBox, h2Box] = await Promise.all([
      toolbar.boundingBox(),
      header.boundingBox(),
      heading.boundingBox(),
    ]);
    expect(barBox).not.toBeNull();
    expect(headerBox).not.toBeNull();
    expect(h2Box).not.toBeNull();
    expect(barBox!.x).toBeGreaterThanOrEqual(8 - 0.5);
    expect(barBox!.x + barBox!.width).toBeLessThanOrEqual(390 - 8 + 0.5);
    expect(barBox!.y).toBeGreaterThanOrEqual(0);
    // Must not overlap the sticky top bar.
    expect(barBox!.y).toBeGreaterThanOrEqual(headerBox!.y + headerBox!.height - 0.5);
    // Must not overlap the heading directly above the selected paragraph.
    await expect.poll(async () => {
      const [b, h] = await Promise.all([toolbar.boundingBox(), heading.boundingBox()]);
      if (!b || !h) return true;
      return b.y < h.y + h.height - 0.5 && b.y + b.height > h.y + 0.5;
    }).toBe(false);
    const [settledBarBox, settledH2Box] = await Promise.all([toolbar.boundingBox(), heading.boundingBox()]);
    expect(settledBarBox!.x).toBeGreaterThanOrEqual(8 - 0.5);
    expect(settledBarBox!.x + settledBarBox!.width).toBeLessThanOrEqual(390 - 8 + 0.5);
    expect(settledBarBox!.y).toBeGreaterThanOrEqual(headerBox!.y + headerBox!.height - 0.5);
    expect(
      settledBarBox!.y < settledH2Box!.y + settledH2Box!.height - 0.5 &&
        settledBarBox!.y + settledBarBox!.height > settledH2Box!.y + 0.5,
    ).toBe(false);

    // Every control inside the toolbar must sit fully within [8, 382].
    const controlBoxes = await toolbar.locator('button, select').evaluateAll(els =>
      els.map(el => {
        const r = el.getBoundingClientRect();
        return { text: el.textContent?.trim() ?? '', left: r.left, right: r.right };
      }),
    );
    expect(controlBoxes.length).toBeGreaterThanOrEqual(5);
    for (const ctrl of controlBoxes) {
      expect(ctrl.left, `control "${ctrl.text}" clipped on left`).toBeGreaterThanOrEqual(8 - 0.5);
      expect(ctrl.right, `control "${ctrl.text}" clipped on right`).toBeLessThanOrEqual(390 - 8 + 0.5);
    }

    await page.screenshot({ path: path.join(evidence, `mobile-toolbar-390-${scheme}.png`) });

    // 2. Scroll the first paragraph right below the sticky header so there is no room above,
    //    and confirm the toolbar flips below the selection without overlapping the top bar.
    await page.evaluate(() => {
      const p = document.querySelector('.ProseMirror p')!;
      const headerHeight = document.querySelector('header.top')?.getBoundingClientRect().height ?? 60;
      const top = p.getBoundingClientRect().top + window.scrollY;
      window.scrollTo(0, Math.max(0, top - headerHeight - 8));
    });
    await selectText(page, '駅の時刻表');
    await expect(toolbar).toBeVisible();

    const [nearTopBox, topHeaderBox, selectionBottom] = await Promise.all([
      toolbar.boundingBox(),
      header.boundingBox(),
      page.evaluate(() => window.getSelection()!.getRangeAt(0).getBoundingClientRect().bottom),
    ]);
    expect(nearTopBox!.x).toBeGreaterThanOrEqual(8 - 0.5);
    expect(nearTopBox!.x + nearTopBox!.width).toBeLessThanOrEqual(390 - 8 + 0.5);
    expect(nearTopBox!.y).toBeGreaterThanOrEqual(topHeaderBox!.y + topHeaderBox!.height - 0.5);
    expect(nearTopBox!.y).toBeGreaterThanOrEqual(selectionBottom - 2);
    expect(nearTopBox!.y + nearTopBox!.height).toBeLessThanOrEqual(844 - 8 + 0.5);

    // 3. Scroll the selected paragraph completely off-screen above the top bar:
    //    toolbar must stay mounted but become hidden/inert instead of sticking to the viewport edge,
    //    then reappear when scrolled back.
    const maxScrollY = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
    await page.evaluate(y => window.scrollTo(0, y), maxScrollY);
    await expect(toolbar).not.toBeVisible();
    await expect(toolbar).toHaveCount(1);
    await expect(toolbar).toHaveAttribute('aria-hidden', 'true');
    await expect(toolbar).toHaveAttribute('inert', '');

    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(toolbar).toBeVisible();
    await expect(toolbar).not.toHaveAttribute('aria-hidden', 'true');
    await expect(toolbar).not.toHaveAttribute('inert', /.*/);
    await expect.poll(async () => {
      const box = await toolbar.boundingBox();
      return box !== null && box.x >= 8 - 0.5 && box.x + box.width <= 390 - 8 + 0.5 && box.y >= 60;
    }).toBe(true);

    // 4. Select the bottom paragraph and scroll back to the top so it sits completely below the viewport:
    //    toolbar must stay mounted but hide instead of sticking to the bottom edge, then reappear when scrolled back down.
    const lastParagraph = page.locator('.ProseMirror p').last();
    await lastParagraph.scrollIntoViewIfNeeded();
    await selectText(page, '末尾の段落です。');
    await expect(toolbar).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(toolbar).not.toBeVisible();
    await expect(toolbar).toHaveCount(1);
    await expect(toolbar).toHaveAttribute('aria-hidden', 'true');
    await expect(toolbar).toHaveAttribute('inert', '');
    await lastParagraph.scrollIntoViewIfNeeded();
    await expect(toolbar).toBeVisible();
    await expect(toolbar).not.toHaveAttribute('aria-hidden', 'true');
    await expect(toolbar).not.toHaveAttribute('inert', /.*/);

    // 5. Select text near the right edge of a line at 390px and confirm right-edge clamping.
    await page.evaluate(() => window.scrollTo(0, 0));
    await selectText(page, '妙に重く見える。');
    await expect(toolbar).toBeVisible();
    await expect.poll(async () => {
      const box = await toolbar.boundingBox();
      return box !== null && box.x >= 8 - 0.5 && box.x + box.width <= 390 - 8 + 0.5;
    }).toBe(true);

    // 6. Resize narrower than the toolbar's single-row width (220px): must wrap and fit inside [8, 212] with zero clipping.
    await page.setViewportSize({ width: 220, height: 844 });
    await expect.poll(async () => {
      const box = await toolbar.boundingBox();
      return box !== null && box.x >= 8 - 0.5 && box.x + box.width <= 220 - 8 + 0.5;
    }).toBe(true);
    const narrowBox = (await toolbar.boundingBox())!;
    expect(narrowBox.x).toBeGreaterThanOrEqual(8 - 0.5);
    expect(narrowBox.x + narrowBox.width).toBeLessThanOrEqual(220 - 8 + 0.5);
    const narrowControls = await toolbar.locator('button, select').evaluateAll(els =>
      els.map(el => {
        const r = el.getBoundingClientRect();
        return { text: el.textContent?.trim() ?? '', left: r.left, right: r.right, width: r.width };
      }),
    );
    for (const ctrl of narrowControls) {
      expect(ctrl.left, `narrow control "${ctrl.text}" clipped on left`).toBeGreaterThanOrEqual(8 - 0.5);
      expect(ctrl.right, `narrow control "${ctrl.text}" clipped on right`).toBeLessThanOrEqual(220 - 8 + 0.5);
      expect(ctrl.width).toBeGreaterThan(0);
    }
  });

  test(`390x844 (${scheme}): GFM table keeps numeric units intact, avoids page overflow, and shows dynamic scroll cue`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await open(page);

    const wideWrapper = page.locator('.ProseMirror .tableWrapper').first();
    const compactWrapper = page.locator('.ProseMirror .tableWrapper').nth(1);
    const proseWrapper = page.locator('.ProseMirror .tableWrapper').nth(2);
    await wideWrapper.scrollIntoViewIfNeeded();

    // Document must never overflow horizontally.
    const docOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(docOverflow).toBeLessThanOrEqual(0);

    // Numeric + unit cells must stay intact (no mid-number or mid-unit wrapping).
    const unitChecks = await wideWrapper.evaluate(wrapper => {
      const targets = ['0:42', '18 分', '3 時間 10 分', '2 時間 50 分', '1,200 円', '12 時間 30 分'];
      return targets.map(label => {
        const cell = [...wrapper.querySelectorAll('td')].find(td => td.textContent?.trim() === label);
        if (!cell) return { label, found: false, lineCount: 0, overflowWrap: '', wordBreak: '' };
        const range = document.createRange();
        range.selectNodeContents(cell.querySelector('p') ?? cell);
        const rects = [...range.getClientRects()].filter(r => r.width > 0 && r.height > 0);
        // Group client rects into visual lines by vertical center.
        const lines: number[] = [];
        for (const r of rects) {
          const mid = r.top + r.height / 2;
          if (!lines.some(y => Math.abs(y - mid) < 4)) lines.push(mid);
        }
        const style = getComputedStyle(cell);
        return {
          label,
          found: true,
          lineCount: lines.length,
          overflowWrap: style.overflowWrap,
          wordBreak: style.wordBreak,
        };
      });
    });
    for (const item of unitChecks) {
      expect(item.found, `missing cell "${item.label}"`).toBe(true);
      expect(item.lineCount, `cell "${item.label}" wrapped across ${item.lineCount} lines`).toBe(1);
      expect(item.overflowWrap).toBe('normal');
      expect(item.wordBreak).toBe('keep-all');
    }

    // Wide table must be horizontally scrollable with a quiet fade cue at scrollLeft=0,
    // and no top border or box-shadow.
    const initialScroll = await wideWrapper.evaluate(el => {
      const s = getComputedStyle(el);
      return {
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        scrollLeft: el.scrollLeft,
        fadeStart: parseFloat(s.getPropertyValue('--table-fade-start')) || 0,
        fadeEnd: parseFloat(s.getPropertyValue('--table-fade-end')) || 0,
        maskImage: s.maskImage || s.webkitMaskImage,
        borderTopWidth: s.borderTopWidth,
        boxShadow: s.boxShadow,
      };
    });
    expect(initialScroll.scrollWidth).toBeGreaterThan(initialScroll.clientWidth);
    expect(initialScroll.scrollLeft).toBe(0);
    expect(initialScroll.fadeStart).toBe(0);
    expect(initialScroll.fadeEnd).toBeGreaterThan(0);
    expect(initialScroll.maskImage).not.toBe('none');
    expect(initialScroll.borderTopWidth).toBe('0px');
    expect(initialScroll.boxShadow).toBe('none');

    await page.screenshot({ path: path.join(evidence, `mobile-table-390-${scheme}.png`) });

    // Scrolling all the way to the right removes the right fade and reveals the left fade.
    await wideWrapper.evaluate(el => {
      el.scrollLeft = el.scrollWidth - el.clientWidth;
    });
    await expect.poll(async () => wideWrapper.evaluate(el => {
      const s = getComputedStyle(el);
      return {
        moved: el.scrollLeft > 0,
        fadeStart: parseFloat(s.getPropertyValue('--table-fade-start')) || 0,
        fadeEnd: parseFloat(s.getPropertyValue('--table-fade-end')) || 0,
      };
    })).toEqual({
      moved: true,
      fadeStart: expect.any(Number),
      fadeEnd: 0,
    });
    const endFadeStart = await wideWrapper.evaluate(el => parseFloat(getComputedStyle(el).getPropertyValue('--table-fade-start')) || 0);
    expect(endFadeStart).toBeGreaterThan(0);

    // Compact 2-column table fits within 390px and must NOT show a fade cue.
    const compactState = await compactWrapper.evaluate(el => {
      const s = getComputedStyle(el);
      return {
        scrollable: el.scrollWidth > el.clientWidth,
        fadeStart: parseFloat(s.getPropertyValue('--table-fade-start')) || 0,
        fadeEnd: parseFloat(s.getPropertyValue('--table-fade-end')) || 0,
      };
    });
    expect(compactState).toEqual({ scrollable: false, fadeStart: 0, fadeEnd: 0 });

    // Mixed table with long Japanese prose and a long URL alongside numeric+unit cells:
    // prose and URL cells must wrap across multiple lines without forcing horizontal scroll,
    // while numeric+unit cells in the same table remain unbroken on one line.
    await proseWrapper.scrollIntoViewIfNeeded();
    const proseCheck = await proseWrapper.evaluate(wrapper => {
      const measureLines = (cell: Element) => {
        const p = cell.querySelector('p') ?? cell;
        const range = document.createRange();
        range.selectNodeContents(p);
        const rects = [...range.getClientRects()].filter(r => r.width > 0 && r.height > 0);
        const lines: number[] = [];
        for (const r of rects) {
          const mid = r.top + r.height / 2;
          if (!lines.some(y => Math.abs(y - mid) < 4)) lines.push(mid);
        }
        const style = getComputedStyle(cell);
        return {
          lineCount: lines.length,
          height: p.getBoundingClientRect().height,
          lineHeight: parseFloat(style.lineHeight) || 25.5,
          wordBreak: style.wordBreak,
          overflowWrap: style.overflowWrap,
        };
      };
      const cells = [...wrapper.querySelectorAll('td')];
      const duration = cells.find(td => td.textContent?.trim() === '3 時間 10 分');
      const percent = cells.find(td => td.textContent?.trim() === '42%');
      const prose = cells.find(td => td.textContent?.includes('終電の時刻は始発から順に'));
      const url = cells.find(td => td.textContent?.includes('https://example.com/articles/'));
      return {
        scrollable: wrapper.scrollWidth > wrapper.clientWidth,
        docOverflow: document.documentElement.scrollWidth - window.innerWidth,
        duration: duration ? measureLines(duration) : null,
        percent: percent ? measureLines(percent) : null,
        prose: prose ? measureLines(prose) : null,
        url: url ? measureLines(url) : null,
      };
    });
    expect(proseCheck.docOverflow).toBeLessThanOrEqual(0);
    expect(proseCheck.scrollable).toBe(false);
    expect(proseCheck.duration?.lineCount).toBe(1);
    expect(proseCheck.percent?.lineCount).toBe(1);
    expect(proseCheck.prose?.wordBreak).toBe('normal');
    expect(proseCheck.prose?.lineCount).toBeGreaterThanOrEqual(2);
    expect(proseCheck.prose!.height).toBeGreaterThanOrEqual(proseCheck.prose!.lineHeight * 1.8);
    expect(proseCheck.url?.wordBreak).toBe('normal');
    expect(proseCheck.url?.lineCount).toBeGreaterThanOrEqual(2);
    expect(proseCheck.url!.height).toBeGreaterThanOrEqual(proseCheck.url!.lineHeight * 1.8);
  });
}

test('off-screen scroll keeps selection toolbar mounted and preserves focus and link popover', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await open(page);

  const toolbar = page.locator('.writer-selection-tools');
  const maxScrollY = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
  expect(maxScrollY).toBeGreaterThan(200);

  // 1. Regular selection (focus inside editor, outside toolbar): scrolling off-screen hides the toolbar
  //    without unmounting it from the DOM.
  await selectText(page, '駅の時刻表');
  await expect(toolbar).toBeVisible();
  await page.evaluate(y => window.scrollTo(0, y), maxScrollY);
  await expect(toolbar).not.toBeVisible();
  await expect(toolbar).toHaveCount(1);
  await expect(toolbar).toHaveAttribute('aria-hidden', 'true');
  await expect(toolbar).toHaveAttribute('inert', '');

  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(toolbar).toBeVisible();

  // 2. Focus on a toolbar button: scrolling off-screen must neither unmount the toolbar nor drop focus to document.body.
  const boldButton = toolbar.getByRole('button', { name: '太字' });
  await boldButton.focus();
  await expect(boldButton).toBeFocused();
  await page.evaluate(y => window.scrollTo(0, y), maxScrollY);
  // Wait for scroll rAF to settle.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(toolbar).toHaveCount(1);
  await expect(toolbar).toBeVisible();
  await expect(boldButton).toBeFocused();
  const activeAfterButtonScroll = await page.evaluate(() => ({
    isBody: document.activeElement === document.body,
    inToolbar: Boolean(document.querySelector('.writer-selection-tools')?.contains(document.activeElement)),
  }));
  expect(activeAfterButtonScroll).toEqual({ isBody: false, inToolbar: true });

  // Moving focus back into the editor while still scrolled off-screen hides the toolbar cleanly.
  // Use preventScroll so focusing .ProseMirror does not scroll the selection back into the viewport.
  await page.locator('.ProseMirror').evaluate(el => (el as HTMLElement).focus({ preventScroll: true }));
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(200);
  await expect(toolbar).not.toBeVisible();
  await expect(toolbar).toHaveCount(1);
  await expect(toolbar).toHaveAttribute('aria-hidden', 'true');
  await expect(toolbar).toHaveAttribute('inert', '');

  // 3. Focus on the block-type <select>: scrolling off-screen preserves both DOM and focus.
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(toolbar).toBeVisible();
  const blockSelect = toolbar.getByLabel('ブロックの種類');
  await blockSelect.focus();
  await expect(blockSelect).toBeFocused();
  await page.evaluate(y => window.scrollTo(0, y), maxScrollY);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(toolbar).toHaveCount(1);
  await expect(toolbar).toBeVisible();
  await expect(blockSelect).toBeFocused();

  // 4. The link popover takes the toolbar's place (wave 12, R11-F1): scrolling off-screen keeps the popover and its focus.
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(toolbar).toBeVisible();
  await toolbar.getByRole('button', { name: 'リンク', exact: true }).click();
  const linkPopover = page.getByRole('dialog', { name: 'リンク' });
  const urlInput = linkPopover.getByLabel('URL');
  await expect(linkPopover).toBeVisible();
  await expect(urlInput).toBeFocused();
  await expect(toolbar).toHaveCount(0);
  await page.evaluate(y => window.scrollTo(0, y), maxScrollY);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(toolbar).toHaveCount(0);
  await expect(linkPopover).toBeVisible();
  await expect(urlInput).toBeFocused();

  await page.keyboard.press('Escape');
  await expect(linkPopover).toHaveCount(0);
});
