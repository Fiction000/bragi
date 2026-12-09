// The saved writing folder is gone (moved, deleted, unmounted). The desktop server still starts, the welcome screen says so
// naming only the folder, and either the sample or another folder takes the writer back to the list.
// Screenshots are written only when BRAGI_EVIDENCE_DIR is set.
import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let tmp: string, home: string, config: string, origin: string, server: ChildProcess, stale: string, errors: string;

test.beforeEach(async () => {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-missing-e2e-')));
  home = path.join(tmp, 'home');
  const bin = path.join(tmp, 'bin');
  stale = path.join(home, '.hermes', 'cache', 'scratch', 't5r', 'notes');
  config = path.join(home, 'Library', 'Bragi', 'bragi.config.json');
  await mkdir(path.dirname(config), { recursive: true });
  await mkdir(bin);
  await writeFile(path.join(bin, 'claude'), '#!/bin/sh\nexit 0\n');
  await chmod(path.join(bin, 'claude'), 0o755);
  await writeFile(config, JSON.stringify({ layout: 'plain', vault: stale, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', agent: 'claude', lang: 'ja' }));
  server = spawn(process.execPath, [path.resolve('server.mjs'), '--desktop', '--port', '0'], { env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, TMPDIR: tmp, BRAGI_CONFIG: config }, stdio: ['ignore', 'pipe', 'pipe'] });
  errors = '';
  server.stderr!.on('data', d => { errors += d; });
  origin = await new Promise((resolve, reject) => {
    server.stdout!.on('data', d => { const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(String(d)); if (m) resolve(m[1]); });
    server.on('exit', code => reject(new Error(`server exited ${code}: ${errors}`)));
  });
});

test.afterEach(async () => {
  server.removeAllListeners('exit');
  server.kill();
  await rm(tmp, { recursive: true, force: true });
});

const consoleErrors = (page: Page) => {
  const seen: string[] = [];
  page.on('console', m => { if (m.type() === 'error') seen.push(m.text()); });
  page.on('pageerror', e => seen.push(e.message));
  return seen;
};
async function shot(page: Page, name: string) {
  if (!process.env.BRAGI_EVIDENCE_DIR) return;
  await mkdir(process.env.BRAGI_EVIDENCE_DIR, { recursive: true });
  await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => {}))));
  await page.screenshot({ path: path.join(process.env.BRAGI_EVIDENCE_DIR, `${name}.png`) });
}
const NOTICE = '前に開いていたフォルダ「notes」が見つかりませんでした。別のフォルダを選び直すか、サンプルで試せます。';

async function welcome(page: Page) {
  const loaded = await page.goto(origin);
  expect(loaded?.status()).toBe(200);
  await expect(page.getByRole('heading', { name: 'どこで書いていますか' })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: NOTICE })).toBeVisible();
  const text = await page.locator('body').innerText();
  expect(text).not.toContain(tmp);
  expect(text).not.toContain('.hermes');
  expect(text).not.toContain('サーバーが止まりました');
}

test('the sample takes the writer from the notice to the list, keeping language and agent', async ({ page }) => {
  const seen = consoleErrors(page);
  await welcome(page);
  await page.getByRole('button', { name: /まずサンプルで試す/ }).click();
  await expect(page.getByRole('radio', { name: 'Claude Code' })).toBeChecked();
  await page.getByRole('button', { name: 'Bragi を始める' }).click();
  await expect(page.getByRole('heading', { level: 1, name: /の番|書いている/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Bragi へようこそ' })).toBeVisible();
  const saved = JSON.parse(await readFile(config, 'utf8'));
  expect(saved.vault).toBe(path.join(home, 'Documents', 'Bragi'));
  expect([saved.lang, saved.agent]).toEqual(['ja', 'claude']);
  expect((await (await fetch(`${origin}/api/setup`)).json()).missingFolder).toBeUndefined();
  expect(seen).toEqual([]);
  expect(server.exitCode).toBeNull();
});

test('another folder takes the writer from the notice to the list', async ({ page }) => {
  const seen = consoleErrors(page);
  const other = path.join(home, 'writing');
  await mkdir(other, { recursive: true });
  await writeFile(path.join(other, '別の記事.md'), '# 別の記事\n\n本文です。\n');
  await welcome(page);
  await page.getByRole('radio', { name: 'フォルダ' }).check();
  await page.getByRole('textbox', { name: 'フォルダのパス' }).fill(other);
  await page.getByRole('button', { name: '次へ' }).click();
  await page.getByRole('button', { name: 'このフォルダで進む' }).click();
  await page.getByRole('button', { name: 'Bragi を始める' }).click();
  await expect(page.getByRole('heading', { level: 1, name: /の番|書いている/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: '別の記事' })).toBeVisible();
  const saved = JSON.parse(await readFile(config, 'utf8'));
  expect(saved.vault).toBe(other);
  expect(saved.lang).toBe('ja');
  expect(seen).toEqual([]);
});

test('the folder disappearing while the list is open returns to the notice', async ({ page }) => {
  const notes = path.join(home, 'notes');
  await mkdir(notes, { recursive: true });
  await writeFile(path.join(notes, '記事.md'), '# 記事\n\n本文です。\n');
  const done = await fetch(`${origin}/api/setup`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ folder: notes, scope: { kind: 'folder', folders: [''] }, agent: 'claude', lang: 'ja' }) });
  expect(done.status).toBe(200);
  await page.goto(origin);
  await expect(page.getByRole('heading', { name: '記事', exact: true })).toBeVisible();
  await rm(notes, { recursive: true, force: true });
  await expect(page.getByRole('status').filter({ hasText: NOTICE })).toBeVisible({ timeout: 10_000 });
  expect(server.exitCode).toBeNull();
});

test('the notice in light, dark and at 390', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: 'light' });
  await welcome(page);
  await shot(page, 'recovery-light-1440');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('.setup-recovery')).toBeVisible();
  await shot(page, 'recovery-dark-1440');
  await page.setViewportSize({ width: 820, height: 1000 });
  await shot(page, 'recovery-820');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 390, height: 844 });
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(wide).toBeLessThanOrEqual(0);
  await shot(page, 'recovery-390');
  await page.goto(`${origin}/?lang=en`);
  await expect(page.getByText('The folder "notes" you opened before could not be found. Pick another folder or try the sample.')).toBeVisible();
  await shot(page, 'recovery-en-390');
});
