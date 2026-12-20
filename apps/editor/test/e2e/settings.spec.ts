// Settings (A-3), in the desktop app's setup (a folder is already chosen) and in server mode. The server runs in this
// process with a temporary home, a stand-in `claude`, and a Keychain that is a list: nothing here reads or writes the
// real Keychain, settings or Claude files. Each test checks what is on screen, and the files that must (or must not)
// have changed.
import { test, expect, type Page } from '@playwright/test';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error a plain .mjs module without types
import { createEditorServer } from '../../server.mjs';
import { testSecrets } from '../fixtures/secret-store.mjs';
// @ts-expect-error a plain .mjs module without types
import { createActivityLog } from '../../activity.mjs';
// @ts-expect-error a plain .mjs module without types
import { ProviderError } from '../../providers/errors.mjs';
import ja from '../../src/locales/ja.ts';
import en from '../../src/locales/en.ts';

const STAND_IN = 'stand-in-key-E2ESECRETE2ESECRETE2ESECRET';
let tmp: string, vault: string, configFile: string, env: Record<string, string | undefined>, stored: string[], server: any, origin: string;

async function start({ desktop = true, claude = true, keyed = false, probe = undefined as undefined | ((choice: { id: string }) => Promise<unknown>) } = {}) {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-settings-')));
  vault = path.join(tmp, 'ノート');
  for (const [dir, file] of [['記事', '一.md'], ['記事', '二.md'], ['下書き', '三.md'], ['日記', '四.md']]) {
    await mkdir(path.join(vault, dir), { recursive: true });
    await writeFile(path.join(vault, dir, file), `# ${file}\n\n本文です。\n`);
  }
  await mkdir(path.join(vault, '.obsidian'), { recursive: true });
  const bin = path.join(tmp, 'bin');
  await mkdir(bin);
  if (claude) { await writeFile(path.join(bin, 'claude'), '#!/bin/sh\n'); await chmod(path.join(bin, 'claude'), 0o755); }
  configFile = path.join(tmp, 'app', 'bragi.config.json');
  const scope = { kind: 'obsidian', folders: ['記事', '下書き'] };
  await mkdir(path.dirname(configFile), { recursive: true });
  await writeFile(configFile, JSON.stringify({ layout: 'plain', vault, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', agent: 'claude', scope }));
  env = { PATH: bin, APPDATA: path.join(tmp, 'AppData'), BRAGI_AGENT: 'claude', ...(keyed ? { BRAGI_ANTHROPIC_API_KEY: STAND_IN } : {}) };
  stored = [];
  const setup = { configFile, home: tmp, env, secrets: testSecrets({ stored }), lookup: { home: tmp, systemDirs: [] }, ...(probe ? { probe } : {}) };
  server = await createEditorServer({
    port: 0, desktopToken: null, webhookUrl: undefined, github: null, taskNotesDir: null, distill: null,
    draftsRoot: path.join(vault, '.bragi', 'runs'), ledgerDir: path.join(vault, '.bragi', 'ledger'), proposalsDir: path.join(vault, '.bragi', 'proposals'),
    plainRoot: vault, scope, ...(desktop ? { setup, activityLog: createActivityLog(path.join(tmp, 'app', 'activation.jsonl')) } : {}),
  });
  origin = `http://127.0.0.1:${server.address().port}`;
}

test.afterEach(async () => { if (server) await new Promise(resolve => server.close(resolve)); server = null; await rm(tmp, { recursive: true, force: true }); });

// What the desktop shell offers the page; here the two buttons only note that they were pressed.
const withShell = (page: Page) => page.addInitScript(() => {
  const w = window as any;
  w.revealed = [];
  w.bragiDesktop = { revealWorkspace: async () => { w.revealed.push('workspace'); return true; }, revealActivityLog: async () => { w.revealed.push('log'); return true; } };
});

// A wide box around everything drawn must stay inside the viewport: checked from rects, since html/body clip overflow.
async function expectNoOverflow(page: Page, width: number) {
  const bad = await page.evaluate(vw => {
    const out: string[] = [];
    for (const el of document.querySelectorAll('main.settings, main.settings *')) {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.left < -1 || r.right > vw + 1) out.push(`${el.tagName}.${(el as HTMLElement).className} [${r.left.toFixed(1)}, ${r.right.toFixed(1)}]`);
    }
    if (document.documentElement.scrollWidth > vw) out.push(`document ${document.documentElement.scrollWidth} > ${vw}`);
    return out;
  }, width);
  expect(bad).toEqual([]);
}

for (const lang of ['ja', 'en'] as const) {
  const d = (lang === 'ja' ? ja : en) as Record<string, any>;
  test.describe(`settings (${lang})`, () => {
    test.use({ locale: lang === 'en' ? 'en-US' : 'ja-JP' });

    test('opens from the top bar, names the workspace with no path, and keeps the other tabs', async ({ page }) => {
      await start();
      await withShell(page);
      await page.goto(`${origin}/?lang=${lang}`);
      const side = page.locator('nav.side');
      await side.locator('a[data-view="settings"]').click();
      await expect(page).toHaveURL(/#\/settings$/);
      await expect(page.getByRole('heading', { level: 1, name: d['settings.title'] })).toBeVisible();
      await expect(side.locator('a[data-view="settings"]')).toHaveAttribute('aria-current', 'page');
      await expect(side.locator('a[data-view="settings"]')).toHaveText(d['shell.tab.settings']);
      // Unified sidebar IA: Drafts, Done, Style rules, Examples, Suggested rules, Archive, Settings are all directly visible (no ライブラリ toggle).
      for (const view of ['mine', 'done', 'ledger', 'examples', 'proposals', 'archived', 'settings']) await expect(side.locator(`a[data-view="${view}"]`)).toBeVisible();
      await expect(page.getByTestId('settings-workspace')).toHaveText(d['settings.where.obsidian'].replace('{name}', 'ノート'));
      await expect(page.getByTestId('settings-count')).toHaveText((lang === 'ja' ? '2 つのフォルダから 3 件' : '3 documents from 2 folders'));
      // No raw path, and no middle dot used as a meta separator, anywhere on the page.
      const text = await page.getByTestId('settings').innerText();
      expect(text).not.toContain(tmp);
      expect(text).not.toMatch(/\/(?:Users|home|private|tmp|var)\//);
      expect(text).not.toMatch(/[·]|\s・\s/);
      await expect(page.getByRole('button', { name: d['settings.reveal'] })).toHaveCount(2);
      await page.getByTestId('settings-workspace').locator('xpath=ancestor::section').getByRole('button', { name: d['settings.reveal'] }).click();
      await page.getByRole('region', { name: d['settings.activity.title'] }).getByRole('button', { name: d['settings.reveal'] }).click();
      expect(await page.evaluate(() => (window as any).revealed)).toEqual(['workspace', 'log']);
      // Back to the list from the sidebar.
      await side.locator('a[data-view="mine"]').click();
      await expect(page).not.toHaveURL(/settings/);
    });

    test('changing the range goes through the range screen and comes back to Settings', async ({ page }) => {
      await start();
      await page.goto(`${origin}/?lang=${lang}#/settings`);
      await page.getByRole('button', { name: d['dash.scope.change'] }).click();
      await expect(page.getByRole('heading', { name: d['setup.obsidian.title'] })).toBeVisible();
      await page.getByRole('row').filter({ hasText: '下書き' }).first().getByRole('checkbox').uncheck();
      await page.getByRole('button', { name: d['setup.rescope.save'] }).click();
      await expect(page.getByRole('heading', { level: 1, name: d['settings.title'] })).toBeVisible();
      await expect(page.getByTestId('settings-count')).toHaveText(lang === 'ja' ? '1 つのフォルダから 2 件' : '2 documents from 1 folder');
      expect(JSON.parse(await readFile(configFile, 'utf8')).scope).toEqual({ kind: 'obsidian', folders: ['記事'] });
    });

    test('Codex inherits its model, saves an override and returns to the default', async ({ page }) => {
      await start();
      await mkdir(path.join(tmp, '.codex'));
      await writeFile(path.join(tmp, '.codex/config.toml'), 'model = "custom-v1"\n');
      await writeFile(path.join(tmp, 'bin/codex'), '#!/bin/sh\n', { mode: 0o755 });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${origin}/?lang=${lang}#/settings`);
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      const card = page.locator('[data-agent="codex"]');
      await card.getByRole('radio').check();
      const model = page.getByLabel(d['agent.model.label']);
      await expect(model).toHaveAttribute('placeholder', /custom-v1/);
      await expect(card).toContainText('~/bin/codex');
      await expect(page.getByText(d['settings.agent.lead'], { exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: d['settings.mcp.title'] })).toBeVisible();
      await expect(page.getByText(d['settings.mcp.lead'], { exact: true })).toBeVisible();
      const save = page.getByRole('button', { name: d['agent.model.save'] });
      await model.fill('--invalid');
      await save.click();
      await expect(page.locator('[data-section="agent"]').getByRole('alert')).toHaveText(d['agent.error.invalid_model']);
      await model.fill('gpt-6.3-astra');
      await save.click();
      await expect(card).toContainText('gpt-6.3-astra');
      await expectNoOverflow(page, 390);
      await page.reload();
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      await expect(model).toHaveValue('gpt-6.3-astra');
      await model.fill('draft-model');
      await page.locator('[data-agent="claude"]').getByRole('radio').check();
      await card.getByRole('radio').check();
      await expect(model).toHaveValue('draft-model');
      await expect(save).toBeEnabled();
      await page.getByRole('button', { name: /custom-v1/ }).click();
      await save.click();
      await expect(card).toContainText('custom-v1');
      expect(JSON.parse(await readFile(configFile, 'utf8')).provider.model).toBeUndefined();
    });

    test('the agent: Claude Code is found; choosing the API key asks for a key, saves it, and never shows it', async ({ page }) => {
      await start();
      await page.goto(`${origin}/?lang=${lang}#/settings`);
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      const cards = page.getByRole('radiogroup', { name: d['settings.agent.title'] });
      const claude = cards.getByRole('radio', { name: /Claude Code/ }), api = cards.getByRole('radio', { name: d['settings.agent.api'] });
      await expect(claude).toBeChecked();
      await expect(page.locator('[data-agent="claude"]')).toContainText(d['settings.agent.claude.found']);
      await expect(page.locator('[data-agent="claude"]')).toHaveClass(/\bon\b/);
      await expect(page.locator('#settings-key-input')).toHaveCount(0);
      await api.check();
      // Nothing is changed until a key is saved.
      await expect(api).toBeChecked();
      expect(JSON.parse(await readFile(configFile, 'utf8')).agent).toBe('claude');
      const input = page.locator('#settings-key-input');
      await expect(input).toHaveAttribute('type', 'password');
      await expect(page.getByRole('button', { name: d['settings.key.save'] })).toBeDisabled();
      await input.fill('not-a-key');
      await page.getByRole('button', { name: d['settings.key.save'] }).click();
      await expect(page.getByRole('alert')).toHaveText(d['setup.err.badKey']);
      expect(stored).toEqual([]);
      await input.fill(STAND_IN);
      await page.getByRole('button', { name: d['settings.key.save'] }).click();
      await expect(page.getByRole('status')).toHaveText(d['settings.key.saved']);
      expect(stored).toEqual([STAND_IN]);
      expect(JSON.parse(await readFile(configFile, 'utf8')).agent).toBe('anthropic');
      await expect(input).toHaveValue('');
      await expect(page.locator('[data-agent="anthropic"]')).toContainText(d['settings.agent.api.set']);
      // The key is in no file and nowhere on the page, also after a reload.
      expect(await readFile(configFile, 'utf8')).not.toContain('SECRET');
      await page.reload();
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      await expect(page.getByRole('radio', { name: d['settings.agent.api'] })).toBeChecked();
      expect(await page.content()).not.toContain('E2ESECRET');
      // With a key kept, going back and forth switches at once, with no form to fill.
      await page.getByRole('radio', { name: /Claude Code/ }).check();
      await expect.poll(async () => JSON.parse(await readFile(configFile, 'utf8')).agent).toBe('claude');
      await page.getByRole('radio', { name: d['settings.agent.api'] }).check();
      await expect.poll(async () => JSON.parse(await readFile(configFile, 'utf8')).agent).toBe('anthropic');
      expect(stored).toEqual([STAND_IN]);
    });

    test('a key the agent refuses is not saved: the sentence says why, and the settings file is byte for byte as it was', async ({ page }) => {
      await start({ probe: async () => { throw new ProviderError('auth', 'anthropic'); } });
      await page.goto(`${origin}/?lang=${lang}#/settings`);
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      const before = await readFile(configFile);
      await page.getByRole('radio', { name: d['settings.agent.api'] }).check();
      await page.locator('#settings-key-input').fill(STAND_IN);
      await page.getByRole('button', { name: d['settings.key.save'] }).click();
      const alert = page.locator('[data-section="agent"]').getByRole('alert');
      await expect(alert).toHaveText(d['agent.error.auth']);
      expect(await readFile(configFile)).toEqual(before);
      expect(stored).toEqual([]);
      // The key stays in the writer's own field to be corrected, and nowhere else on the page.
      await expect(page.locator('#settings-key-input')).toHaveValue(STAND_IN);
      expect(await page.locator('[data-section="agent"]').innerText()).not.toContain('E2ESECRET');
      await expect(page.locator('[data-agent="anthropic"]')).toContainText(d['settings.agent.api.unset']);
    });

    test('Claude Code that does not answer its check is not switched to', async ({ page }) => {
      await start({ keyed: true, probe: async (choice: { id: string }) => { if (choice.id === 'claude-cli') throw new ProviderError('not_logged_in', 'claude-cli'); return { ok: true }; } });
      await writeFile(configFile, JSON.stringify({ ...JSON.parse(await readFile(configFile, 'utf8')), agent: 'anthropic' }));
      env.BRAGI_AGENT = 'anthropic';
      await page.goto(`${origin}/?lang=${lang}#/settings`);
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      await expect(page.getByRole('radio', { name: d['settings.agent.api'] })).toBeChecked();
      const before = await readFile(configFile);
      // The card goes back once the check fails, so this is a click, not check().
      await page.getByRole('radio', { name: /Claude Code/ }).click();
      await expect(page.locator('[data-section="agent"]').getByRole('alert')).toHaveText(d['agent.error.not_logged_in'].replace('{cmd}', 'claude'));
      await expect(page.getByRole('radio', { name: d['settings.agent.api'] })).toBeChecked();
      expect(await readFile(configFile)).toEqual(before);
    });

    test('without Claude Code on this Mac its card says so and cannot be chosen', async ({ page }) => {
      await start({ claude: false });
      await page.goto(`${origin}/?lang=${lang}#/settings`);
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      await expect(page.locator('[data-agent="claude"]')).toContainText(d['settings.agent.claude.missing']);
      await expect(page.getByRole('radio', { name: /Claude Code/ })).toBeDisabled();
    });

    test('the agent connection: register, see it registered, take it out; the file keeps what was not Bragi', async ({ page }) => {
      await start();
      const file = path.join(tmp, '.claude.json');
      const cursorFile = path.join(tmp, '.cursor', 'mcp.json');
      await writeFile(file, JSON.stringify({ keep: 1, mcpServers: { other: { command: 'x' } } }));
      await mkdir(path.dirname(cursorFile), { recursive: true });
      await writeFile(cursorFile, JSON.stringify({ mcpServers: { other: { command: 'y' } } }));
      await page.goto(`${origin}/?lang=${lang}#/settings`);
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      const row = page.locator('li[data-client="claude-code"]'), desktop = page.locator('li[data-client="claude-desktop"]'), cursor = page.locator('li[data-client="cursor"]');
      await expect(row).toBeVisible();
      await expect(cursor).toBeVisible();
      await expect(row.getByTestId('registered-claude-code')).toHaveCount(0);
      await row.getByRole('button', { name: d['connect.register'] }).click();
      await expect(row.getByTestId('registered-claude-code')).toHaveText(d['settings.mcp.done']);
      await expect(row.getByRole('button', { name: d['settings.mcp.remove'] })).toBeVisible();
      await expect(desktop.getByRole('button', { name: d['connect.register'] })).toBeVisible();
      expect(Object.keys(JSON.parse(await readFile(file, 'utf8')).mcpServers)).toEqual(['other', 'bragi']);
      await cursor.getByRole('button', { name: d['connect.register'] }).click();
      await expect(cursor.getByTestId('registered-cursor')).toHaveText(d['settings.mcp.done']);
      expect(Object.keys(JSON.parse(await readFile(cursorFile, 'utf8')).mcpServers)).toEqual(['other', 'bragi']);
      await page.reload();
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      await expect(row.getByTestId('registered-claude-code')).toBeVisible();
      await expect(cursor.getByTestId('registered-cursor')).toBeVisible();
      await row.getByRole('button', { name: d['settings.mcp.remove'] }).click();
      await expect(row.getByTestId('registered-claude-code')).toHaveCount(0);
      await expect(row.getByRole('button', { name: d['connect.register'] })).toBeVisible();
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ keep: 1, mcpServers: { other: { command: 'x' } } });
      await cursor.getByRole('button', { name: d['settings.mcp.remove'] }).click();
      await expect(cursor.getByTestId('registered-cursor')).toHaveCount(0);
      expect(JSON.parse(await readFile(cursorFile, 'utf8'))).toEqual({ mcpServers: { other: { command: 'y' } } });
      // The old Connect address opens this same screen.
      await page.goto(`${origin}/?lang=${lang}#/connect`);
      await expect(page).toHaveURL(/#\/settings$/);
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      await expect(page.locator('li[data-client="claude-code"]')).toHaveAttribute('data-state', 'absent');
      await expect(page.locator('li[data-client="cursor"]')).toHaveAttribute('data-state', 'absent');
    });

    test('a settings file that cannot be read is shown as a problem, with no path', async ({ page }) => {
      await start();
      await writeFile(path.join(tmp, '.claude.json'), '{ not json');
      await page.goto(`${origin}/?lang=${lang}#/settings`);
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      const row = page.locator('li[data-client="claude-code"]');
      await expect(row.getByRole('alert')).toHaveText(d['connect.err.parse']);
      await expect(row.getByRole('button', { name: d['connect.recheck'] })).toBeVisible();
      expect(await page.getByTestId('settings').innerText()).not.toContain(tmp);
    });

    test('a failed first read of the agent shows a retry that recovers', async ({ page }) => {
      await start();
      await page.route('**/api/settings', route => route.abort('internetdisconnected'));
      await page.goto(`${origin}/?lang=${lang}#/settings`);
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      const row = page.locator('[data-section="agent"]');
      await expect(row.getByRole('alert')).toBeVisible();
      await expect(row.getByRole('radio')).toHaveCount(0);
      await page.unroute('**/api/settings');
      await row.getByRole('button', { name: d['load.retry'] }).click();
      await expect(row.getByRole('alert')).toHaveCount(0);
      await expect(row.getByRole('radio', { name: /Claude Code/ })).toBeChecked();
    });

    test('a sentence already on the agent card follows a language change', async ({ page }) => {
      await start();
      await page.goto(`${origin}/?lang=${lang}#/settings`);
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      await page.getByRole('radio', { name: d['settings.agent.api'] }).check();
      await page.locator('#settings-key-input').fill('not-a-key');
      await page.getByRole('button', { name: d['settings.key.save'] }).click();
      const alert = page.locator('[data-section="agent"]').getByRole('alert');
      await expect(alert).toHaveText(d['setup.err.badKey']);
      const otherDict = (lang === 'ja' ? en : ja) as Record<string, any>;
      await page.getByRole('tab', { name: d['settings.tab.general'] }).click();
      await page.getByRole('radiogroup', { name: d['settings.lang.title'] }).getByRole('radio', { name: lang === 'ja' ? 'English' : '日本語' }).click();
      await page.getByRole('tab', { name: otherDict['settings.tab.agent'] }).click();
      await expect(alert).toHaveText(otherDict['setup.err.badKey']);
    });

    test('the language switches at once, is remembered, and Settings stays open', async ({ page }) => {
      await start();
      await page.goto(`${origin}/?lang=${lang}#/settings`);
      const other = lang === 'ja' ? 'English' : '日本語', otherDict = (lang === 'ja' ? en : ja) as Record<string, any>;
      const group = page.getByRole('radiogroup', { name: d['settings.lang.title'] });
      await expect(group.getByRole('radio', { name: lang === 'ja' ? '日本語' : 'English' })).toHaveAttribute('aria-checked', 'true');
      // The chosen segment is framed by a gliding 1px rule-bordered thumb tile (no black fill).
      await expect(group).toHaveClass(/has-indicator/);
      await expect(group.locator('.settings-thumb')).toHaveCSS('background-color', 'rgb(251, 249, 244)');
      await expect(group.locator('.settings-thumb')).toHaveCSS('border-top-width', '1px');
      await group.getByRole('radio', { name: other }).click();
      await expect(page.getByRole('heading', { level: 1, name: otherDict['settings.title'] })).toBeVisible();
      await expect(page).toHaveURL(/#\/settings$/);
      await expect(page.locator('nav.side a[data-view="settings"]')).toHaveAttribute('aria-current', 'page');
      await expect(page.locator('nav.side a[data-view="settings"]')).toHaveText(otherDict['shell.tab.settings']);
      await expect(page.locator('html')).toHaveAttribute('lang', lang === 'ja' ? 'en' : 'ja');
      // Remembered: a new load without ?lang= opens in the chosen language.
      await page.goto(`${origin}/#/settings`);
      await page.reload();
      await expect(page.getByRole('heading', { level: 1, name: otherDict['settings.title'] })).toBeVisible();
      await page.getByRole('radiogroup', { name: otherDict['settings.lang.title'] }).getByRole('radio', { name: lang === 'ja' ? '日本語' : 'English' }).click();
      await expect(page.getByRole('heading', { level: 1, name: d['settings.title'] })).toBeVisible();
    });
  });
}

test.describe('layout', () => {
  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    test(`${width}px: one column with no overflow, in both agent states`, async ({ page }) => {
      await start();
      await withShell(page);
      await page.setViewportSize({ width, height });
      await page.goto(`${origin}/?lang=ja#/settings`);
      await expect(page.getByTestId('settings-workspace')).toBeVisible();
      await expectNoOverflow(page, width);
      const h1 = await page.locator('main.settings h1').boundingBox();
      const main = await page.locator('main.settings').boundingBox();
      if (width === 1440) expect(await page.locator('main.settings h1').evaluate(e => getComputedStyle(e).fontSize)).toBe('13px');
      const rows = page.locator('#settings-panel-general .settings-row');
      expect(await rows.count()).toBe(5); // workspace, language, theme, hygiene, activity log
      if (width === 1440) {
        // Direction A Settings: editorial column (.settings-wrap, max 928px) with 2-column label/control rows.
        const wrap = await page.locator('.settings-wrap').boundingBox();
        expect(Math.round(wrap!.width)).toBeLessThanOrEqual(928);
        expect(Math.round(wrap!.width)).toBeGreaterThanOrEqual(680);
        expect(h1!.x).toBe(216 + 20); // the titlebar names the view at the list's own left edge
        const bodyCount = await page.locator('#settings-panel-general .settings-body').count();
        expect(bodyCount).toBeGreaterThanOrEqual(4);
      } else {
        const cols = await rows.first().evaluate(e => getComputedStyle(e).gridTemplateColumns.split(' ').length);
        expect(cols).toBe(1);
        expect(main!.width).toBeLessThanOrEqual(390);
      }
      await page.getByRole('tab', { name: 'エージェント・MCP' }).click();
      await expect(page.locator('li[data-client="claude-code"]')).toBeVisible();
      await page.getByRole('radio', { name: 'Anthropic API キー' }).check();
      await expect(page.locator('#settings-key-input')).toBeVisible();
      await expectNoOverflow(page, width);
    });
  }
});

test.describe('server mode', () => {
  test('Settings shows the workspace and the language only: no agent, connection, log or range buttons, and the APIs answer 404', async ({ page }) => {
    await start({ desktop: false });
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(`${origin}/#/settings`);
    await expect(page.getByRole('heading', { level: 1, name: ja['settings.title'] })).toBeVisible();
    await expect(page.getByTestId('settings-workspace')).toBeVisible();
    await expect(page.locator('.settings-row')).toHaveCount(4); // workspace, hygiene (read-only), language, theme
    await expect(page.getByRole('button', { name: ja['dash.scope.change'] })).toHaveCount(0);
    await expect(page.getByRole('button', { name: ja['settings.reveal'] })).toHaveCount(0);
    await expect(page.getByText(ja['settings.mcp.title'])).toHaveCount(0);
    await expect(page.getByText(ja['settings.activity.title'])).toHaveCount(0);
    await expect(page.getByText(ja['settings.agent.title'])).toHaveCount(0);
    expect(await page.getByTestId('settings').innerText()).not.toContain(tmp);
    for (const url of ['/api/settings', '/api/mcp', '/api/activity/info', '/api/setup/inspect']) expect((await page.request.get(origin + url)).status()).toBe(404);
    expect(errors).toEqual([]);
  });
});
