// Polish PR 1: view transitions, the motion language, and the redesigned first views (welcome and the drafts list).
// Screenshots are written only when BRAGI_EVIDENCE_DIR is set.
import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { proposeDecision } from '@wle/core';
import { createEditorServer } from '../../server.mjs';

const json = (value: unknown) => JSON.stringify(value);

async function startDesktop(withSettings: boolean) {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-polish-')));
  const home = path.join(tmp, 'home'), vault = path.join(home, 'ブログ原稿'), bin = path.join(tmp, 'bin');
  await mkdir(vault, { recursive: true }); await mkdir(bin);
  for (const [i, title] of ['夜の鉄道を読む', '時刻表を読む楽しみ', '駅の名前'].entries()) await writeFile(path.join(vault, `記事${i + 1}.md`), `# ${title}\n\n## 始まり\n\n本文です。決めるわけではないらしい。\n`);
  const config = path.join(home, 'Library', 'Bragi', 'bragi.config.json');
  if (withSettings) { await mkdir(path.dirname(config), { recursive: true }); await writeFile(config, json({ layout: 'plain', vault, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', agent: 'claude', scope: { kind: 'obsidian', folders: [''] } })); }
  const child: ChildProcess = spawn(process.execPath, [path.resolve('server.mjs'), '--desktop', '--port', '0'], { env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, TMPDIR: tmp, BRAGI_CONFIG: config }, stdio: ['ignore', 'pipe', 'pipe'] });
  let errors = '';
  child.stderr!.on('data', d => { errors += d; });
  const origin = await new Promise<string>((resolve, reject) => {
    child.stdout!.on('data', d => { const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(String(d)); if (m) resolve(m[1]); });
    child.on('exit', code => reject(new Error(`server exited ${code}: ${errors}`)));
  });
  return { origin, tmp, vault, close: async () => { child.removeAllListeners('exit'); child.kill(); await rm(tmp, { recursive: true, force: true }); } };
}

// The fixture drafts with two candidates waiting, as a server-mode list.
async function startList() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-polish-list-'));
  const drafts = path.join(tmp, 'drafts'), led = path.join(tmp, 'ledger'), proposals = path.join(tmp, 'proposals');
  await cp(path.resolve('../../packages/core/test/fixtures/drafts'), drafts, { recursive: true });
  await mkdir(led, { recursive: true });
  await proposeDecision(proposals, led, { slug: 'no-hearsay', proposed_by: 'Bragi', scope: 'medium', medium: 'エッセイ', kind: 'phrasing', source: 'synthetic', body: '伝聞の語尾で主張をぼかさない。' }, '2026-11-15');
  await proposeDecision(proposals, led, { slug: 'three-conditions', proposed_by: 'Bragi', scope: 'global', medium: null, kind: 'phrasing', source: 'synthetic', body: '一文に条件を三つ以上並べない。' }, '2026-11-16');
  const server = await createEditorServer({ draftsRoot: drafts, port: 0, github: null, taskNotesDir: null, ledgerDir: led, proposalsDir: proposals });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { origin, led, close: async () => { await new Promise<void>(resolve => server.close(() => resolve())); await rm(tmp, { recursive: true, force: true }); } };
}

async function noOverflow(page: Page, name: string) {
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(wide, `${name}: horizontal overflow`).toBeLessThanOrEqual(0);
}
async function shot(page: Page, name: string) {
  if (!process.env.BRAGI_EVIDENCE_DIR) return;
  await mkdir(process.env.BRAGI_EVIDENCE_DIR, { recursive: true });
  // Let entrances and the welcome vignette settle so the evidence shows the resting state.
  await page.waitForTimeout(2600);
  await page.screenshot({ path: path.join(process.env.BRAGI_EVIDENCE_DIR, `${name}.png`) });
}
// Collects page errors and console errors for the whole test.
function watchErrors(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  return errors;
}
const RAW_PATH = /\/(?:Users|home|private|tmp|var)\//;

test.describe('welcome', () => {
  let app: Awaited<ReturnType<typeof startDesktop>>;
  test.beforeEach(async () => { app = await startDesktop(false); });
  test.afterEach(async () => { await app.close(); });

  for (const scheme of ['light', 'dark'] as const) {
    test(`active step underline sits below the label in ${scheme} mode`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1280, height: 800 });
      for (const lang of ['en', 'ja']) {
        await page.goto(`${app.origin}/?lang=${lang}`);
        const nav = page.locator('.setup-top nav.has-indicator');
        await expect(nav).toBeVisible();
        const gap = await nav.evaluate(async el => {
          await document.fonts.ready;
          await Promise.allSettled(el.getAnimations({ subtree: true }).map(animation => animation.finished));
          const text = document.createRange();
          text.selectNodeContents(el.querySelector('li.now .setup-step')!.lastChild!);
          const bar = el.querySelector('.setup-step-indicator')!.getBoundingClientRect();
          return bar.top - text.getBoundingClientRect().bottom;
        });
        expect(gap).toBeGreaterThanOrEqual(0);
        expect(gap).toBeLessThanOrEqual(8);
      }
    });

    test(`1440 ${scheme}: no path before a source is chosen; choosing one opens the folder field`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(app.origin);
      await expect(page.getByRole('heading', { name: '原稿の保存先を選ぶ' })).toBeVisible();
      await expect(page.locator('.setup-vignette')).toContainText('推測の語尾で主張をぼかさない');
      // Nothing is chosen yet: no card is on, the folder field is closed and out of reach, and no path is drawn anywhere.
      await expect(page.locator('.setup-card-kind.on')).toHaveCount(0);
      await expect(page.locator('.setup-radio')).toHaveCount(0);
      await expect(page.locator('.setup-reveal-wrap')).toHaveAttribute('inert', '');
      await expect(page.getByRole('textbox', { name: 'フォルダのパス' })).toBeHidden();
      expect(await page.locator('.setup').innerText()).not.toMatch(RAW_PATH);
      expect(await page.locator('.setup input').evaluateAll(els => els.map(e => (e as HTMLInputElement).placeholder + (e as HTMLInputElement).value).join(' '))).not.toMatch(RAW_PATH);
      await expect(page.locator('.setup-foot')).toHaveCount(0);
      // The sample card uses the accent wash until a folder is ready.
      const sampleBg = await page.locator('.setup-sample-card').evaluate(el => getComputedStyle(el).backgroundColor);
      expect(sampleBg).toBe(scheme === 'light' ? 'rgb(242, 234, 217)' : 'rgb(42, 36, 25)');
      // "Coming soon" is one quiet line, not dashed chips.
      expect(await page.locator('.setup-soon button').first().evaluate(el => getComputedStyle(el).borderTopStyle)).toBe('none');
      await noOverflow(page, `welcome 1440 ${scheme}`);
      await shot(page, `welcome-${scheme}-1440`);

      await page.getByRole('radio', { name: 'Obsidian' }).check();
      await expect(page.locator('.setup-card-kind.on')).toHaveCount(1);
      await expect(page.locator('.setup-card-kind.on .setup-source-go')).toBeVisible();
      await expect(page.locator('.setup-reveal-wrap')).not.toHaveAttribute('inert', '');
      const field = page.getByRole('textbox', { name: 'フォルダのパス' });
      await expect(field).toBeVisible();
      await expect(page.getByRole('button', { name: '次へ', exact: true })).toBeDisabled();
      await field.fill(app.vault);
      await expect(page.getByRole('button', { name: '次へ', exact: true })).toBeEnabled();
      if (scheme === 'light') await shot(page, 'welcome-selected-1440');
      await page.getByRole('button', { name: '次へ', exact: true }).click();
      await expect(page.locator('.setup-vault-name')).toHaveText('ブログ原稿');
      expect(await page.locator('.setup').innerText()).not.toContain(app.vault);
      // The step underline has moved under step 2.
      const [bar, now] = await Promise.all([page.locator('.setup-step-indicator').boundingBox(), page.locator('.setup-top li.now .setup-step').boundingBox()]);
      await expect.poll(async () => Math.round((await page.locator('.setup-step-indicator').boundingBox())!.x)).toBe(Math.round(now!.x));
      expect(Math.round(bar!.width)).toBeGreaterThan(0);
    });
  }

  for (const [width, height] of [[820, 1180], [390, 844]] as const) {
    test(`${width}: the entry step fits, and the field opens under the cards`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.goto(app.origin);
        await expect(page.getByRole('heading', { name: '原稿の保存先を選ぶ' })).toBeVisible();
        expect(await page.locator('.setup').innerText()).not.toMatch(RAW_PATH);
        await noOverflow(page, `welcome ${width} ${scheme}`);
        if (width === 390 && scheme === 'light') await shot(page, 'welcome-390');
        if (width === 820) await shot(page, `welcome-${scheme}-820`);
        await page.getByRole('radio', { name: 'フォルダ' }).check();
        await expect(page.getByRole('textbox', { name: 'フォルダのパス' })).toBeVisible();
        await noOverflow(page, `welcome ${width} ${scheme} chosen`);
        const cards = await page.locator('.setup-card-kind').evaluateAll(els => els.map(e => e.getBoundingClientRect().toJSON()));
        // Consolidated local-folder/Git label + subtitle wrap cleanly to 2+2 lines at 390px JA (~112px).
        for (const box of cards) { expect(box.right).toBeLessThanOrEqual(width); expect(box.height).toBeLessThan(128); }
      }
    });
  }
});

