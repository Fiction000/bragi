// Brand B PR 2: appearance (system, light, dark), the obsidian welcome panel, and the list, Judgments and Settings screens in both themes.
// Screenshots are written only when BRAGI_EVIDENCE_DIR is set.
import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDecision, proposeDecision } from '@wle/core';
import { createEditorServer } from '../../server.mjs';

const json = (value: unknown) => JSON.stringify(value);
const DARK = { paper: '#1b1815', masthead: '#110f0d', surface: '#24201c' };
const LIGHT = { paper: '#f6f3ec', masthead: '#1c1916' };
const token = (page: Page, name: string) => page.evaluate(n => getComputedStyle(document.documentElement).getPropertyValue(n).trim().toLowerCase(), name);
const bg = (page: Page, selector: string) => page.locator(selector).first().evaluate(el => getComputedStyle(el).backgroundColor);
const rgb = (hex: string) => { const n = parseInt(hex.slice(1), 16); return `rgb(${n >> 16}, ${(n >> 8) & 255}, ${n & 255})`; };

async function startDesktop(withSettings: boolean) {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-dark-desktop-')));
  const home = path.join(tmp, 'home'), vault = path.join(home, 'ブログ原稿'), bin = path.join(tmp, 'bin');
  await mkdir(vault, { recursive: true }); await mkdir(bin);
  for (let i = 1; i <= 3; i += 1) await writeFile(path.join(vault, `記事${i}.md`), `# 記事${i}\n\n本文です。\n`);
  const config = path.join(home, 'Library', 'Bragi', 'bragi.config.json');
  if (withSettings) { await mkdir(path.dirname(config), { recursive: true }); await writeFile(config, json({ layout: 'plain', vault, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', agent: 'claude', scope: { kind: 'obsidian', folders: [''] } })); }
  const child: ChildProcess = spawn(process.execPath, [path.resolve('server.mjs'), '--desktop', '--port', '0'], { env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, TMPDIR: tmp, BRAGI_CONFIG: config }, stdio: ['ignore', 'pipe', 'pipe'] });
  let errors = '';
  child.stderr!.on('data', d => { errors += d; });
  const origin = await new Promise<string>((resolve, reject) => {
    child.stdout!.on('data', d => { const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(String(d)); if (m) resolve(m[1]); });
    child.on('exit', code => reject(new Error(`server exited ${code}: ${errors}`)));
  });
  return { origin, vault, close: async () => { child.removeAllListeners('exit'); child.kill(); await rm(tmp, { recursive: true, force: true }); } };
}

async function startList() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-dark-list-'));
  const drafts = path.join(tmp, 'drafts'), led = path.join(tmp, 'ledger'), proposals = path.join(tmp, 'proposals');
  await cp(path.resolve('../../packages/core/test/fixtures/drafts'), drafts, { recursive: true });
  await mkdir(led, { recursive: true });
  const decision = (id: string, scope: 'global' | 'medium', body: string, source: string) => createDecision(led, { id, scope, medium: scope === 'medium' ? 'エッセイ' : null, draft: null, kind: 'phrasing', status: 'active', decided_by: '著者', decided_at: id.slice(2, 12), source, body });
  await decision('D-2026-11-16-pages-q01', 'global', 'ページ番号を本文に書かない。', 'drafts/editing-sample/editor-run/editing-v1#E00 (title: 合成データ：直し中の記事)');
  await decision('D-2026-11-17-no-hearsay', 'medium', '伝聞の語尾で主張をぼかさない。', 'drafts/removed-essay/editor-run/e#E01 (title: 消えたエッセイ)');
  await proposeDecision(proposals, led, { slug: 'no-negation-tail', proposed_by: 'Bragi', scope: 'medium', medium: 'エッセイ', kind: 'phrasing', source: 'synthetic', body: '打ち消しの一文を足さない。' }, '2026-11-15');
  const server = await createEditorServer({ draftsRoot: drafts, port: 0, github: null, taskNotesDir: null, ledgerDir: led, proposalsDir: proposals });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { origin, close: async () => { await new Promise<void>(resolve => server.close(() => resolve())); await rm(tmp, { recursive: true, force: true }); } };
}

async function noOverflow(page: Page, name: string) {
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(wide, `${name}: horizontal overflow`).toBeLessThanOrEqual(0);
}
async function shot(page: Page, name: string) {
  if (!process.env.BRAGI_EVIDENCE_DIR) return;
  await mkdir(process.env.BRAGI_EVIDENCE_DIR, { recursive: true });
  await page.screenshot({ path: path.join(process.env.BRAGI_EVIDENCE_DIR, `${name}.png`) });
}

test.describe('appearance (外観)', () => {
  let app: Awaited<ReturnType<typeof startDesktop>>;
  test.beforeEach(async () => { app = await startDesktop(true); });
  test.afterEach(async () => { await app.close(); });
  test.use({ viewport: { width: 1440, height: 900 } });

  const theme = (page: Page) => page.evaluate(() => document.documentElement.dataset.theme ?? null);
  const group = (page: Page) => page.getByRole('radiogroup', { name: '外観（テーマ）' });

  test('Settings has the appearance row between language and the log, set to システム by default', async ({ page }) => {
    await page.goto(`${app.origin}/#/settings`);
    await expect(page.locator('main.settings')).toBeVisible();
    const rows = await page.locator('.settings-row').evaluateAll(els => els.map(el => (el as HTMLElement).dataset.section));
    expect(rows.indexOf('theme')).toBe(rows.indexOf('language') + 1);
    await expect(group(page).getByRole('radio')).toHaveText(['システム', 'ライト', 'ダーク']);
    await expect(group(page).getByRole('radio', { name: 'システム' })).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByText('システムを選ぶと、OS の外観の設定に合わせて切り替わります。')).toBeVisible();
    expect(await theme(page)).toBeNull();
  });

  test('システム follows the OS; ライト and ダーク override it', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto(`${app.origin}/#/settings`);
    await expect(page.locator('main.settings')).toBeVisible();
    expect(await token(page, '--paper')).toBe(DARK.paper);
    expect(await bg(page, '.shell-tabs')).toBe(rgb(DARK.masthead));
    await group(page).getByRole('radio', { name: 'ライト' }).click();
    expect(await theme(page)).toBe('light');
    expect(await token(page, '--paper')).toBe(LIGHT.paper);
    expect(await bg(page, '.shell-tabs')).toBe(rgb(LIGHT.masthead));
    await page.emulateMedia({ colorScheme: 'light' });
    await group(page).getByRole('radio', { name: 'ダーク' }).click();
    expect(await theme(page)).toBe('dark');
    expect(await token(page, '--paper')).toBe(DARK.paper);
    expect(await bg(page, '.shell-tabs')).toBe(rgb(DARK.masthead));
    await group(page).getByRole('radio', { name: 'システム' }).click();
    expect(await theme(page)).toBeNull();
    expect(await token(page, '--paper')).toBe(LIGHT.paper);
    await page.emulateMedia({ colorScheme: 'dark' });
    expect(await token(page, '--paper')).toBe(DARK.paper);
  });

  test('the choice survives a reload and is applied before the first paint', async ({ page }) => {
    await page.goto(`${app.origin}/#/settings`);
    await group(page).getByRole('radio', { name: 'ダーク' }).click();
    expect(await page.evaluate(() => localStorage.getItem('bragi.theme'))).toBe('dark');
    await page.reload({ waitUntil: 'commit' });
    await page.waitForFunction(() => document.readyState !== 'loading' || document.documentElement.dataset.theme);
    expect(await theme(page)).toBe('dark');
    await expect(page.locator('main.settings')).toBeVisible();
    await expect(group(page).getByRole('radio', { name: 'ダーク' })).toHaveAttribute('aria-checked', 'true');
    expect(await bg(page, 'body')).toBe(rgb(DARK.paper));
    await group(page).getByRole('radio', { name: 'システム' }).click();
    await page.reload();
    expect(await theme(page)).toBeNull();
    expect(await page.evaluate(() => localStorage.getItem('bragi.theme'))).toBe('system');
  });

  test('the arrow keys move the choice and focus follows', async ({ page }) => {
    await page.goto(`${app.origin}/#/settings`);
    const system = group(page).getByRole('radio', { name: 'システム' });
    await system.focus();
    await page.keyboard.press('ArrowRight');
    await expect(group(page).getByRole('radio', { name: 'ライト' })).toHaveAttribute('aria-checked', 'true');
    await expect(group(page).getByRole('radio', { name: 'ライト' })).toBeFocused();
    await page.keyboard.press('ArrowRight');
    expect(await theme(page)).toBe('dark');
    await page.keyboard.press('ArrowLeft');
    expect(await theme(page)).toBe('light');
  });

  test('Settings reads in both themes: nothing overflows, text keeps its contrast tokens', async ({ page }) => {
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(`${app.origin}/#/settings`);
      await expect(page.locator('main.settings')).toBeVisible();
      await noOverflow(page, `settings ${scheme}`);
      if (scheme === 'dark') await group(page).getByRole('radio', { name: 'ダーク' }).click();
      else await group(page).getByRole('radio', { name: 'ライト' }).click();
      // The computed colours, not just the tokens: the sheet, the obsidian masthead and the ink on the sheet.
      const expected = scheme === 'dark' ? { paper: DARK.paper, masthead: DARK.masthead, ink: '#ece7de', text: '#dbd5ca', border: '#37312a' } : { paper: LIGHT.paper, masthead: LIGHT.masthead, ink: '#1c1916', text: '#2b2723', border: '#d9d3c7' };
      expect(await token(page, '--paper')).toBe(expected.paper);
      expect(await token(page, '--ink-strong')).toBe(expected.ink);
      expect(await bg(page, 'body')).toBe(rgb(expected.paper));
      expect(await bg(page, '.shell-tabs')).toBe(rgb(expected.masthead));
      const colours = await page.evaluate(() => { const heading = document.querySelector('main.settings h1, main.settings h2')!; const row = document.querySelector('.settings-row')!; return { text: getComputedStyle(heading).color, rule: getComputedStyle(row).borderBottomColor }; });
      expect(colours.text).toBe(rgb(expected.text));
      expect(colours.rule).toBe(rgb(expected.border));
      expect(colours.text).not.toBe(await bg(page, 'body'));
      await shot(page, `settings-${scheme}-1440`);
    }
  });
});

