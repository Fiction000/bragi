// Recent places in the desktop app: an Obsidian vault and a git clone with a (local, bare) remote, one press apart. The server
// runs in this process with a temporary home and a stand-in `claude`; nothing here reads or writes the real settings.
//   - the place heads the sidebar (under 1024px, the drawer): one place by its name, two or more as a switch, and in Settings,
//   - switching starts the page over: the article at the same address is the new place's, and undo has nothing of the old one,
//   - the clone shows its branch, and a count only once finishing has made a commit that was not sent,
//   - no screen shows where a folder is, and a place that is gone can be taken off the list.
// With BRAGI_EVIDENCE_DIR set it also saves the screens at 1440, 820 and 390, light and dark.
import { test, expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error a plain .mjs module without types
import { createEditorServer } from '../../server.mjs';
import { testSecrets } from '../fixtures/secret-store.mjs';
import ja from '../../src/locales/ja.ts';

const d = ja as Record<string, any>;
let tmp: string, vault: string, blog: string, remote: string, server: any, origin: string;
const SAVED_ENV = ['HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM'];
let oldEnv: Record<string, string | undefined> = {};
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const api = (url: string, body: unknown) => fetch(origin + url, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) });

async function start() {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-recent-e2e-')));
  oldEnv = Object.fromEntries(SAVED_ENV.map(key => [key, process.env[key]]));
  Object.assign(process.env, { HOME: tmp, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
  vault = path.join(tmp, 'ノート');
  await mkdir(path.join(vault, '.obsidian'), { recursive: true });
  await mkdir(path.join(vault, 'posts'), { recursive: true });
  await writeFile(path.join(vault, 'posts', 'same.md'), '# ノートの記事\n\nノートの本文です。\n');
  blog = path.join(tmp, 'blog');
  remote = path.join(tmp, 'remote.git');
  await mkdir(path.join(blog, 'posts'), { recursive: true });
  await writeFile(path.join(blog, 'posts', 'same.md'), '# ブログの記事\n\nブログの本文です。\n');
  git(tmp, 'init', '--bare', '-q', '-b', 'main', remote);
  git(tmp, 'init', '-q', '-b', 'main', blog);
  git(blog, 'config', 'user.name', 'Test Writer');
  git(blog, 'config', 'user.email', 'writer@example.com');
  git(blog, 'add', '.');
  git(blog, 'commit', '-q', '-m', 'first');
  git(blog, 'remote', 'add', 'origin', remote);
  git(blog, 'push', '-q', '-u', 'origin', 'main');
  const bin = path.join(tmp, 'bin');
  await mkdir(bin);
  await writeFile(path.join(bin, 'claude'), '#!/bin/sh\n');
  await chmod(path.join(bin, 'claude'), 0o755);
  const configFile = path.join(tmp, 'app', 'bragi.config.json');
  const scope = { kind: 'obsidian', folders: ['posts'] };
  await mkdir(path.dirname(configFile), { recursive: true });
  await writeFile(configFile, JSON.stringify({ layout: 'plain', vault, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', agent: 'claude', claudeBin: path.join(bin, 'claude'), author: 'Sam', lang: 'ja', scope }, null, 2) + '\n');
  const env = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, BRAGI_AGENT: 'claude' };
  server = await createEditorServer({
    port: 0, desktopToken: null, webhookUrl: undefined, github: null, taskNotesDir: null, distill: null,
    draftsRoot: path.join(vault, '.bragi', 'runs'), ledgerDir: path.join(vault, '.bragi', 'ledger'), proposalsDir: path.join(vault, '.bragi', 'proposals'),
    plainRoot: vault, scope, setup: { configFile, home: tmp, env, secrets: testSecrets(), lookup: { home: tmp, systemDirs: [] } },
  });
  origin = `http://127.0.0.1:${server.address().port}`;
}

// Opens the clone once and comes back, so both places are remembered with the vault open.
async function rememberBoth() {
  expect((await api('/api/setup/location', { folder: blog, scope: { kind: 'github', folders: ['posts'] } })).status).toBe(200);
  const { workspaces } = await (await fetch(`${origin}/api/workspaces`)).json();
  expect((await api('/api/workspaces/switch', { id: workspaces[1].id })).status).toBe(200);
}

test.afterEach(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  server = null;
  for (const key of SAVED_ENV) { if (oldEnv[key] === undefined) delete process.env[key]; else process.env[key] = oldEnv[key]; }
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

function consoleErrors(page: Page) {
  const errors: string[] = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(e.message));
  return errors;
}

// The place heads the sidebar, or under 1024px the drawer; only the one on screen is meant.
const placeBar = (page: Page) => page.locator('[data-testid="workspace-bar"]:visible');

async function switchTo(page: Page, name: string) {
  const bar = placeBar(page);
  await bar.locator('.ws-toggle').click();
  await page.evaluate(() => { (window as any).beforeSwitch = true; });
  await bar.locator(`li[data-workspace="${name}"] .ws-open`).click();
  await expect(bar.locator('.ws-toggle .ws-name')).toHaveText(name);
  expect(await page.evaluate(() => (window as any).beforeSwitch), 'the page started over').toBeUndefined();
}

const openArticle = async (page: Page, title: string) => {
  await page.locator('.q-row').getByText(title).click();
  await expect(page.locator('.ProseMirror')).toBeVisible();
  return page.locator('.ProseMirror');
};
const typeAtEnd = async (page: Page, text: string) => {
  await page.locator('.ProseMirror p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.type(text);
  await expect(page.getByRole('status').filter({ hasText: d['save.saved'] })).toBeVisible();
};
const toList = async (page: Page) => {
  await page.locator('header.top a.masthead-back:visible').first().click();
  await expect(page.locator('.q-row').first()).toBeVisible();
};

test('two places, one press apart: nothing of one reaches the other, and the clone says what was not sent', async ({ page }) => {
  test.setTimeout(90_000);
  await start();
  const errors = consoleErrors(page);

  // One place: its name and kind at the head of the sidebar, no switch, and the one line below the list as before.
  await page.goto(`${origin}/`);
  await expect(page.locator('.dash-scope')).toBeVisible();
  await expect(placeBar(page).locator('.ws-here .ws-name')).toHaveText('ノート');
  await expect(placeBar(page).locator('.ws-toggle')).toHaveCount(0);
  await expect(page.getByTestId('git-state')).toHaveCount(0);

  await rememberBoth();
  await page.reload();
  await expect(placeBar(page).locator('.ws-toggle .ws-name')).toHaveText('ノート');
  await expect(page.getByTestId('git-state'), 'a vault says nothing about git').toHaveCount(0);

  // An edit in the vault, then over to the clone.
  await openArticle(page, 'ノートの記事');
  await typeAtEnd(page, 'ノートで足した。');
  await toList(page);
  await switchTo(page, 'blog');
  const gitState = page.getByTestId('git-state');
  await expect(gitState.locator('.git-branch')).toContainText('main');
  await expect(gitState.locator('.git-ahead'), 'nothing to send yet').toHaveCount(0);
  await expect(page.getByText('ノートの記事')).toHaveCount(0);

  const editor = await openArticle(page, 'ブログの記事');
  await editor.click();
  await page.keyboard.press('ControlOrMeta+z');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(editor).toContainText('ブログの本文です。');
  await expect(editor).not.toContainText('ノート');

  const remoteBefore = git(remote, 'rev-parse', 'main');
  await typeAtEnd(page, '追記。');
  await page.getByRole('button', { name: d['finish.button'] }).first().click();
  await page.getByRole('button', { name: d['finish.ask.confirm'] }).click();
  await expect(page.getByRole('status').filter({ hasText: d['finish.git.done'].split('{sha}')[0] })).toBeVisible({ timeout: 15_000 });
  expect(git(remote, 'rev-parse', 'main'), 'nothing was pushed').toBe(remoteBefore);
  await page.locator('header.top a.masthead-back:visible').first().click();
  await expect(gitState.locator('.git-ahead')).toHaveText(d['git.unpushed'].replace('{n}', '1'));

  // Settings shows the same, with the places as rows; back to the vault from there.
  await page.getByRole('link', { name: d['shell.tab.settings'] }).click();
  const where = page.locator('[data-section="where"]');
  await expect(where.locator('.git-ahead')).toHaveText(d['git.unpushed'].replace('{n}', '1'));
  await expect(where.locator('li[data-current]')).toHaveAttribute('data-workspace', 'blog');
  await where.locator('li[data-workspace="ノート"] .ws-open').click();
  await expect(page).toHaveURL(`${origin}/`);
  await expect(placeBar(page).locator('.ws-toggle .ws-name')).toHaveText('ノート');
  const back = await openArticle(page, 'ノートの記事');
  await expect(back).toContainText('ノートで足した。');
  await back.click();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(back).not.toContainText('ブログ');
  expect(await readFile(path.join(vault, 'posts', 'same.md'), 'utf8'), 'the vault file waits for its own finish').toBe('# ノートの記事\n\nノートの本文です。\n');
  expect(errors).toEqual([]);
});

test('a clone as the only place: no switch, and its branch heads the sidebar instead of the line below the list', async ({ page }) => {
  await start();
  expect((await api('/api/setup/location', { folder: blog, scope: { kind: 'github', folders: ['posts'] } })).status).toBe(200);
  const { workspaces } = await (await fetch(`${origin}/api/workspaces`)).json();
  expect((await api('/api/workspaces/remove', { id: workspaces[1].id })).status).toBe(200);
  await page.goto(`${origin}/`);
  await expect(page.locator('nav.side .git-branch').first()).toContainText('main');
  await expect(page.locator('nav.side .git-ahead')).toHaveCount(0);
  await expect(page.locator('.dash-scope')).toBeVisible();
  await expect(page.locator('.dash-scope .git-state')).toHaveCount(0);
  await expect(placeBar(page).locator('.ws-here .ws-name')).toHaveText('blog');
  await expect(placeBar(page).locator('.ws-toggle')).toHaveCount(0);
});

test('a place that went away says so, is not opened, and can be taken off the list', async ({ page }) => {
  await start();
  await rememberBoth();
  await page.goto(`${origin}/`);
  const bar = placeBar(page);
  await bar.locator('.ws-toggle').click();
  // Gone between the list being read and the press: the reason is said, and the row turns into a missing one.
  await rename(blog, `${blog}-moved`);
  await bar.locator('li[data-workspace="blog"] .ws-open').click();
  await expect(bar.getByRole('alert')).toHaveText(d['setup.err.missing']);
  const row = bar.locator('li[data-workspace="blog"]');
  await expect(row).toHaveAttribute('data-available', 'false');
  await expect(row).toContainText(d['workspace.missing']);
  await expect(row.locator('.ws-open')).toHaveCount(0);
  await row.getByRole('button', { name: d['workspace.removeAria'].replace('{name}', 'blog') }).click();
  await expect(bar.locator('.ws-toggle'), 'one place left: its name, no switch').toHaveCount(0);
  await expect(bar.locator('.ws-here .ws-name')).toHaveText('ノート');
  expect(await readFile(path.join(`${blog}-moved`, 'posts', 'same.md'), 'utf8')).toContain('ブログの本文です。');
});

test('the places at 1440, 820 and 390, light and dark: nothing overflows, no path shows, no console error', async ({ page }) => {
  test.setTimeout(120_000);
  await start();
  const long = path.join(tmp, 'a-rather-long-folder-name-for-a-writing-place-without-spaces');
  await mkdir(long);
  await writeFile(path.join(long, 'x.md'), '# x\n');
  expect((await api('/api/setup/location', { folder: long, scope: { kind: 'folder', folders: [''] } })).status).toBe(200);
  expect((await api('/api/setup/location', { folder: vault, scope: { kind: 'obsidian', folders: ['posts'] } })).status).toBe(200);
  expect((await api('/api/setup/location', { folder: blog, scope: { kind: 'github', folders: ['posts'] } })).status).toBe(200);
  git(blog, 'checkout', '-q', '-b', 'feat/a-long-branch-name-for-the-next-series-of-articles');
  git(blog, 'push', '-q', '-u', 'origin', 'HEAD');
  git(blog, 'commit', '-q', '--allow-empty', '-m', 'one');
  git(blog, 'commit', '-q', '--allow-empty', '-m', 'two');
  await rename(long, `${long}-moved`);
  const errors = consoleErrors(page);
  const evidence = process.env.BRAGI_EVIDENCE_DIR;

  const check = async (name: string) => {
    await page.waitForFunction(() => document.getAnimations().every(x => x.playState !== 'running' || (x.effect?.getComputedTiming().iterations ?? 1) === Infinity));
    const seen = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - innerWidth,
      text: document.body.innerText,
      labels: [...document.querySelectorAll('[title], [aria-label]')].map(e => `${e.getAttribute('title')} ${e.getAttribute('aria-label')}`).join('\n'),
      // A clipping ancestor would hide an overflow from the document's width, so the places' own boxes are measured too.
      outside: [...document.querySelectorAll('.ws-bar *, .ws-rows *, .git-state *')].filter(e => !e.classList.contains('sr-only') && e.getBoundingClientRect().right > innerWidth + 0.5).length,
    }));
    expect(seen.overflow, name).toBeLessThanOrEqual(0);
    expect(seen.outside, name).toBe(0);
    for (const where of [tmp, os.tmpdir(), '/Users/']) expect(`${seen.text}\n${seen.labels}`, name).not.toContain(where);
    if (evidence) await page.screenshot({ path: path.join(evidence, `${name}.png`), fullPage: true });
  };

  for (const theme of ['light', 'dark'] as const) for (const [width, height] of [[1440, 900], [820, 1180], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await page.goto(`${origin}/`);
    await page.evaluate(mode => localStorage.setItem('bragi.theme', mode), theme);
    await page.goto('about:blank');
    await page.goto(`${origin}/`);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    if (width < 1024) await page.locator('.mhead-menu').click();
    const bar = placeBar(page);
    await expect(page.locator('[data-testid="git-state"]:visible .git-ahead')).toHaveText(d['git.unpushed'].replace('{n}', '2'));
    await check(`1-list-${theme}-${width}`);
    await bar.locator('.ws-toggle').click();
    await expect(bar.locator('li')).toHaveCount(3);
    await check(`2-list-open-${theme}-${width}`);
    await page.goto(`${origin}/#/settings`);
    await expect(page.locator('[data-section="where"] li')).toHaveCount(3);
    await check(`3-settings-${theme}-${width}`);
  }
  // English wording of the same screen.
  await page.goto(`${origin}/?lang=en`);
  await page.locator('.mhead-menu').click();
  await expect(page.locator('[data-testid="git-state"]:visible .git-ahead')).toHaveText('2 unpushed');
  await placeBar(page).locator('.ws-toggle').click();
  await check('4-list-open-en-390');
  expect(errors).toEqual([]);
});