test.describe('the workspace', () => {
  let app: Awaited<ReturnType<typeof startDesktop>>;
  test.beforeEach(async () => { app = await startDesktop(true); });
  test.afterEach(async () => { await app.close(); });

  const item = (page: Page, view: string) => page.locator(`nav.side a[data-view="${view}"]`);
  // The sidebar marks the current view, and only that one.
  async function current(page: Page, view: string) {
    await expect(item(page, view)).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('nav.side a[aria-current="page"]')).toHaveCount(1);
  }

  test('tabs, opening, finishing, reopening and going back run through view transitions without an error', async ({ page }) => {
    const errors = watchErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(app.origin);
    await expect(page.getByRole('heading', { level: 1, name: /^下書き/ })).toBeVisible();
    expect(await page.evaluate(() => typeof (document as any).startViewTransition)).toBe('function');
    await current(page, 'mine');
    for (const [view, heading] of [['ledger', 'スタイルルール'], ['settings', '設定'], ['mine', /^下書き/], ['ledger', 'スタイルルール'], ['done', /^完了/], ['mine', /^下書き/]] as const) {
      await item(page, view).click();
      await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
      await current(page, view);
    }
    // Rapid presses while a transition runs: each lands, the last one wins, and nothing throws.
    await item(page, 'ledger').click();
    await item(page, 'settings').click();
    await item(page, 'mine').click();
    await expect(page.getByRole('heading', { level: 1, name: /^下書き/ })).toBeVisible();
    await expect(page).not.toHaveURL(/settings|ledger/);

    // The whole row opens the article, not only its title (and has no → arrow).
    const row = page.locator('.q-row', { hasText: '夜の鉄道を読む' });
    await expect(row.locator('.q-go')).toHaveCount(0);
    const box = (await row.boundingBox())!;
    // The page takes no pointer input while a transition runs, so a raw click waits for it to settle.
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.vt ?? null)).toBeNull();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(page.locator('.ProseMirror')).toBeVisible();
    await page.locator('.ProseMirror p').first().click();
    await page.keyboard.press('End');
    await page.keyboard.insertText('のだ');
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved');
    await page.getByRole('button', { name: '編集を完了' }).first().click();
    await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
    await expect(page.getByRole('heading', { name: '編集が完了しました' })).toBeVisible();
    await page.getByRole('button', { name: '編集を再開' }).click();
    await expect(page.locator('.ProseMirror')).toBeVisible();
    await page.locator('header.top a.masthead-back').click();
    await expect(page.getByRole('heading', { level: 1, name: /^下書き/ })).toBeVisible();
    await expect(page.locator('[data-section="draft"] .q-row:visible')).toHaveCount(Number(await item(page, 'mine').locator('.side-count').innerText()));
    expect(errors).toEqual([]);
  });

  test('the drafts list: a quiet head, no load time or log link at the bottom, rows that answer the pointer', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(app.origin);
      await expect(page.getByRole('heading', { level: 1, name: /^下書き/ })).toBeVisible();
      // The head names the view and its count; sidebar shows the same count when non-zero (omitted at 0 per PR 2 IA).
      const headCount = (await page.locator('.dash-view-count').innerText()).trim();
      if (headCount === '0') {
        await expect(item(page, 'mine').locator('.side-count')).toHaveCount(0);
      } else {
        await expect(item(page, 'mine').locator('.side-count')).toHaveText(headCount);
      }
      // Item 208: quiet 14px icon-only reload button; last-loaded timestamp lives in tooltip and aria-label.
      await expect(page.locator('.side-brand')).not.toContainText('に読み込み');
      await expect(page.locator('.shell-synced')).toHaveAccessibleName(/最終読み込み: \d{2}:\d{2}（再読み込み）/);
      await expect(page.locator('.shell-synced')).toHaveAttribute('title', /最終読み込み: \d{2}:\d{2}（再読み込み）/);
      // The bottom keeps only the desktop log link, as one quiet line; the load time moved to the head.
      await expect(page.locator('main.dash > footer')).not.toContainText('読み込み');
      const row = page.locator('.q-row').first();
      const before = await row.evaluate(el => getComputedStyle(el).backgroundColor);
      await row.hover();
      await expect.poll(() => row.evaluate(el => getComputedStyle(el).backgroundColor)).not.toBe(before);
      await expect(row.locator('.q-go')).toHaveCount(0);
      await page.mouse.move(0, 0);
      await noOverflow(page, `drafts ${scheme}`);
      await shot(page, `drafts-${scheme}-1440`);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto(app.origin);
    await expect(page.locator('.q-row')).toHaveCount(3);
    await noOverflow(page, 'drafts 390');
    await shot(page, 'drafts-390');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto(`${app.origin}/#/settings`);
    await expect(page.getByRole('heading', { name: '設定', exact: true })).toBeVisible();
    // The chosen segment's fill is one thumb that has glided under it.
    const theme = page.getByRole('radiogroup', { name: '外観（テーマ）' });
    await theme.getByRole('radio', { name: 'ダーク' }).click();
    const chosen = (await theme.getByRole('radio', { name: 'ダーク' }).boundingBox())!;
    await expect.poll(async () => { const thumb = (await theme.locator('.settings-thumb').boundingBox())!; return Math.abs(thumb.x - chosen.x) < 1 && Math.abs(thumb.width - chosen.width) < 1; }).toBe(true);
    await noOverflow(page, 'settings dark');
    await shot(page, 'settings-dark-1440');
  });

  test('prefers-reduced-motion: changes land at once, with no view transition and no entrance', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(app.origin);
    await expect(page.getByRole('heading', { level: 1, name: /^下書き/ })).toBeVisible();
    await page.evaluate(() => {
      const w = window as any;
      w.transitions = 0;
      const start = (document as any).startViewTransition.bind(document);
      (document as any).startViewTransition = (update: () => void) => { w.transitions++; return start(update); };
    });
    await item(page, 'ledger').click();
    await expect(page.getByRole('heading', { name: 'スタイルルール' })).toBeVisible();
    await item(page, 'mine').click();
    await expect(page.getByRole('heading', { level: 1, name: /^下書き/ })).toBeVisible();
    expect(await page.evaluate(() => (window as any).transitions)).toBe(0);
    const durations = await page.locator('.q-row').first().evaluate(el => [getComputedStyle(el).animationDuration, getComputedStyle(el).transitionDuration, getComputedStyle(el).animationDelay]);
    expect(durations.map(d => parseFloat(d) * 1000).every(ms => ms <= 0.01)).toBe(true);
    // Without the preference the same press goes through a transition.
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await item(page, 'ledger').click();
    await expect(page.getByRole('heading', { name: 'スタイルルール' })).toBeVisible();
    expect(await page.evaluate(() => (window as any).transitions)).toBe(1);
  });
});

