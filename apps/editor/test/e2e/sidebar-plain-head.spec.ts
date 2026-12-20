// The top of the sidebar in a plain folder (item 97, Figma IA-5): where the writer is writing, its branch and the commits not
// sent, and 新しく書く, the screen's one black button. The list itself no longer carries any of the three. While the first-step
// card is open its own button is the black one, so 新しく書く steps down to an outline. Under 1024px the same block heads the
// drawer. The server runs in this process with a temporary home and a stand-in `claude`; every title here is made up.
import { test, expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error a plain .mjs module without types
import { createEditorServer } from '../../server.mjs';
import { testSecrets } from '../fixtures/secret-store.mjs';

const EVIDENCE = process.env.BRAGI_EVIDENCE_DIR;
const POSTS = ['冬の古書店の話', '日記を一年続けて変わったこと', '読書メモ 暇と退屈', 'ニュースレター 12 月号', '写真の現像の流れ', '週報 W49', 'リストの再描画を減らす', '旅の持ち物を見直す', 'コーヒー豆の記録', '講演メモ 小さなチーム'];
const SAVED_ENV = ['HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM'];
let tmp: string, server: any, origin: string, oldEnv: Record<string, string | undefined> = {};
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const api = (url: string, body: unknown) => fetch(origin + url, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) });

// A vault with one note, and a clone of ten posts with two commits not sent, open now: two places, the clone current.
async function start() {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-plain-head-')));
  oldEnv = Object.fromEntries(SAVED_ENV.map(key => [key, process.env[key]]));
  Object.assign(process.env, { HOME: tmp, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
  const vault = path.join(tmp, 'ノート');
  await mkdir(path.join(vault, '.obsidian'), { recursive: true });
  await mkdir(path.join(vault, 'posts'), { recursive: true });
  await writeFile(path.join(vault, 'posts', 'note.md'), '# ノートの記事\n\nノートの本文です。\n');
  const blog = path.join(tmp, 'ブログ原稿');
  const remote = path.join(tmp, 'remote.git');
  await mkdir(path.join(blog, 'posts'), { recursive: true });
  for (const [i, title] of POSTS.entries()) await writeFile(path.join(blog, 'posts', `post-${i}.md`), `# ${title}\n\n本文のサンプル ${i}。\n`);
  git(tmp, 'init', '--bare', '-q', '-b', 'main', remote);
  git(tmp, 'init', '-q', '-b', 'main', blog);
  git(blog, 'config', 'user.name', 'Test Writer');
  git(blog, 'config', 'user.email', 'writer@example.com');
  git(blog, 'add', '.');
  git(blog, 'commit', '-q', '-m', 'first');
  git(blog, 'remote', 'add', 'origin', remote);
  git(blog, 'push', '-q', '-u', 'origin', 'main');
  git(blog, 'commit', '-q', '--allow-empty', '-m', 'one');
  git(blog, 'commit', '-q', '--allow-empty', '-m', 'two');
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
  expect((await api('/api/setup/location', { folder: blog, scope: { kind: 'github', folders: ['posts'] } })).status).toBe(200);
}

test.beforeEach(start);
test.afterEach(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  server = null;
  for (const key of SAVED_ENV) { if (oldEnv[key] === undefined) delete process.env[key]; else process.env[key] = oldEnv[key]; }
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

const side = (page: Page) => page.locator('.shell-frame > nav.side');
const drawer = (page: Page) => page.locator('#side-drawer');
const settled = (page: Page) => page.waitForFunction(() => document.getAnimations().every(x => x.playState !== 'running' || (x.effect?.getComputedTiming().iterations ?? 1) === Infinity));
const shot = async (page: Page, name: string) => { if (EVIDENCE) { await mkdir(EVIDENCE, { recursive: true }); await page.screenshot({ path: path.join(EVIDENCE, `${name}.png`) }); } };

/** Every visible element filled with --accent, outside the obsidian mastheads (the same count as single-black-cta.spec.ts). */
const blacks = (page: Page) => page.evaluate(() => {
  const probe = document.createElement('i');
  probe.style.background = 'var(--accent)';
  document.body.append(probe);
  const accent = getComputedStyle(probe).backgroundColor;
  probe.remove();
  return [...document.querySelectorAll('body *')].filter(el => {
    if (el.closest('header.shell-masthead, header.mhead')) return false;
    for (let cur: Element | null = el; cur && cur !== document.body; cur = cur.parentElement) {
      const s = getComputedStyle(cur);
      if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).backgroundColor === accent;
  }).map(el => (el as HTMLElement).className || el.tagName);
});

test('1440×900: the place, its branch and 新しく書く head the sidebar, the list repeats none of them, and only one black shows', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(`${origin}/`);
  await expect(page.getByRole('heading', { level: 1, name: /^下書き/ })).toBeVisible();
  const nav = side(page);
  const bar = nav.getByTestId('workspace-bar');
  await expect(bar.locator('.ws-toggle .ws-name')).toHaveText('ブログ原稿');
  await expect(nav.getByTestId('git-state').locator('.git-branch')).toContainText('main');
  await expect(nav.getByTestId('git-state').locator('.git-ahead')).toHaveText('未送信 2 件');
  const create = nav.getByRole('button', { name: '新規作成' });
  await expect(create).toBeVisible();
  // The order: the place, the branch, the button, then the Documents group; the button spans the sidebar's width.
  const y = async (l: ReturnType<Page['locator']>) => (await l.boundingBox())!.y;
  expect(await y(bar)).toBeLessThan(await y(nav.getByTestId('git-state')));
  expect(await y(nav.getByTestId('git-state'))).toBeLessThan(await y(create));
  expect(await y(create)).toBeLessThan(await y(nav.locator('.side-group').first()));
  const [btn, items] = [(await create.boundingBox())!, (await nav.locator('.side-item').first().boundingBox())!];
  expect(Math.round(btn.width)).toBe(Math.round(items.width));
  // None of the three is said twice: the list pane has no place, no branch and no button of its own.
  const main = page.locator('.shell-main');
  await expect(main.getByTestId('workspace-bar')).toHaveCount(0);
  await expect(main.getByTestId('git-state')).toHaveCount(0);
  await expect(main.getByRole('button', { name: '新規作成' })).toHaveCount(0);
  await expect(main.locator('.dash-scope')).toBeVisible();
  // While the first-step card is open its button is the black one, and 新しく書く is an outline.
  await expect(main.locator('.dash-orient-open')).toBeVisible();
  await settled(page);
  let hits = await blacks(page);
  expect(hits, JSON.stringify(hits)).toHaveLength(1);
  expect(hits[0]).toContain('dash-orient-open');
  await shot(page, 'plain-1440-orient');
  await main.locator('.dash-orient-close').click();
  await expect(main.locator('.dash-orient-open')).toHaveCount(0);
  await settled(page);
  hits = await blacks(page);
  expect(hits, JSON.stringify(hits)).toHaveLength(1);
  expect(hits[0]).toContain('side-new');
  // Pressing it opens the new draft dialog; any view (here Settings) keeps the one black, and the button there still writes.
  await page.goto(`${origin}/#/settings`);
  await expect(page.getByRole('heading', { level: 1, name: '設定' })).toBeVisible();
  await settled(page);
  expect((await blacks(page)).length).toBeLessThanOrEqual(1);
  await side(page).getByRole('button', { name: '新規作成' }).click();
  await expect(page.locator('dialog.draft-dialog[open]')).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: /^下書き/ })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
});

