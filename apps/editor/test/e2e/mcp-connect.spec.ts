// "Connect your agent", in Japanese and in English, against the server started the way the desktop app starts it, in a
// temporary home: one press registers, it stays registered after a reload, pressing again changes nothing, a broken file
// is shown and left alone. The same build started with flags (server mode) has no entry point and no API.
import { test, expect } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ja from '../../src/locales/ja.ts';
import en from '../../src/locales/en.ts';
// @ts-expect-error a plain .mjs fixture shared with the unit tests
import { callMcp } from '../fixtures/mcp-call.mjs';
// @ts-expect-error a plain .mjs fixture shared with the unit tests
import { stopServer } from '../fixtures/stop-server.mjs';

let home: string, env: NodeJS.ProcessEnv, server: ChildProcess, origin: string;

async function start(args: string[], extra: NodeJS.ProcessEnv = {}) {
  server = spawn(process.execPath, [path.resolve('server.mjs'), ...args, '--port', '0'], { env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
  let errors = '';
  server.stderr!.on('data', c => { errors += c; });
  origin = await new Promise((resolve, reject) => {
    server.stdout!.on('data', c => { const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(String(c)); if (m) resolve(m[1]); });
    server.on('exit', code => reject(new Error(`server exited ${code}: ${errors}`)));
  });
}

test.beforeEach(async () => {
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-connect-')));
  // Built by hand, so nothing points at the real home or the real settings.
  env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: path.join(home, '.config'), TMPDIR: home };
  const vault = path.join(home, 'notes');
  await mkdir(path.join(vault, '.bragi', 'ledger'), { recursive: true });
  await writeFile(path.join(vault, 'article.md'), '# Article\n\nText.\n');
  await writeFile(path.join(vault, '.bragi', 'ledger', 'D-2026-12-05-e2e.md'), '---\nid: D-2026-12-05-e2e\nscope: global\nkind: fact-policy\nstatus: active\ndecided_by: Sam\ndecided_at: 2026-12-05\nsource: written by hand\n---\n\nE2E-DECISION: state only what the source gives.\n');
  await writeFile(path.join(home, 'bragi.config.json'), JSON.stringify({ layout: 'plain', vault, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals' }));
});
test.afterEach(async () => { await stopServer(server); await rm(home, { recursive: true, force: true }); });

const desktop = () => start(['--desktop'], { BRAGI_CONFIG: path.join(home, 'bragi.config.json') });

for (const lang of ['ja', 'en'] as const) {
  const d = (lang === 'ja' ? ja : en) as Record<string, any>;
  test.describe(`connect your agent (${lang})`, () => {
    test.use({ locale: lang === 'en' ? 'en-US' : 'ja-JP' });

    test('one press registers, survives a reload, and pressing again changes nothing', async ({ page }) => {
      await desktop();
      const file = path.join(home, '.claude.json');
      await writeFile(file, JSON.stringify({ keep: 1, mcpServers: { other: { command: 'x' } } }));
      await page.goto(`${origin}/?lang=${lang}`);
      await page.getByRole('link', { name: d['shell.tab.connect'] }).click();
      await expect(page.getByRole('heading', { name: d['connect.title'] })).toBeVisible();
      const row = page.locator('li[data-client="claude-code"]');
      await expect(row.locator('.connect-state')).toHaveText(d['connect.state.absent']);
      await expect(row.locator('.connect-path')).toHaveText(file);
      await row.getByRole('button', { name: d['connect.register'] }).click();
      await expect(row.locator('.connect-state')).toHaveText(d['connect.state.current']);
      await expect(row.getByRole('status')).toHaveText(d['connect.done.claude-code']);
      const written = await readFile(file, 'utf8'), saved = JSON.parse(written);
      expect([saved.keep, Object.keys(saved.mcpServers)]).toEqual([1, ['other', 'bragi']]);

      await page.reload();
      await expect(row.locator('.connect-state')).toHaveText(d['connect.state.current']);
      await row.getByRole('button', { name: d['connect.again'] }).click();
      await expect(row.getByRole('status')).toHaveText(d['connect.done.claude-code']);
      expect(await readFile(file, 'utf8')).toBe(written);

      // An entry left by an earlier location of the app is offered an update, and converges.
      await writeFile(file, JSON.stringify({ ...saved, mcpServers: { ...saved.mcpServers, bragi: { type: 'stdio', command: '/old/Bragi', args: [], env: {} } } }));
      await page.reload();
      await expect(row.locator('.connect-state')).toHaveText(d['connect.state.outdated']);
      await row.getByRole('button', { name: d['connect.update'] }).click();
      await expect(row.locator('.connect-state')).toHaveText(d['connect.state.current']);
      expect(JSON.parse(await readFile(file, 'utf8')).mcpServers.bragi).toEqual(saved.mcpServers.bragi);

      const other = page.locator('li[data-client="claude-desktop"]');
      await other.getByRole('button', { name: d['connect.register'] }).click();
      await expect(other.getByRole('status')).toHaveText(d['connect.done.claude-desktop']);

      const { results: [listed] } = await callMcp(saved.mcpServers.bragi, [['tools/call', { name: 'list_drafts', arguments: {} }]], { baseEnv: env });
      const slug = /"slug": "([^"]+)"/.exec(listed.content[0].text)![1];
      const { results: [context] } = await callMcp(saved.mcpServers.bragi, [['tools/call', { name: 'get_context', arguments: { slug } }]], { baseEnv: env });
      expect(context.content[0].text).toContain('E2E-DECISION');

      await page.getByText(d['connect.manual'], { exact: true }).click();
      expect(JSON.parse(await page.locator('.connect-manual pre').innerText()).mcpServers.bragi.args).toEqual(saved.mcpServers.bragi.args);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    });

    test('a broken settings file is shown as an error, left alone, and can be checked again', async ({ page }) => {
      await desktop();
      const file = path.join(home, '.claude.json');
      await writeFile(file, '{ broken');
      await page.goto(`${origin}/?lang=${lang}#/connect`);
      const row = page.locator('li[data-client="claude-code"]');
      await expect(row.locator('.connect-state')).toHaveText(d['connect.state.error']);
      await expect(row.getByRole('alert')).toHaveText(d['connect.err.parse']);
      await expect(row.getByRole('button', { name: d['connect.register'] })).toHaveCount(0);
      await row.getByRole('button', { name: d['connect.recheck'] }).click();
      await expect(row.getByRole('alert')).toHaveText(d['connect.err.parse']);
      expect(await readFile(file, 'utf8')).toBe('{ broken');
      await writeFile(file, '{}');
      await row.getByRole('button', { name: d['connect.recheck'] }).click();
      await expect(row.locator('.connect-state')).toHaveText(d['connect.state.absent']);
    });

    test('a file broken after the page was read refuses the press', async ({ page }) => {
      await desktop();
      const file = path.join(home, '.claude.json');
      await page.goto(`${origin}/?lang=${lang}#/connect`);
      const row = page.locator('li[data-client="claude-code"]');
      await expect(row.locator('.connect-state')).toHaveText(d['connect.state.absent']);
      await writeFile(file, '[1]');
      await row.getByRole('button', { name: d['connect.register'] }).click();
      await expect(row.getByRole('alert')).toHaveText(d['connect.err.shape']);
      expect(await readFile(file, 'utf8')).toBe('[1]');
    });

    test('on a phone the tab and the page fit', async ({ page }) => {
      await page.setViewportSize({ width: 375, height: 740 });
      await desktop();
      await page.goto(`${origin}/?lang=${lang}`);
      await page.getByRole('link', { name: d['shell.tab.connect'] }).click();
      await expect(page.locator('li[data-client]')).toHaveCount(2);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      const boxes = (selector: string) => page.locator(selector).evaluateAll(els => els.map(e => e.getBoundingClientRect().toJSON()));
      for (const box of [...await boxes('li[data-client] button'), ...await boxes('.shell-tabs a')]) {
        expect(box.left).toBeGreaterThanOrEqual(0);
        expect(box.right).toBeLessThanOrEqual(375);
      }
      const tabs = await boxes('.shell-tabs a');
      for (let i = 1; i < tabs.length; i++) expect(tabs[i].left).toBeGreaterThanOrEqual(tabs[i - 1].right);
    });

    test('server mode shows no entry point and refuses the API', async ({ page }) => {
      await start(['--drafts-root', path.join(home, 'notes', '.bragi', 'runs'), '--ledger', path.join(home, 'notes', '.bragi', 'ledger')]);
      await page.goto(`${origin}/?lang=${lang}`);
      await expect(page.getByRole('link', { name: d['shell.tab.ledger'] })).toBeVisible();
      await expect(page.getByRole('link', { name: d['shell.tab.connect'] })).toHaveCount(0);
      await page.goto(`${origin}/?lang=${lang}#/connect`);
      await expect(page.getByRole('heading', { name: d['dash.title'] })).toBeVisible();
      await expect(page.getByRole('heading', { name: d['connect.title'] })).toHaveCount(0);
      expect((await page.request.get(`${origin}/api/mcp`)).status()).toBe(404);
      expect((await page.request.post(`${origin}/api/mcp/register`, { headers: { origin }, data: { client: 'claude-code' } })).status()).toBe(404);
      await expect(stat(path.join(home, '.claude.json'))).rejects.toThrow();
    });
  });
}
