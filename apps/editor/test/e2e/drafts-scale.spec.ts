// The drafts list at the size of a real vault: 120 notes in four folders, named the way people name notes (dates, ticket
// numbers, quoted titles). The newest work leads, a search or folder reaches past the first page, and the list never
// repeats a state on every row, shows a path, or spills sideways.
import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error a plain .mjs fixture shared with the unit tests
import { stopServer } from '../fixtures/stop-server.mjs';

let home: string, vault: string, server: ChildProcess | null, origin: string;
const EVIDENCE = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results');
const FOLDERS = ['', 'Blog', 'Agent/Notes', 'Inbox'];
const NEWEST = '今朝さわった記事';
const BURIED = 'Needle 鯨の記事';

async function start() {
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: path.join(home, '.config'), TMPDIR: home, BRAGI_CONFIG: path.join(home, 'bragi.config.json') };
  const child = server = spawn(process.execPath, [path.resolve('server.mjs'), '--desktop', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let errors = '';
  child.stderr!.on('data', c => { errors += c; });
  origin = await new Promise((resolve, reject) => {
    child.stdout!.on('data', c => { const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(String(c)); if (m) resolve(m[1]); });
    child.on('exit', code => reject(new Error(`server exited ${code}: ${errors}`)));
  });
}

test.beforeEach(async () => {
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-scale-')));
  vault = path.join(home, 'Main');
  await mkdir(path.join(vault, '.bragi', 'ledger'), { recursive: true });
  const now = Date.now();
  const write = async (folder: string, name: string, title: string, at: number) => {
    const file = path.join(vault, folder, `${name}.md`);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `# ${title}\n\n本文です。\n`);
    await utimes(file, new Date(at), new Date(at));
  };
  // Alphabetically these lead with 102A and dates; by time they are all older than the one touched this morning.
  for (let i = 0; i < 118; i++) {
    const folder = FOLDERS[i % FOLDERS.length];
    const title = i % 3 === 0 ? `102A Gateway 調査 ${String(i).padStart(3, '0')}` : i % 3 === 1 ? `2026-10-${String(1 + (i % 28)).padStart(2, '0')} 朝のメモ ${i}` : `「How I made thing ${i}」評価`;
    await write(folder, `note-${String(i).padStart(3, '0')}`, title, now - (i + 2) * 3_600_000);
  }
  await write('Blog', 'zz-this-morning', NEWEST, now - 5 * 60_000);
  await write('Inbox', 'aa-needle', BURIED, now - 400 * 86_400_000);
  await writeFile(path.join(home, 'bragi.config.json'), JSON.stringify({ layout: 'plain', vault, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', scope: { kind: 'obsidian', folders: FOLDERS } }));
  await start();
});
test.afterEach(async () => { await stopServer(server); server = null; await rm(home, { recursive: true, force: true }); });

const settled = (page: Page) => page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => null))));
const titles = (page: Page) => page.locator('[data-section="writing"] .q-title').allInnerTexts();

test('120 drafts: newest first, a first page with the rest one press away, and quiet rows', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);
  await expect(page.getByRole('heading', { level: 1, name: /の番|書いている/ })).toBeVisible();
  const writing = page.locator('[data-section="writing"]');
  await expect(page.locator('.dash-view-count')).toHaveText('120');
  await expect(writing.locator('.q-row')).toHaveCount(40);
  expect((await titles(page))[0]).toBe(NEWEST);
  await expect(writing.locator('.q-row').first().locator('.q-folder')).toHaveText('Blog');
  await expect(writing.locator('.q-row').first().locator('.q-time')).toHaveText('5 分前');

  const metas = await page.locator('.q-meta').allInnerTexts();
  for (const meta of metas) { expect(meta).not.toContain('書きかけ'); expect(meta).not.toMatch(/[・·]/); }
  expect(await page.locator('body').innerText()).not.toContain(home);
  expect(await page.locator('.q-folder').allInnerTexts()).toContain('Agent / Notes');

  // The first step points at the newest article, not at whatever sorts first by name.
  const card = page.locator('.dash-orient');
  await expect(card).toContainText('直したい記事を 1 本開いて');
  await expect(card.locator('.dash-orient-target')).toHaveText(`「${NEWEST}」`);
  await expect(card.getByRole('button', { name: '対象フォルダを絞る' })).toBeVisible();

  await writing.getByRole('button', { name: 'さらに表示（残り 80 件）' }).click();
  await expect(writing.locator('.q-row')).toHaveCount(80);
  await writing.getByRole('button', { name: 'すべて表示' }).click();
  await expect(writing.locator('.q-row')).toHaveCount(120);
  expect((await titles(page)).at(-1)).toBe(BURIED);

  await card.getByRole('link', { name: '最近の記事を開く' }).click();
  await expect(page.locator('.doc-title')).toContainText(NEWEST);
});

