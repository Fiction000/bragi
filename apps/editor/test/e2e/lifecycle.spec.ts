// What happens after "finish": the finished screen survives a reload, reopening is explicit, the plain-folder list
// knows only writing and finished, and files that appear or vanish in the folder reach the list by themselves.
import { test, expect, type Page } from '@playwright/test';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';
import ja from '../../src/locales/ja.ts';
import en from '../../src/locales/en.ts';

const EVIDENCE = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results');
let tmp: string, root: string, server: any, origin: string;

const listen = async (options: Record<string, unknown>) => {
  server = await createEditorServer({ port: 0, github: null, taskNotesDir: null, distill: null, ...options });
  origin = `http://127.0.0.1:${server.address().port}`;
};
test.afterEach(async () => { await new Promise(r => server.close(r)); await rm(tmp, { recursive: true, force: true }); });

const plain = async () => {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-life-e2e-')));
  root = path.join(tmp, 'notes');
  await mkdir(root);
  await writeFile(path.join(root, 'first.md'), '# First\n\nThe opening line.\n');
  await listen({ draftsRoot: path.join(root, '.bragi', 'runs'), ledgerDir: path.join(root, '.bragi', 'ledger'), plainRoot: root });
};
const serverMode = async () => {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-life-server-')));
  await cp(path.resolve('../../packages/core/test/fixtures/drafts'), path.join(tmp, 'drafts'), { recursive: true });
  await listen({ draftsRoot: path.join(tmp, 'drafts') });
};

