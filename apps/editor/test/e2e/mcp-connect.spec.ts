// "Connect your agent", in Japanese and in English, against the server started the way the desktop app starts it, in a
// temporary home: one press registers, it stays registered after a reload, pressing again changes nothing, a broken file
// is shown and left alone. The same build started with flags (server mode) has no entry point and no API.
import { test, expect, type Locator, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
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
  // Built by hand with a minimal PATH (just Node) so real CLIs like codex/agy on the developer's machine never leak in.
  env = { PATH: path.dirname(process.execPath), SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: path.join(home, '.config'), TMPDIR: home };
  const vault = path.join(home, 'notes');
  await mkdir(path.join(vault, '.bragi', 'ledger'), { recursive: true });
  await writeFile(path.join(vault, 'article.md'), '# Article\n\nText.\n');
  await writeFile(path.join(vault, '.bragi', 'ledger', 'D-2026-12-05-e2e.md'), '---\nid: D-2026-12-05-e2e\nscope: global\nkind: fact-policy\nstatus: active\ndecided_by: Sam\ndecided_at: 2026-12-05\nsource: written by hand\n---\n\nE2E-DECISION: state only what the source gives.\n');
  await writeFile(path.join(home, 'bragi.config.json'), JSON.stringify({ layout: 'plain', vault, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals' }));
});
test.afterEach(async () => { await stopServer(server); await rm(home, { recursive: true, force: true }); });

const desktop = (extra: NodeJS.ProcessEnv = {}) => start(['--desktop'], { BRAGI_CONFIG: path.join(home, 'bragi.config.json'), ...extra });

async function installFakeCli(binDir: string, name: string, scriptBody: string) {
  await mkdir(binDir, { recursive: true });
  const scriptPath = path.join(binDir, `${name}-impl.mjs`);
  await writeFile(scriptPath, `import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const argv = process.argv.slice(2);
${scriptBody}
`);
  if (process.platform === 'win32') {
    await writeFile(path.join(binDir, `${name}.cmd`), `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
    return;
  }
  const shPath = path.join(binDir, name);
  await writeFile(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`);
  await chmod(shPath, 0o755);
}

for (const lang of ['ja', 'en'] as const) {
  const d = (lang === 'ja' ? ja : en) as Record<string, any>;
  test.describe(`connect your agent (${lang})`, () => {
    test.use({ locale: lang === 'en' ? 'en-US' : 'ja-JP' });

    test('one press registers, survives a reload, and pressing again changes nothing', async ({ page }) => {
      await desktop();
      const file = path.join(home, '.claude.json');
      await writeFile(file, JSON.stringify({ keep: 1, mcpServers: { other: { command: 'x' } } }));
      await page.goto(`${origin}/?lang=${lang}`);
      // The agent connection lives in Settings -> Agent & MCP tab.
      await page.getByRole('link', { name: d['shell.tab.settings'] }).click();
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      await expect(page.getByRole('heading', { name: d['settings.mcp.title'] })).toBeVisible();
      const row = page.locator('li[data-client="claude-code"]');
      await expect(row).toHaveAttribute('data-state', 'absent');
      // Settings never prints a path of this machine.
      await expect(page.getByTestId('settings')).not.toContainText(file);
      await row.getByRole('button', { name: d['connect.register'] }).click();
      await expect(row).toHaveAttribute('data-state', 'current');
      await expect(row.getByRole('status')).toHaveText(d['connect.done.claude-code']);
      const written = await readFile(file, 'utf8'), saved = JSON.parse(written);
      expect([saved.keep, Object.keys(saved.mcpServers)]).toEqual([1, ['other', 'bragi']]);

      await page.reload();
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      await expect(row).toHaveAttribute('data-state', 'current');
      // Registering again changes nothing: the screen offers 外す instead of a second press, so the server is asked directly.
      const again = await page.request.post(`${origin}/api/mcp/register`, { headers: { origin }, data: { client: 'claude-code' } });
      expect(again.status()).toBe(200);
      expect(await readFile(file, 'utf8')).toBe(written);

      // An entry left by an earlier location of the app is offered an update, and converges.
      await writeFile(file, JSON.stringify({ ...saved, mcpServers: { ...saved.mcpServers, bragi: { type: 'stdio', command: '/old/Bragi', args: [], env: {} } } }));
      await page.reload();
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      await expect(row).toHaveAttribute('data-state', 'outdated');
      await row.getByRole('button', { name: d['connect.update'] }).click();
      await expect(row).toHaveAttribute('data-state', 'current');
      expect(JSON.parse(await readFile(file, 'utf8')).mcpServers.bragi).toEqual(saved.mcpServers.bragi);

      const other = page.locator('li[data-client="claude-desktop"]');
      await other.getByRole('button', { name: d['connect.register'] }).click();
      await expect(other.getByRole('status')).toHaveText(d['connect.done.claude-desktop']);

      const cursor = page.locator('li[data-client="cursor"]');
      await expect(cursor).toContainText('Cursor');
      await cursor.getByRole('button', { name: d['connect.register'] }).click();
      await expect(cursor).toHaveAttribute('data-state', 'current');
      await expect(cursor.getByRole('status')).toHaveText(d['connect.done.cursor']);
      const cursorSaved = JSON.parse(await readFile(path.join(home, '.cursor', 'mcp.json'), 'utf8'));
      expect(cursorSaved.mcpServers.bragi.command).toBe(saved.mcpServers.bragi.command);
      expect(cursorSaved.mcpServers.bragi.args).toEqual(saved.mcpServers.bragi.args);

      // Nobody opened the article: list_drafts and get_context find it in the index and make no run for it.
      const runs = path.join(home, 'notes', '.bragi', 'runs');
      const runsNow = async () => (await readdir(runs).catch(() => [] as string[])).filter(n => !n.startsWith('.'));
      expect((await page.request.get(`${origin}/api/dashboard`)).status()).toBe(200);
      const { results: [listed] } = await callMcp(saved.mcpServers.bragi, [['tools/call', { name: 'list_drafts', arguments: {} }]], { baseEnv: env });
      const slug = /"slug": "([^"]+)"/.exec(listed.content[0].text)![1];
      const { results: [context] } = await callMcp(saved.mcpServers.bragi, [['tools/call', { name: 'get_context', arguments: { slug } }]], { baseEnv: env });
      expect(context.content[0].text).toContain('E2E-DECISION');
      expect(await runsNow()).toEqual([]);

      await page.getByText(d['connect.manual'], { exact: true }).click();
      expect(JSON.parse(await page.locator('.connect-manual pre').innerText()).mcpServers.bragi.args).toEqual(saved.mcpServers.bragi.args);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    });

    test('a broken settings file is shown as an error, left alone, and can be checked again', async ({ page }) => {
      await desktop();
      const file = path.join(home, '.claude.json');
      await writeFile(file, '{ broken');
      await page.goto(`${origin}/?lang=${lang}#/settings`);
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      const row = page.locator('li[data-client="claude-code"]');
      await expect(row).toHaveAttribute('data-state', 'error');
      await expect(row.getByRole('alert')).toHaveText(d['connect.err.parse']);
      await expect(row.getByRole('button', { name: d['connect.register'] })).toHaveCount(0);
      await row.getByRole('button', { name: d['connect.recheck'] }).click();
      await expect(row.getByRole('alert')).toHaveText(d['connect.err.parse']);
      expect(await readFile(file, 'utf8')).toBe('{ broken');
      await writeFile(file, '{}');
      await row.getByRole('button', { name: d['connect.recheck'] }).click();
      await expect(row).toHaveAttribute('data-state', 'absent');
    });

    test('a file broken after the page was read refuses the press', async ({ page }) => {
      await desktop();
      const file = path.join(home, '.claude.json');
      await page.goto(`${origin}/?lang=${lang}#/settings`);
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      const row = page.locator('li[data-client="claude-code"]');
      await expect(row).toHaveAttribute('data-state', 'absent');
      await writeFile(file, '[1]');
      await row.getByRole('button', { name: d['connect.register'] }).click();
      await expect(row.getByRole('alert')).toHaveText(d['connect.err.shape']);
      expect(await readFile(file, 'utf8')).toBe('[1]');
    });

    // A read of the state that the test holds: it is answered by the server at once (so it describes that moment) and
    // reaches the page only when released.
    async function holdNextRead(page: Page, change: (body: any) => void = () => {}) {
      let release!: () => void, arrived!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; }), held = new Promise<void>(resolve => { arrived = resolve; });
      await page.route('**/api/mcp', async route => {
        const response = await route.fetch(), body = await response.json();
        change(body);
        arrived();
        await gate;
        await route.fulfill({ response, json: body });
      }, { times: 1 });
      return { held, async release() { const delivered = page.waitForResponse('**/api/mcp'); release(); await (await delivered).finished(); } };
    }
    async function twoRows(page: Page) {
      await desktop();
      const broken = path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
      const other = process.platform === 'darwin' ? broken : process.platform === 'win32' ? path.join(home, 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json') : path.join(home, '.config', 'Claude', 'claude_desktop_config.json');
      await mkdir(path.dirname(other), { recursive: true });
      await writeFile(other, '{ broken');
      await page.goto(`${origin}/?lang=${lang}#/settings`);
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      const code = page.locator('li[data-client="claude-code"]'), app = page.locator('li[data-client="claude-desktop"]');
      await expect(app).toHaveAttribute('data-state', 'error');
      await expect(code).toHaveAttribute('data-state', 'absent');
      return { code, app, other, register: code.getByRole('button'), recheck: app.getByRole('button', { name: d['connect.recheck'] }) };
    }
    // Runs the button's own handler even while the button is disabled, so the order of answers can be tested apart from
    // what the screen lets a person press.
    const invoke = (button: Locator) => button.evaluate(element => {
      const props = Object.keys(element).find(key => key.startsWith('__reactProps$'))!;
      (element as any)[props].onClick();
    });

    test('register waits while the state is being read again', async ({ page }) => {
      const { register, recheck } = await twoRows(page);
      await expect(register).toBeEnabled();
      const read = await holdNextRead(page);
      await recheck.click();
      await read.held;
      await expect(register).toBeDisabled();
      await read.release();
      await expect(register).toBeEnabled();
    });

    test('register waits while the state is read after a refused press', async ({ page }) => {
      await desktop();
      await page.goto(`${origin}/?lang=${lang}#/settings`);
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      const code = page.locator('li[data-client="claude-code"]'), app = page.locator('li[data-client="claude-desktop"]');
      await expect(app.getByRole('button', { name: d['connect.register'] })).toBeEnabled();
      await writeFile(path.join(home, '.claude.json'), '[1]');
      const read = await holdNextRead(page);
      // Every drawing of the page from the refusal until the new read is answered: the other button is never offered.
      await page.evaluate(() => {
        const seen = window as unknown as { offered: boolean };
        seen.offered = false;
        new MutationObserver(() => {
          if (document.querySelector('li[data-client="claude-code"] [role=alert]') && !document.querySelector<HTMLButtonElement>('li[data-client="claude-desktop"] button')!.disabled) seen.offered = true;
        }).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
      });
      await code.getByRole('button').click();
      await read.held;
      await expect(code.getByRole('alert')).toHaveText(d['connect.err.shape']);
      await expect(app.getByRole('button', { name: d['connect.register'] })).toBeDisabled();
      expect(await page.evaluate(() => (window as unknown as { offered: boolean }).offered)).toBe(false);
      await read.release();
      await expect(app.getByRole('button', { name: d['connect.register'] })).toBeEnabled();
    });

    test('an older read that arrives after a registration does not undo it', async ({ page }) => {
      const { code, register, recheck } = await twoRows(page);
      const read = await holdNextRead(page);
      await recheck.click();
      await read.held;
      await invoke(register);
      await expect(code).toHaveAttribute('data-state', 'current');
      await read.release();
      await expect(recheck).toBeEnabled();
      await expect(code).toHaveAttribute('data-state', 'current');
    });

    // Marked so that applying the held read would show: the broken row would read as not registered.
    const marked = (body: any) => { body.clients[1] = { ...body.clients[1], state: 'absent', code: undefined }; };
    async function holdRegistration(page: Page) {
      let finish!: () => void;
      const gate = new Promise<void>(resolve => { finish = resolve; });
      await page.route('**/api/mcp/register', async route => { await gate; await route.continue(); });
      return () => finish();
    }

    test('a read that arrives while a registration is running is dropped', async ({ page }) => {
      const { code, app, register, recheck } = await twoRows(page);
      const finish = await holdRegistration(page);
      const read = await holdNextRead(page, marked);
      await recheck.click();
      await read.held;
      await invoke(register);
      await expect(register).toHaveText(d['connect.writing']);
      await read.release();
      // Nothing on the screen marks a dropped answer, so the page gets time to handle it before the registration ends.
      await page.waitForTimeout(300);
      await expect(app).toHaveAttribute('data-state', 'error');
      finish();
      await expect(code).toHaveAttribute('data-state', 'current');
      await expect(app).toHaveAttribute('data-state', 'error');
    });

    test('a read started while a registration is running is dropped when it arrives after it', async ({ page }) => {
      const { code, app, register, recheck } = await twoRows(page);
      const finish = await holdRegistration(page);
      await register.click();
      await expect(register).toHaveText(d['connect.writing']);
      const read = await holdNextRead(page, marked);
      await invoke(recheck);
      await read.held;
      finish();
      await expect(code).toHaveAttribute('data-state', 'current');
      await read.release();
      await expect(recheck).toBeEnabled();
      await expect(code).toHaveAttribute('data-state', 'current');
      await expect(app).toHaveAttribute('data-state', 'error');
    });

    test('on a phone the tab and the page fit', async ({ page }) => {
      await page.setViewportSize({ width: 375, height: 740 });
      await desktop();
      await page.goto(`${origin}/?lang=${lang}`);
      // A phone reaches Settings through the drawer behind the menu button.
      await page.locator('.mhead-menu').click();
      await page.getByRole('dialog').locator('a[data-view="settings"]').click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      await expect(page.locator('li[data-client]')).toHaveCount(4);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      const boxes = (selector: string) => page.locator(selector).evaluateAll(els => els.map(e => e.getBoundingClientRect().toJSON()));
      for (const box of [...await boxes('li[data-client] button'), ...await boxes('.mhead a, .mhead button')]) {
        expect(box.left).toBeGreaterThanOrEqual(0);
        expect(box.right).toBeLessThanOrEqual(375);
      }
      // The header's menu button, view name and pending link: none of them overlaps another.
      const tabs = await boxes('.mhead-menu, .mhead-title, .mhead-pending');
      for (let i = 0; i < tabs.length; i++) for (let j = i + 1; j < tabs.length; j++) {
        const a = tabs[i], b = tabs[j];
        expect(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top).toBe(true);
      }
    });

    test('Codex shows as permanent unavailable row when missing, and detected CLIs register and unregister cleanly', async ({ page }) => {
      // 1. Without codex or agy in PATH: Codex appears as unavailable, Antigravity is hidden.
      await desktop();
      await page.goto(`${origin}/?lang=${lang}#/settings`);
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      const codexMissing = page.locator('li[data-client="codex"]');
      await expect(codexMissing).toHaveAttribute('data-state', 'unavailable');
      await expect(codexMissing).toContainText(d['connect.state.unavailable']);
      await expect(codexMissing).toContainText(d['connect.unavailable'].replace('{name}', 'Codex'));
      await expect(codexMissing.getByRole('button')).toHaveCount(0);
      await expect(page.locator('li[data-client="antigravity"]')).toHaveCount(0);
      await expect(page.locator('.settings-clients')).not.toContainText(home);
      await expect(page.locator('.settings-clients')).not.toContainText('codex mcp');
      await stopServer(server);

      // 2. With fake codex and agy in PATH: both appear, register, survive reload, unregister, and mask CLI stderr.
      const binDir = path.join(home, 'e2e-bin');
      await mkdir(path.join(home, '.gemini/config'), { recursive: true }); // legacy agy layout
      const failFlag = path.join(home, 'agy-fail.flag');
      const canary = 'E2E_RAW_STDERR_CANARY_8888';
      await installFakeCli(binDir, 'codex', `
const file = path.join(process.env.HOME || process.env.USERPROFILE, '.codex', 'config.toml');
const q = s => JSON.stringify(s);
if (argv[0] === 'mcp' && argv[1] === 'add') {
  const env = {};
  let i = 3;
  while (i < argv.length && argv[i] !== '--') { if (argv[i] === '--env') { const kv = argv[++i]; const eq = kv.indexOf('='); env[kv.slice(0, eq)] = kv.slice(eq + 1); } i++; }
  const cmd = argv[i + 1], args = argv.slice(i + 2);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, ['[mcp_servers.bragi]', 'command = ' + q(cmd), 'args = [' + args.map(q).join(', ') + ']', '', '[mcp_servers.bragi.env]', ...Object.entries(env).map(([k, v]) => k + ' = ' + q(v))].join('\\n') + '\\n');
  process.exit(0);
}
if (argv[0] === 'mcp' && argv[1] === 'remove') {
  if (existsSync(file)) writeFileSync(file, '');
  process.exit(0);
}
process.exit(1);
`);
      await installFakeCli(binDir, 'agy', `
const file = path.join(process.env.HOME || process.env.USERPROFILE, '.gemini', 'config', 'mcp_config.json');
if (argv[0] === 'mcp' && argv[1] === 'list') { console.log('No MCP servers configured.'); process.exit(0); }
if (existsSync(${JSON.stringify(failFlag)})) { console.error(${JSON.stringify(canary)}); process.exit(1); }
if (argv[0] === 'mcp' && argv[1] === 'add') {
  const env = {};
  let i = 2;
  while (i < argv.length && argv[i].startsWith('-')) { if (argv[i] === '--env') { const kv = argv[++i]; const eq = kv.indexOf('='); env[kv.slice(0, eq)] = kv.slice(eq + 1); } i++; }
  const name = argv[i++], command = argv[i++], args = argv.slice(i);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ mcpServers: { [name]: { command, args, env, disabled: false } } }, null, 2) + '\\n');
  process.exit(0);
}
if (argv[0] === 'mcp' && argv[1] === 'remove') {
  writeFileSync(file, JSON.stringify({ mcpServers: {} }, null, 2) + '\\n');
  process.exit(0);
}
process.exit(1);
`);
      await desktop({ PATH: `${binDir}${path.delimiter}${path.dirname(process.execPath)}` });
      await page.goto(`${origin}/?lang=${lang}#/settings`);
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();

      const codex = page.locator('li[data-client="codex"]');
      const agy = page.locator('li[data-client="antigravity"]');
      await expect(codex).toHaveAttribute('data-state', 'absent');
      await expect(agy).toHaveAttribute('data-state', 'absent');

      await codex.getByRole('button', { name: d['connect.register'] }).click();
      await expect(codex).toHaveAttribute('data-state', 'current');
      await expect(codex.getByRole('status')).toHaveText(d['connect.done.generic'].replace('{name}', 'Codex'));

      await agy.getByRole('button', { name: d['connect.register'] }).click();
      await expect(agy).toHaveAttribute('data-state', 'current');
      await expect(agy.getByRole('status')).toHaveText(d['connect.done.generic'].replace('{name}', 'Antigravity'));

      await page.reload();
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      await expect(codex).toHaveAttribute('data-state', 'current');
      await expect(agy).toHaveAttribute('data-state', 'current');

      await codex.getByRole('button', { name: d['settings.mcp.remove'] }).click();
      await expect(codex).toHaveAttribute('data-state', 'absent');
      await agy.getByRole('button', { name: d['settings.mcp.remove'] }).click();
      await expect(agy).toHaveAttribute('data-state', 'absent');

      // When a CLI fails with sensitive stderr, the UI shows the localized error message and never leaks stderr.
      await writeFile(failFlag, '1');
      await agy.getByRole('button', { name: d['connect.register'] }).click();
      await expect(agy.getByRole('alert')).toHaveText(d['connect.err.cli']);
      await expect(page.getByTestId('settings')).not.toContainText(canary);
    });

    test('renders and registers a client added by the server registry without UI changes', async ({ page }) => {
      await desktop();
      await page.route('**/api/mcp', async route => {
        const response = await route.fetch(), body = await response.json();
        body.clients.push({ id: 'windsurf', name: 'Windsurf', mode: 'ownCli', state: 'absent' });
        await route.fulfill({ response, json: body });
      });
      await page.route('**/api/mcp/register', async route => {
        const body = route.request().postDataJSON();
        if (body?.client === 'windsurf') {
          await route.fulfill({ status: 200, json: { id: 'windsurf', name: 'Windsurf', mode: 'ownCli', state: 'current' } });
          return;
        }
        await route.continue();
      });
      await page.goto(`${origin}/?lang=${lang}#/settings`);
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      const windsurf = page.locator('li[data-client="windsurf"]');
      await expect(windsurf).toContainText('Windsurf');
      await expect(windsurf).toHaveAttribute('data-state', 'absent');
      await windsurf.getByRole('button', { name: d['connect.register'] }).click();
      await expect(windsurf).toHaveAttribute('data-state', 'current');
      await expect(windsurf.getByRole('status')).toHaveText(d['connect.done.generic'].replace('{name}', 'Windsurf'));
    });

    test('copies JSON and TOML config snippets with zero secrets and hides them when blocked', async ({ page }) => {
      const secretKeys = ['BRAGI_ANTHROPIC_API_KEY', 'BRAGI_HERMES_API_KEY', 'OPENAI_API_KEY'] as const;
      const canaries = Object.fromEntries(secretKeys.map((key, i) => [key, `bragi-canary-e2e-${i}-${randomBytes(8).toString('hex')}`]));
      await desktop(canaries);
      await page.addInitScript(() => {
        const copied: string[] = [];
        (window as any).__copiedSnippets = copied;
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: async (text: string) => { copied.push(text); } },
        });
      });
      await page.goto(`${origin}/?lang=${lang}#/settings`);
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();

      const disclosure = page.getByTestId('mcp-snippets');
      await expect(disclosure).toBeVisible();
      await expect(disclosure).not.toHaveAttribute('open', '');
      // Collapsed by default: no raw paths or secrets visible on initial Settings render.
      await expect(page.getByTestId('mcp-snippet-code')).toBeHidden();
      expect(await page.getByTestId('settings').innerText()).not.toContain(home);

      await disclosure.locator('summary').click();
      await expect(disclosure).toHaveAttribute('open', '');

      // Default format is JSON.
      const code = page.getByTestId('mcp-snippet-code');
      const copyBtn = page.getByTestId('copy-mcp-snippet');
      await expect(code).toHaveAttribute('data-format', 'json');
      await expect(copyBtn).toHaveText(d['connect.manual.copy.json']);
      await copyBtn.click();
      await expect(page.getByTestId('copy-mcp-snippet-status')).toHaveText(d['connect.manual.copied']);
      await expect(copyBtn).toHaveAttribute('data-copy-state', 'copied');

      // Switch to TOML: previous status resets and TOML snippet copies cleanly.
      await disclosure.getByRole('radio', { name: 'TOML' }).click();
      await expect(page.getByTestId('copy-mcp-snippet-status')).toHaveCount(0);
      await expect(code).toHaveAttribute('data-format', 'toml');
      await expect(copyBtn).toHaveText(d['connect.manual.copy.toml']);
      await copyBtn.click();
      await expect(page.getByTestId('copy-mcp-snippet-status')).toHaveText(d['connect.manual.copied']);

      const copied = await page.evaluate(() => (window as any).__copiedSnippets as string[]);
      expect(copied).toHaveLength(2);
      const parsedJson = JSON.parse(copied[0]);
      expect(parsedJson.mcpServers.bragi.command).toBe(process.execPath);
      expect(parsedJson.mcpServers.bragi.args).toHaveLength(1);
      expect(parsedJson.mcpServers.bragi.env).toEqual({ BRAGI_CONFIG: path.join(home, 'bragi.config.json') });

      const parsedToml = JSON.parse(JSON.stringify(parseToml(copied[1])));
      expect(parsedToml.mcp_servers.bragi.command).toBe(process.execPath);
      expect(parsedToml.mcp_servers.bragi.args).toHaveLength(1);
      expect(parsedToml.mcp_servers.bragi.env).toEqual({ BRAGI_CONFIG: path.join(home, 'bragi.config.json') });

      for (const secret of Object.values(canaries)) {
        expect(copied[0]).not.toContain(secret);
        expect(copied[1]).not.toContain(secret);
      }

      // When clipboard access fails (both Clipboard API and execCommand fallback), shows localized failure notice.
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: async () => { throw new Error('denied'); } },
        });
        document.execCommand = () => false;
      });
      await copyBtn.click();
      await expect(page.getByTestId('copy-mcp-snippet-status')).toHaveText(d['connect.manual.copyFailed']);
      await expect(page.getByTestId('copy-mcp-snippet-status')).toHaveAttribute('role', 'alert');
      await expect(copyBtn).toHaveAttribute('data-copy-state', 'failed');

      // Narrow phone viewport fits without horizontal overflow even when the snippet panel is expanded.
      await page.setViewportSize({ width: 375, height: 740 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      // Blocked launch (App Translocation / DMG): hides snippet copy panel and shows the blocked alert.
      await page.route('**/api/mcp', async route => {
        const response = await route.fetch(), body = await response.json();
        body.blocked = 'temporary';
        body.snippets = null;
        await route.fulfill({ response, json: body });
      });
      await page.reload();
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      await expect(page.locator('[data-section="mcp"]').getByRole('alert')).toHaveText(d['connect.blocked.temporary']);
      await expect(page.getByTestId('mcp-snippets')).toHaveCount(0);
    });

    test('unknown error code falls back to a single alert without duplicating messages', async ({ page }) => {
      await desktop();
      let failAfterPress = false;
      await page.route('**/api/mcp', async route => {
        const response = await route.fetch(), body = await response.json();
        if (failAfterPress) {
          body.clients = body.clients.map((c: any) => (c.id === 'claude-code' ? { ...c, state: 'error', code: 'unknown_future_code' } : c));
        }
        await route.fulfill({ response, json: body });
      });
      await page.route('**/api/mcp/register', async route => {
        failAfterPress = true;
        await route.fulfill({ status: 500, json: { error: 'raw error', code: 'unknown_future_code' } });
      });
      await page.goto(`${origin}/?lang=${lang}#/settings`);
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      const row = page.locator('li[data-client="claude-code"]');
      await row.getByRole('button', { name: d['connect.register'] }).click();
      await expect(row).toHaveAttribute('data-state', 'error');
      await expect(row.getByRole('alert')).toHaveCount(1);
      await expect(row.getByRole('alert')).toHaveText(d['connect.err.cli']);
    });

    test('server mode shows no entry point and refuses the API', async ({ page }) => {
      await mkdir(path.join(home, 'notes', '.bragi', 'runs'), { recursive: true });
      await start(['--drafts-root', path.join(home, 'notes', '.bragi', 'runs'), '--ledger', path.join(home, 'notes', '.bragi', 'ledger')]);
      await page.goto(`${origin}/?lang=${lang}`);
      await expect(page.locator('nav.side a[data-view="ledger"]')).toBeVisible();
      // The old address opens Settings, which in server mode has no agent connection part.
      await page.goto(`${origin}/?lang=${lang}#/connect`);
      await expect(page.getByTestId('settings')).toBeVisible();
      await expect(page).toHaveURL(/#\/settings$/);
      await expect(page.locator('[data-section="mcp"]')).toHaveCount(0);
      await expect(page.locator('.connect-manual')).toHaveCount(0);
      expect((await page.request.get(`${origin}/api/mcp`)).status()).toBe(404);
      expect((await page.request.post(`${origin}/api/mcp/register`, { headers: { origin }, data: { client: 'claude-code' } })).status()).toBe(404);
      await expect(stat(path.join(home, '.claude.json'))).rejects.toThrow();
    });
  });
}
