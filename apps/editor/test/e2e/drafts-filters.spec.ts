// A filter never outlives the control that set it: archiving the last draft of the chosen folder, or the last live draft
// while a search is on, leaves the writer a list they can read and a way back to everything.
import { test, expect } from '@playwright/test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';

let server: any, tmp: string, origin: string;
test.afterEach(async () => { await new Promise(r => server.close(r)); await rm(tmp, { recursive: true, force: true }); });

test('archiving the last draft of the chosen folder falls back to every folder, not to an empty list with a blank select', async ({ page }) => {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-filter-')));
  const root = path.join(tmp, 'notes');
  const files: Record<string, string> = { 'Solo/only.md': '# ひとつだけの記事\n' };
  for (let i = 0; i < 4; i++) { files[`Blog/b${i}.md`] = `# ブログ ${i}\n`; files[`Notes/n${i}.md`] = `# メモ ${i}\n`; }
  for (const [name, text] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, name)), { recursive: true }); await writeFile(path.join(root, name), text); }
  server = await createEditorServer({ draftsRoot: path.join(root, '.bragi', 'runs'), ledgerDir: path.join(root, '.bragi', 'ledger'), plainRoot: root, port: 0, github: null, taskNotesDir: null, distill: null });
  origin = `http://127.0.0.1:${server.address().port}`;

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${origin}/#/all`);
  const folder = page.getByRole('combobox', { name: 'フォルダ' });
  await folder.selectOption({ label: 'Solo（1）' });
  const rows = page.locator('[data-section="untouched"] .q-row');
  await expect(rows).toHaveCount(1);
  await page.getByRole('button', { name: 'ひとつだけの記事をアーカイブ' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'ひとつだけの記事' })).toBeVisible();
  await expect(folder).toHaveValue('*');
  await expect(rows).toHaveCount(8);
  await expect(page.locator('.dash-nomatch')).toHaveCount(0);
});

test('a search left on when the last live draft is archived keeps its box and its reset, and the reset brings the published back', async ({ page }) => {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-filter-pub-')));
  const drafts = path.join(tmp, 'drafts');
  for (let i = 0; i < 9; i++) {
    const dir = path.join(drafts, `published-${i}`);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'brief.md'), `# 公開済み ${i}\n`);
    await writeFile(path.join(dir, 'status.override.json'), JSON.stringify({ stage: 'published' }));
  }
  await mkdir(path.join(drafts, 'live-one'), { recursive: true });
  await writeFile(path.join(drafts, 'live-one', 'brief.md'), '# 書いている記事\n');
  server = await createEditorServer({ draftsRoot: drafts, port: 0, github: null, taskNotesDir: null });
  origin = `http://127.0.0.1:${server.address().port}`;

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${origin}/#/all`);
  await page.getByTestId('side-search').click();
  const find = page.getByRole('searchbox', { name: '原稿を検索' });
  await find.fill('live-one');
  await expect(page.locator('.q-row')).toHaveCount(1);
  await page.getByRole('button', { name: /live-one.*をアーカイブ/ }).click();
  await expect(find).toBeVisible();
  await expect(find).toHaveValue('live-one');
  // Search always includes archived drafts, tagged with アーカイブ.
  await expect(page.getByTestId('search-archived-tag')).toBeVisible();
  await page.locator('.ledger-find-clear').click();
  await expect(find).toHaveValue('');
  await expect(page.locator('[data-section="done"] .q-row')).toHaveCount(9);
});

test('/ finds only when no dialog is open', async ({ page }) => {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-filter-key-')));
  const root = path.join(tmp, 'notes');
  await mkdir(root, { recursive: true });
  for (let i = 0; i < 8; i++) await writeFile(path.join(root, `n${i}.md`), `# メモ ${i}\n`);
  server = await createEditorServer({ draftsRoot: path.join(root, '.bragi', 'runs'), ledgerDir: path.join(root, '.bragi', 'ledger'), plainRoot: root, port: 0, github: null, taskNotesDir: null, distill: null });
  origin = `http://127.0.0.1:${server.address().port}`;
  await page.goto(origin);
  await expect(page.locator('.q-row').first()).toBeVisible();
  const find = page.getByRole('searchbox', { name: '原稿を検索' });
  await expect(find).toHaveCount(0);
  await page.evaluate(() => { const d = document.createElement('div'); d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true'); d.id = 'fake-modal'; document.body.append(d); });
  await page.keyboard.press('/');
  await expect(find).toHaveCount(0);
  await page.evaluate(() => document.getElementById('fake-modal')!.remove());
  await page.keyboard.press('/');
  await expect(find).toBeVisible();
  await expect(find).toBeFocused();
});