test('390×844: the drawer opens on the same block, switches the place, and 新しく書く closes it into the new draft dialog', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(`${origin}/`);
  await expect(page.getByRole('heading', { level: 1, name: /^下書き/ })).toBeAttached();
  // At this width the list shows none of the three; they wait in the drawer.
  await expect(page.locator('.shell-main').getByRole('button', { name: '新規作成' })).toHaveCount(0);
  await page.locator('.mhead-menu').click();
  const d = drawer(page);
  await expect(d.getByTestId('workspace-bar').locator('.ws-name').first()).toHaveText('ブログ原稿');
  await expect(d.getByTestId('git-state').locator('.git-ahead')).toHaveText('未送信 2 件');
  const create = d.getByRole('button', { name: '新規作成' });
  await expect(create).toBeVisible();
  await settled(page);
  const geometry = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - innerWidth,
    outside: [...document.querySelectorAll('#side-drawer *')].filter(e => !e.classList.contains('sr-only') && e.getBoundingClientRect().right > innerWidth + 0.5).length,
    targets: [...document.querySelectorAll<HTMLElement>('#side-drawer .ws-toggle, #side-drawer .side-new')].map(e => e.getBoundingClientRect().height),
  }));
  expect(geometry.overflow).toBeLessThanOrEqual(0);
  expect(geometry.outside).toBe(0);
  expect(geometry.targets).toHaveLength(2);
  for (const h of geometry.targets) expect(h).toBeGreaterThanOrEqual(44);
  await shot(page, 'plain-390-drawer');
  await create.click();
  await expect(d).toHaveCount(0);
  await expect(page.locator('dialog.draft-dialog[open]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog.draft-dialog[open]')).toHaveCount(0);
  // Over to the vault from the drawer: the page starts over on it.
  await page.locator('.mhead-menu').click();
  await d.getByTestId('workspace-bar').locator('.ws-toggle').click();
  await d.locator('li[data-workspace="ノート"] .ws-open').click();
  await expect(page.locator('.q-row').getByText('ノートの記事')).toBeVisible();
  await page.locator('.mhead-menu').click();
  await expect(d.getByTestId('workspace-bar').locator('.ws-toggle .ws-name')).toHaveText('ノート');
  await expect(d.getByTestId('git-state'), 'a vault says nothing about git').toHaveCount(0);
});