test.describe('welcome (初回)', () => {
  let app: Awaited<ReturnType<typeof startDesktop>>;
  test.beforeEach(async () => { app = await startDesktop(false); });
  test.afterEach(async () => { await app.close(); });

  test('1440: an obsidian panel with the mark, the name and the tagline beside the paper sheet', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(app.origin);
    await expect(page.getByRole('heading', { name: 'どこで書いていますか' })).toBeVisible();
    const panel = page.locator('.setup-panel');
    await expect(panel).toBeVisible();
    await expect(panel.locator('svg')).toBeVisible();
    await expect(panel).toContainText('Bragi');
    await expect(panel).toContainText('直しから、判断が育つ。');
    const box = (await panel.boundingBox())!;
    expect(Math.round(box.width)).toBeGreaterThanOrEqual(480);
    expect(Math.round(box.width)).toBeLessThanOrEqual(520);
    expect(box.height).toBe(900);
    expect(await bg(page, '.setup-panel')).toBe(rgb(LIGHT.masthead));
    expect(await bg(page, '.setup-pane')).not.toBe(rgb(LIGHT.masthead));
    await expect(page.locator('.setup-top .setup-step')).toHaveText(['1 どこで書くか', '2 範囲', '3 エージェント']);
    await expect(page.locator('.setup-card-kind')).toHaveCount(3);
    expect(await page.locator('.setup-card-kind').first().evaluate(el => getComputedStyle(el).borderTopWidth)).toBe('1px');
    await expect(page.getByText(/^\/(Users|var|private|tmp)/)).toHaveCount(0);
    await noOverflow(page, 'welcome 1440');
    await shot(page, 'welcome-1440');
    await page.emulateMedia({ colorScheme: 'dark' });
    expect(await bg(page, '.setup-panel')).toBe(rgb(DARK.masthead));
    expect(await bg(page, '.setup-pane')).not.toBe(rgb(DARK.masthead));
    await shot(page, 'welcome-dark-1440');
  });

  test('390: the panel gives way to a compact obsidian bar and a sample band with the three strings, with no overflow', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(app.origin);
    await expect(page.getByRole('heading', { name: 'どこで書いていますか' })).toBeVisible();
    await expect(page.locator('.setup-panel')).toBeHidden();
    const bar = page.locator('.setup-top');
    await expect(bar).toContainText('Bragi');
    await expect(bar.locator('svg')).toBeVisible();
    expect(await bg(page, '.setup-top')).toBe(rgb(LIGHT.masthead));
    await expect(page.locator('.setup-sample-card .three-strings')).toBeVisible();
    expect(await bg(page, '.setup-sample-card')).toBe(rgb(LIGHT.masthead));
    await noOverflow(page, 'welcome 390');
    await shot(page, 'welcome-390');
    await page.emulateMedia({ colorScheme: 'dark' });
    expect(await bg(page, '.setup-top')).toBe(rgb(DARK.masthead));
    await noOverflow(page, 'welcome 390 dark');
    await shot(page, 'welcome-dark-390');
  });

  test('the range step names the vault, not its path, and stays inside the split layout', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(app.origin);
    await page.getByRole('radio', { name: 'Obsidian' }).check();
    await page.getByLabel('フォルダのパス').fill(app.vault);
    await page.getByRole('button', { name: '次へ', exact: true }).click();
    await expect(page.locator('.setup-vault-name')).toHaveText('ブログ原稿');
    await expect(page.locator('.setup-panel')).toBeVisible();
    expect(await page.locator('.setup').innerText()).not.toContain(app.vault);
    await noOverflow(page, 'range 1440');
    await shot(page, 'setup-range-1440');
  });
});