const row = (page: Page, title: string) => page.locator('.q-row').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
const type = async (page: Page, text: string) => {
  await page.locator('.ProseMirror p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(text);
  await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved');
};
const toList = async (page: Page, name: string) => { await page.locator('.completion').getByRole('link', { name }).click(); };

for (const [lang, d, other] of [['ja', ja, ja['completion.reopen']], ['en', en, en['completion.reopen']]] as const) {
  test(`${lang}: finish, reload, reopen, edit and finish again; the list says writing or finished only`, async ({ page }) => {
    await plain();
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${origin}/?lang=${lang}`);
    await row(page, 'First').getByRole('link', { name: 'First', exact: true }).click();
    await type(page, ' one');
    await page.getByRole('button', { name: d['finish.button'] }).first().click();
    await page.locator('dialog[open]').getByRole('button', { name: d['finish.ask.confirm'] }).click();
    await expect(page.getByRole('heading', { name: d['completion.title'] })).toBeVisible();
    await expect(page.getByRole('button', { name: other })).toBeVisible();

    // A reload is what restarting the app does.
    await page.reload();
    await expect(page.getByRole('heading', { name: d['completion.title'] })).toBeVisible();
    await expect(page.locator('.top .finished-mark')).toHaveText(d['finish.done']);
    await expect(page.locator('.ProseMirror')).toHaveCount(0);
    await expect(page.getByRole('button', { name: d['finish.button'] })).toHaveCount(0);
    const base = new URL(page.url()).pathname.replace(/\/$/, '');
    const direct = await page.evaluate(async base => {
      const draft = await (await fetch(`${base}/api/drafts/text`)).json();
      return (await fetch(`${base}/api/drafts/text`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ state: draft.state, baseRevision: draft.revision }) })).status;
    }, base);
    expect(direct).toBe(409);
    await page.screenshot({ path: path.join(EVIDENCE, `lifecycle-finished-${lang}.png`), fullPage: true });

    await toList(page, d['completion.toDrafts']);
    await page.evaluate(() => { location.hash = '#/all'; });
    const sections = () => page.locator('[data-section]').evaluateAll(items => items.map(item => item.getAttribute('data-section')));
    await expect(page.locator('[data-section="done"] h2')).toContainText(d['side.done']);
    // すべて draws only the piles that hold something; the sidebar names the plain folder's two piles and nothing of agents.
    expect(await sections()).toEqual(['done']);
    await expect(page.locator('nav.side a.side-item .side-label').first()).toHaveText(d['side.drafts']);
    const everything = () => page.evaluate(() => [document.body.innerText, ...[...document.querySelectorAll('[title]')].map(el => el.getAttribute('title'))].join('\n'));
    for (const banned of ['Agents & CI', 'PR不明', 'エージェント・CI', '判断台帳', '採否待ち', '片付けたもの']) expect(await everything()).not.toContain(banned);
    await page.screenshot({ path: path.join(EVIDENCE, `lifecycle-list-${lang}.png`), fullPage: true });

    await row(page, 'First').getByRole('link', { name: 'First', exact: true }).click();
    const posts: string[] = [];
    page.on('request', r => { if (r.url().endsWith('/reopen')) posts.push(r.method()); });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/reopen', async route => { await held; await route.continue(); });
    const button = page.getByRole('button', { name: other });
    // Two clicks in the same tick, before React can disable the button.
    await button.evaluate((el: HTMLButtonElement) => { el.click(); el.click(); });
    await expect(button).toBeDisabled();
    release();
    await expect(page.locator('.ProseMirror')).toBeVisible();
    expect(posts).toEqual(['POST']);
    await type(page, ' two');
    await page.getByRole('button', { name: d['finish.button'] }).first().click();
    await page.locator('dialog[open]').getByRole('button', { name: d['finish.ask.confirm'] }).click();
    await expect(page.getByRole('heading', { name: d['completion.title'] })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(await readFile(path.join(root, 'first.md'), 'utf8')).toBe('# First\n\nThe opening line. one two\n');
    expect(await readdir(path.join(root, '.bragi', 'backups'))).toHaveLength(2);
    await toList(page, d['completion.toDrafts']);
    await expect(page.locator('[data-section="done"] .q-row')).toHaveCount(1);
  });
}

test('a file added to or removed from the folder reaches the open list within two seconds', async ({ page }) => {
  await plain();
  await page.goto(origin);
  await expect(row(page, 'First')).toBeVisible();
  await page.evaluate(() => { (window as unknown as { same: boolean }).same = true; });
  await writeFile(path.join(root, 'second.md'), '# Second\n');
  await expect(row(page, 'Second')).toBeVisible({ timeout: 2000 });
  await writeFile(path.join(root, 'second.md'), '# Renamed\n');
  await expect(row(page, 'Renamed')).toBeVisible({ timeout: 2000 });
  await rm(path.join(root, 'second.md'));
  await expect(row(page, 'Renamed')).toHaveCount(0, { timeout: 2000 });
  expect(await page.evaluate(() => (window as unknown as { same?: boolean }).same)).toBe(true);
});

test('the list is read again on return from the editor, and an idle folder is not rescanned', async ({ page }) => {
  await plain();
  await page.goto(origin);
  const reads: string[] = [];
  page.on('request', r => { if (new URL(r.url()).pathname === '/api/dashboard') reads.push(r.url()); });
  await row(page, 'First').getByRole('link', { name: 'First', exact: true }).click();
  await expect(page.locator('.ProseMirror')).toBeVisible();
  const asked: string[] = [];
  page.on('request', r => { if (r.url().endsWith('/api/dashboard/signature')) asked.push(r.url()); });
  await writeFile(path.join(root, 'while-editing.md'), '# While editing\n');
  await page.waitForTimeout(2200);
  expect(asked, 'a hidden list does not watch').toEqual([]);
  await page.getByRole('button', { name: ja['menu.aria'] }).evaluate((el: HTMLButtonElement) => el.click());
  await page.getByRole('menuitem', { name: ja['nav.toList'] }).click();
  await expect(row(page, 'While editing')).toBeVisible({ timeout: 2000 });
  await page.waitForTimeout(500);
  const settled = reads.length;
  await page.waitForTimeout(2500);
  expect(reads.length).toBe(settled);
  expect(asked.length).toBeGreaterThan(0);
});

test('focus and visibility changes read the server-mode list once, and server mode does not poll', async ({ page }) => {
  await serverMode();
  await page.goto(`${origin}/#/all`);
  await expect(page.locator('.q-row')).toHaveCount(9);
  const calls: string[] = [];
  page.on('request', r => { if (new URL(r.url()).pathname.startsWith('/api/dashboard')) calls.push(new URL(r.url()).pathname); });
  await page.waitForTimeout(2200);
  expect(calls).toEqual([]);
  await cp(path.join(tmp, 'drafts', 'writing-sample'), path.join(tmp, 'drafts', 'writing-copy'), { recursive: true });
  await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')); });
  await expect(page.locator('.q-row')).toHaveCount(10, { timeout: 2000 });
  await page.waitForTimeout(500);
  expect(calls).toEqual(['/api/dashboard']);
  await expect(page.locator('[data-section="done"] h2')).toContainText(ja['side.done']);
  await expect(page.locator('.q-row[data-slug="confirmed-sample"]')).toBeVisible();
});

test('a list read that started before a put-away does not bring the article back', async ({ page }) => {
  await serverMode();
  await page.goto(`${origin}/#/all`);
  await expect(page.locator('.q-row')).toHaveCount(9);
  let release!: () => void, arrived!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const stale = new Promise<void>(resolve => { arrived = resolve; });
  let first = true;
  await page.route('**/api/dashboard', async route => {
    if (!first) return route.continue();
    first = false;
    const response = await route.fetch();
    arrived();
    await held;
    await route.fulfill({ response });
  });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await stale;
  const writing = page.locator('.q-row[data-slug="writing-sample"]');
  await writing.getByRole('button', { name: /アーカイブ/ }).click();
  await expect(writing).toHaveCount(0);
  const reread = page.waitForResponse(r => new URL(r.url()).pathname === '/api/dashboard');
  release();
  await reread;
  await page.waitForTimeout(500);
  await expect(writing).toHaveCount(0);
});

test('a server-mode run that is already finished opens finished, with nothing to reopen', async ({ page }) => {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-life-single-')));
  await cp(path.resolve('test/fixtures/run'), path.join(tmp, 'run'), { recursive: true });
  await listen({ run: path.join(tmp, 'run') });
  await page.goto(origin);
  // Finish the first target; reloading while another target remains unfinished opens the unfinished target.
  await page.getByRole('button', { name: ja['finish.button'] }).first().click();
  await page.locator('dialog[open]').getByRole('button', { name: ja['finish.ask.confirm'] }).click();
  await expect(page.getByRole('heading', { name: ja['completion.title'] })).toBeVisible();
  await page.reload();
  await expect(page.locator('.ProseMirror')).toBeVisible();
  // Finish the remaining target so the whole run is finished; reloading then opens finished with nothing to reopen.
  await page.getByRole('button', { name: ja['finish.button'] }).first().click();
  await page.locator('dialog[open]').getByRole('button', { name: ja['finish.ask.confirm'] }).click();
  await expect(page.getByRole('heading', { name: ja['completion.title'] })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: ja['completion.title'] })).toBeVisible();
  await expect(page.locator('.ProseMirror')).toHaveCount(0);
  await expect(page.getByRole('button', { name: ja['completion.reopen'] })).toHaveCount(0);
});