for (const [width, height] of [[1440, 900], [390, 844]] as const) {
  test(`English at ${width}: every sidebar label, the place and 新しく書く fit without clipping`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto(`${origin}/?lang=en`);
    await expect(page.getByRole('heading', { level: 1, name: /^Drafts/ })).toBeAttached();
    if (width < 1024) await page.locator('.mhead-menu').click();
    const nav = width < 1024 ? drawer(page) : side(page);
    await expect(nav.getByRole('button', { name: 'New draft' })).toBeVisible();
    await settled(page);
    const clipped = await nav.evaluate(root => [...root.querySelectorAll<HTMLElement>('.side-label, .ws-name, .ws-kind, .git-state, .side-new, .side-group')]
      .filter(e => e.scrollWidth > e.clientWidth + 0.5 || e.getBoundingClientRect().right > root.getBoundingClientRect().right + 0.5).map(e => e.textContent));
    expect(clipped).toEqual([]);
    const wsKinds = await nav.locator('.ws-kind').allTextContents();
    for (const label of wsKinds) expect(['Folder', 'Obsidian', 'GitHub', 'Sample']).toContain(label);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  });
}

test('片付けたもの: eight put away and two out still get the search and the order', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { drafts } = await (await fetch(`${origin}/api/dashboard`)).json();
  for (const d of drafts.slice(0, 8)) expect((await api('/api/drafts/archive', { slug: d.slug, archived: true })).status).toBe(200);
  await page.goto(`${origin}/#/archived`);
  await expect(page.getByRole('heading', { level: 1, name: /アーカイブ\s*8/ })).toBeVisible();
  await expect(page.locator('.dash-tools')).toBeVisible();
  await page.goto(`${origin}/#/`);
  await expect(page.getByRole('heading', { level: 1, name: /^下書き/ })).toBeVisible();
  // Workspace still has 10 total drafts (8 archived + 2 untouched), so search stays available so archived drafts are findable.
  await expect(page.locator('.dash-tools')).toBeVisible();
});

test('a new-draft dialog left by the back button does not open again on its own when the list comes back', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const dialog = page.locator('dialog.draft-dialog[open]');
  await page.goto(`${origin}/#/settings`);
  await expect(page.getByRole('heading', { level: 1, name: '設定' })).toBeVisible();
  await side(page).locator('.side-item[data-view="mine"]').click();
  await expect(page.getByRole('heading', { level: 1, name: /^下書き/ })).toBeVisible();
  await side(page).getByRole('button', { name: '新規作成' }).click();
  await expect(dialog).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', { level: 1, name: '設定' })).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await page.goForward();
  await expect(page.getByRole('heading', { level: 1, name: /^下書き/ })).toBeVisible();
  await page.waitForTimeout(400);
  await expect(dialog, 'the press before leaving is over').toHaveCount(0);
});

test('新しく書く waits for the list: off while it cannot be read, and a press then does not open the dialog after a retry', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const dialog = page.locator('dialog.draft-dialog[open]');
  const { drafts } = await (await fetch(`${origin}/api/dashboard`)).json();
  let failing = false;
  await page.route('**/api/dashboard', route => (failing ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"down"}' }) : route.continue()));
  // An article opened by its address: the shell reads the list's summary, then the list itself is read on the way back.
  await page.goto(`${origin}/r/${drafts[0].editorRuns[0].key}/`);
  await expect(page.locator('a.masthead-back')).toHaveText(/下書き/);
  failing = true;
  await page.locator('a.masthead-back').click();
  await expect(page.locator('.shell-main .load-error')).toBeVisible();
  const create = side(page).getByRole('button', { name: '新規作成' });
  await expect(create).toBeVisible();
  await expect(create).toBeDisabled();
  await create.evaluate(b => (b as HTMLButtonElement).click());
  failing = false;
  await page.locator('.shell-main .load-error').getByRole('button', { name: '再読み込み' }).click();
  await expect(page.locator('.q-row').first()).toBeVisible();
  await page.waitForTimeout(400);
  await expect(dialog, 'nothing was pressed while the list was missing').toHaveCount(0);
  await expect(create).toBeEnabled();
  await create.click();
  await expect(dialog).toBeVisible();
});