test('search, folder and order narrow the whole list, not only the page on screen, and clear in one step', async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 780 });
  await page.goto(origin);
  const writing = page.locator('[data-section="writing"]');
  await expect(writing.locator('.q-row')).toHaveCount(40);

  await page.keyboard.press('/');
  const find = page.getByRole('searchbox', { name: '記事を探す' });
  await expect(find).toBeFocused();
  await find.pressSequentially('needle');
  await expect(writing.locator('.q-row')).toHaveCount(1);
  await expect(writing.locator('.q-title')).toHaveText(BURIED);
  await expect(page.locator('.dash-find-count')).toHaveText('120 件中 1 件');
  await page.keyboard.press('Escape');
  await expect(find).toHaveValue('');
  await expect(writing.locator('.q-row')).toHaveCount(40);

  await find.fill('notes 102a');
  const notes102 = await writing.locator('.q-row').count();
  expect(notes102).toBeGreaterThan(0);
  for (const folder of await writing.locator('.q-folder').allInnerTexts()) expect(folder).toBe('Agent / Notes');
  await find.fill('');

  const folder = page.getByRole('combobox', { name: 'フォルダ' });
  await expect(folder.locator('option')).toHaveText(['すべてのフォルダ（120）', '直下（30）', 'Agent / Notes（29）', 'Blog（31）', 'Inbox（30）']);
  await folder.selectOption({ label: 'Inbox（30）' });
  await expect(writing.locator('.q-row')).toHaveCount(30);
  for (const f of await writing.locator('.q-folder').allInnerTexts()) expect(f).toBe('Inbox');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('.dash-find-count')).toHaveText('120 件中 30 件');
  await settled(page);
  await page.screenshot({ path: path.join(EVIDENCE, 'drafts-filtered-dark-1180x780.png') });

  await find.fill('存在しない言葉');
  await expect(page.locator('.dash-nomatch')).toContainText('条件に合う記事はありません。');
  await page.getByRole('button', { name: '絞り込みを戻す' }).click();
  await expect(find).toHaveValue('');
  await expect(folder).toHaveValue('*');
  await expect(writing.locator('.q-row')).toHaveCount(40);

  const sort = page.getByRole('group', { name: '並べ方' });
  await expect(sort.getByRole('button', { name: '更新順' })).toHaveAttribute('aria-pressed', 'true');
  await sort.getByRole('button', { name: '名前順' }).click();
  const byName = await titles(page);
  expect(byName[0]).not.toBe(NEWEST);
  expect(await page.evaluate(list => { const c = new Intl.Collator('ja', { numeric: true, sensitivity: 'base' }); return list.every((t, i) => i === 0 || c.compare(list[i - 1], t) <= 0); }, byName)).toBe(true);
  await page.reload();
  await expect(page.getByRole('group', { name: '並べ方' }).getByRole('button', { name: '名前順' })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('group', { name: '並べ方' }).getByRole('button', { name: '更新順' }).click();
  expect((await titles(page))[0]).toBe(NEWEST);
});

test('work started in Bragi says so, the first-step card steps aside, and 確定済み is its own view', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const dash = await (await page.request.get(`${origin}/api/dashboard`)).json();
  const target = dash.drafts.find((d: any) => d.title === BURIED);
  const base = `${origin}/r/${target.editorRuns[0].key}`;
  const draft = await (await page.request.get(`${base}/api/drafts/text`)).json();
  const put = await page.request.put(`${base}/api/drafts/text`, { data: { state: { markdown: `# ${BURIED}\n\n直した。\n`, notes: [] }, baseRevision: draft.revision }, headers: { origin } });
  expect(put.status()).toBe(200);
  await page.goto(origin);
  const writing = page.locator('[data-section="writing"]');
  await expect(writing.locator('.q-title').first()).toHaveText(BURIED);
  await expect(writing.locator('.q-row').first().locator('.q-state')).toHaveText('直しています');
  await expect(page.locator('.dash-orient')).toHaveCount(0);
  await page.locator('nav.side a[data-view="finished"]').click();
  await expect(page).toHaveURL(/#\/finished$/);
  await expect(writing).toBeHidden();
});

test('the masthead owns the top edge: nothing else paints in its top 8px, at rest or scrolled, in the desktop frame', async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 780 });
  await page.goto(origin);
  await expect(page.locator('[data-section="writing"] .q-row')).toHaveCount(40);
  const topStrip = () => page.evaluate(() => {
    const hits: string[] = [];
    for (let y = 0; y <= 8; y += 2) for (let x = 2; x < innerWidth; x += 37) {
      const el = document.elementFromPoint(x, y);
      if (!el?.closest('header.shell-masthead')) hits.push(`${x},${y}:${el?.tagName}.${(el as HTMLElement | null)?.className ?? ''}`);
    }
    return hits;
  });
  expect(await topStrip()).toEqual([]);
  // The app's frame: the bar is the window's title bar and stays there while the list scrolls under it.
  await page.evaluate(() => { document.documentElement.dataset.desktopPlatform = 'darwin'; });
  await page.mouse.wheel(0, 2000);
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(500);
  expect(await topStrip()).toEqual([]);
  expect(await page.locator('header.shell-masthead').evaluate(el => el.getBoundingClientRect().top)).toBe(0);
});

for (const [width, height] of [[1440, 900], [1180, 780], [820, 1180], [390, 844]] as const) {
  test(`no sideways spill at ${width}x${height}, light and dark`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(origin);
      await expect(page.locator('[data-section="writing"] .q-row')).toHaveCount(40);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${scheme} ${width}`).toBe(true);
      const wide = await page.evaluate(() => [...document.querySelectorAll('.dash-tools *, .dash-orient *, .q-meta *')].filter(el => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().right > innerWidth + 0.5).map(el => el.className));
      expect(wide, `${scheme} ${width}`).toEqual([]);
      const name = width === 390 ? (scheme === 'light' ? 'drafts-scale-390' : null) : width === 1180 ? `drafts-scale-${scheme}-1180x780` : width === 1440 && scheme === 'dark' ? 'drafts-scale-dark-1440x900' : null;
      if (name) await settled(page);
      if (name) await page.screenshot({ path: path.join(EVIDENCE, `${name}.png`) });
    }
  });
}