test('a reopening that fails says so and can be tried again', async ({ page }) => {
  await plain();
  await page.goto(origin);
  await row(page, 'First').getByRole('link', { name: 'First', exact: true }).click();
  await page.getByRole('button', { name: ja['finish.button'] }).first().click();
  await page.locator('dialog[open]').getByRole('button', { name: ja['finish.ask.confirm'] }).click();
  await page.route('**/reopen', route => route.fulfill({ status: 500, json: { error: 'no' } }), { times: 1 });
  await page.getByRole('button', { name: ja['completion.reopen'] }).click();
  await expect(page.getByRole('alert')).toHaveText(ja['completion.reopenFailed']);
  await page.getByRole('button', { name: ja['completion.reopen'] }).click();
  await expect(page.locator('.ProseMirror')).toBeVisible();
});

test('a leftover local backup does not reopen a finished text', async ({ page }) => {
  await plain();
  await page.goto(origin);
  await row(page, 'First').getByRole('link', { name: 'First', exact: true }).click();
  await page.getByRole('button', { name: ja['finish.button'] }).first().click();
  await page.locator('dialog[open]').getByRole('button', { name: ja['finish.ask.confirm'] }).click();
  await expect(page.getByRole('heading', { name: ja['completion.title'] })).toBeVisible();
  // Another tab of the same article that never got its edit saved leaves one of these behind.
  const key = new URL(page.url()).pathname.split('/')[2];
  await page.evaluate(key => localStorage.setItem(`wle:${key}:text`, JSON.stringify({ state: { markdown: 'left behind', notes: [] }, suggestions: [], baseRevision: 'source' })), key);
  const writes: string[] = [];
  page.on('request', r => { if (r.method() !== 'GET') writes.push(r.method()); });
  await page.reload();
  await expect(page.getByRole('heading', { name: ja['completion.title'] })).toBeVisible();
  await page.waitForTimeout(1200);
  await expect(page.locator('.ProseMirror')).toHaveCount(0);
  expect(writes).toEqual([]);
  expect(await page.evaluate(key => localStorage.getItem(`wle:${key}:text`), key)).toContain('left behind');
});

test('on a phone the finished band holds both ways on without overflowing', async ({ page }) => {
  await plain();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${origin}/?lang=en`);
  await row(page, 'First').getByRole('link', { name: 'First', exact: true }).click();
  await page.locator('header.top').getByRole('button', { name: en['finish.button'] }).click();
  await page.locator('dialog[open]').getByRole('button', { name: en['finish.ask.confirm'] }).click();
  const button = page.getByRole('button', { name: en['completion.reopen'] });
  await expect(button).toBeVisible();
  const box = (await button.boundingBox())!;
  expect(box.height).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: path.join(EVIDENCE, 'lifecycle-finished-390.png') });
});