test.describe('the 採否待ち view', () => {
  let app: Awaited<ReturnType<typeof startList>>;
  test.beforeEach(async () => { app = await startList(); });
  test.afterEach(async () => { await app.close(); });

  test('accepting and passing fold each row away, the badge drops at once, and the last one leaves the empty note', async ({ page }) => {
    const errors = watchErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    const badge = page.locator('nav.side a[data-view="proposals"] .side-badge');
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(`${app.origin}/#/proposals`);
      await expect(page.locator('.cand-view li.cand-row')).toHaveCount(2);
      await expect(badge).toHaveText('2');
      await noOverflow(page, `candidates ${scheme}`);
      await shot(page, `proposals-${scheme}-1440`);
    }
    const view = page.locator('.cand-view');
    const detail = page.getByTestId('cand-detail');
    const row = view.locator('li.cand-row', { hasText: '伝聞の語尾' });
    const other = view.locator('li.cand-row').filter({ hasNotText: '伝聞の語尾' });
    const otherTop = (await other.boundingBox())!.y;
    await row.click();
    // Plan C master-detail: one click on 採る A in the detail pane, toast offers 元に戻す.
    await detail.getByRole('button', { name: /ルールに追加/ }).click();
    await expect(page.locator('.cand-toast')).toContainText('ルールに追加しました');
    await expect(badge).toHaveText('1');
    await expect(view.locator('li.cand-row')).toHaveCount(1);
    await expect(view.getByRole('heading', { level: 1 })).toHaveText(/ルールの提案\s*1/);
    // The row below rose by the removed row's height.
    expect((await other.boundingBox())!.y).toBeLessThan(otherTop);
    await detail.getByRole('button', { name: /使わない/ }).click();
    await expect(page.locator('.cand-toast')).toContainText('使わないことにしました');
    await expect(badge).toHaveCount(0);
    await expect(view.locator('.cand-empty')).toContainText('確認が必要なルール案はありません');
    await expect(page.locator('nav.side a[data-view="ledger"] .side-count')).toHaveCount(0);
    await expect.poll(async () => (await readdir(app.led)).length).toBe(1);
    expect(errors).toEqual([]);
    await page.emulateMedia({ colorScheme: 'dark' });
    await view.locator('.cand-empty').getByRole('link').click();
    await expect(page.locator('.decision-table tbody tr')).toHaveCount(1);
    await noOverflow(page, 'ledger dark');
    await shot(page, 'ledger-dark-1440');
  });
});