test.describe('drafts and Judgments in both themes', () => {
  let app: Awaited<ReturnType<typeof startList>>;
  test.beforeEach(async () => { app = await startList(); });
  test.afterEach(async () => { await app.close(); });

  test('1440: a flat candidate band with the three strings, and a masthead that stays obsidian in both themes', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(app.origin);
      await expect(page.getByRole('heading', { name: '下書き', exact: true })).toBeVisible();
      const band = page.locator('.cand-banner');
      await expect(band).toBeVisible();
      await expect(band.locator('.three-strings')).toBeVisible();
      const style = await band.evaluate(el => { const s = getComputedStyle(el); return { border: s.borderTopWidth, radius: s.borderTopLeftRadius, shadow: s.boxShadow, bg: s.backgroundColor }; });
      expect(style).toMatchObject({ border: '1px', radius: '2px', shadow: 'none' });
      // Polish PR 1: the band is a warm brass-wash slip rather than a white card.
      expect(style.bg).toBe(rgb(scheme === 'dark' ? '#2a2419' : '#f2ead9'));
      expect(await bg(page, '.shell-tabs')).toBe(rgb(scheme === 'dark' ? DARK.masthead : LIGHT.masthead));
      await expect(band.getByText('台帳に入るのは、あなたが採ったものだけです')).toBeVisible();
      await noOverflow(page, `drafts ${scheme}`);
      await shot(page, `drafts-${scheme}-1440`);
    }
  });

  test('390: the compact candidate card keeps 確かめる in the brass text colour', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(app.origin);
      const card = page.locator('.cand-compact');
      await expect(card).toBeVisible();
      const color = await card.locator('.cand-review').evaluate(el => getComputedStyle(el).color);
      expect(color).toBe(scheme === 'dark' ? rgb('#e0bc72') : rgb('#7a5a24'));
      await noOverflow(page, `drafts 390 ${scheme}`);
      await shot(page, `drafts-${scheme}-390`);
    }
  });

  test('the ledger reads at night, and its confirm dialog sits on the night surface', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto(`${app.origin}/#/ledger`);
    await expect(page.locator('.decision-table')).toBeVisible();
    await noOverflow(page, 'ledger dark');
    await shot(page, 'ledger-dark-1440');
    await page.emulateMedia({ colorScheme: 'light' });
    await shot(page, 'ledger-light-1440');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.locator('.cand-adopt').first().click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    expect(await dialog.evaluate(el => getComputedStyle(el).backgroundColor)).toBe(rgb(DARK.surface));
    await shot(page, 'ledger-dark-confirm-1440');
  });
});
