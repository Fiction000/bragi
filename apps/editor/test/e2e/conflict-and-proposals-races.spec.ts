// PR 2B-2 gate round: the asynchronous paths around store-proposal decisions and the outside-conflict panel.
import { test, expect, type Page, type Route } from '@playwright/test';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';
import { openWorkspaceStore, readProposalState, seedProposals } from '../store-proposal-seed.mjs';
import ja from '../../src/locales/ja.ts';

const ARTICLE = '# Story\n\nThe opening line.\n\nThe middle part stays.\n\nThe closing line.\n';
const OTHER = '# Other\n\nA different article.\n';
let tmp: string, root: string, storeDir: string, server: any, origin: string;

test.beforeEach(async () => {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-pr2b2-race-')));
  root = path.join(tmp, 'notes');
  storeDir = path.join(tmp, 'state');
  await mkdir(root);
  await writeFile(path.join(root, 'story.md'), ARTICLE);
  await writeFile(path.join(root, 'other.md'), OTHER);
});
test.afterEach(async () => { await new Promise(r => server.close(r)); await rm(tmp, { recursive: true, force: true }); });

const listen = async () => {
  server = await createEditorServer({ draftsRoot: path.join(root, '.bragi', 'runs'), ledgerDir: path.join(root, '.bragi', 'ledger'), plainRoot: root, storeDir, port: 0, github: null, taskNotesDir: null, distill: null });
  origin = `http://127.0.0.1:${server.address().port}`;
};
const open = async (page: Page, title = 'Story') => {
  await page.goto(`${origin}/?lang=ja`);
  await page.locator('.q-row').filter({ has: page.getByRole('heading', { name: title, exact: true }) }).getByRole('link', { name: title, exact: true }).click();
  await expect(page.locator('.ProseMirror h1')).toHaveText(title);
};
const saved = (page: Page) => expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved');
const proposalStatus = async () => (await readProposalState({ root, storeDir })).proposals[0].status;
const outsideEdit = async (page: Page) => {
  await writeFile(path.join(root, 'story.md'), ARTICLE.replace('The opening line.', 'The opening line, edited outside.'));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByTestId('conflict-band')).toBeVisible();
};
/** Holds matching requests until release() is called. */
const hold = async (page: Page, match: (url: string, method: string) => boolean) => {
  const held: Route[] = [];
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/*', async route => {
    if (!match(route.request().url(), route.request().method())) return route.fallback();
    held.push(route);
    await released;
    await route.fallback();
  });
  return { held, release };
};

test('accept, undo, autosave, redo: the decision still reaches SQLite', async ({ page }) => {
  await seedProposals({ root, storeDir, rel: 'story.md', patches: [{ expected_before: 'middle part stays', replacement: 'middle part moves' }] });
  await listen();
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page);
  const item = page.locator('.suggestion-list [data-suggestion-id]');
  await page.locator('.suggestion-list').getByRole('button', { name: ja['action.adopt'] }).click();
  await expect(page.locator('.ProseMirror')).toContainText('The middle part moves.');
  await expect(item).toHaveCount(0);
  await page.locator('.ProseMirror').focus();
  await page.keyboard.press('ControlOrMeta+z');
  // The proposal is back on the page, still to decide: the save that follows must not settle it.
  await expect(item).toHaveCount(1);
  await saved(page);
  expect(await proposalStatus()).toBe('pending');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(page.locator('.ProseMirror')).toContainText('The middle part moves.');
  await saved(page);
  await expect.poll(proposalStatus).toBe('accepted');
});

test('a decision the store cannot record (503) is said, kept, and sent again', async ({ page }) => {
  await seedProposals({ root, storeDir, rel: 'story.md', patches: [{ expected_before: 'middle part stays', replacement: 'middle part moves' }] });
  await listen();
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page);
  const store = openWorkspaceStore(root, storeDir);
  const ddl = (store.db.prepare(`SELECT sql FROM state.sqlite_schema WHERE tbl_name = 'webhook_outbox' AND sql IS NOT NULL ORDER BY type DESC`).all() as { sql: string }[]).map(r => r.sql.replace(/^CREATE (TABLE|INDEX) /, 'CREATE $1 state.').replace(/ ON webhook_outbox/, ' ON webhook_outbox'));
  store.db.exec('DROP TABLE state.webhook_outbox');
  store.close();

  await page.locator('.suggestion-list').getByRole('button', { name: ja['action.adopt'] }).click();
  await saved(page);
  await expect(page.getByTestId('store-decision-failed')).toContainText(ja['suggestion.storeRetry']);
  expect(await proposalStatus()).toBe('pending');

  const back = openWorkspaceStore(root, storeDir);
  for (const sql of ddl) back.db.exec(sql);
  back.close();
  await page.getByTestId('store-decision-failed').getByRole('button', { name: ja['action.retry'] }).click();
  await expect.poll(proposalStatus).toBe('accepted');
  await expect(page.getByTestId('store-decision-failed')).toHaveCount(0);
});

test('an unanswered conflict check keeps the band, and a 409 whose refetch fails keeps the panel open with a notice', async ({ page }) => {
  await listen();
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page);
  await page.locator('.ProseMirror p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' Mine.');
  await saved(page);
  await outsideEdit(page);

  await page.route('**/api/drafts/*/conflict', route => route.fulfill({ status: 500, json: { error: 'down' } }));
  const answered = page.waitForResponse(r => r.url().endsWith('/conflict'));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await answered;
  await expect(page.getByTestId('conflict-band')).toBeVisible();
  await page.unroute('**/api/drafts/*/conflict');

  await page.getByTestId('conflict-band').getByRole('button', { name: ja['conflict.band.review'] }).click();
  const panel = page.getByTestId('conflict-panel');
  await expect(panel).toBeVisible();
  await page.route('**/api/drafts/*/resolve-conflict', route => route.fulfill({ status: 409, json: { error: 'changed' } }));
  await page.route('**/api/drafts/*/conflict', route => route.fulfill({ status: 503, json: { error: 'busy' } }));
  await panel.getByRole('button', { name: ja['conflict.keepAuthor'] }).click();
  await expect(panel.locator('.conflict-notice')).toBeVisible();
  await expect(panel).toBeVisible();
  await expect(page.getByTestId('conflict-band')).toBeVisible();
});

test('opening the panel while a save is in flight waits for it, so "your version" has the latest words', async ({ page }) => {
  await listen();
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page);
  await outsideEdit(page);
  const gate = await hold(page, (url, method) => method === 'PUT' && /\/api\/drafts\/[^/]+$/.test(new URL(url).pathname));
  await page.locator('.ProseMirror p').last().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' Typed just now.');
  await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saving');
  await page.getByTestId('conflict-band').getByRole('button', { name: ja['conflict.band.review'] }).click();
  await page.waitForTimeout(300);
  await expect(page.getByTestId('conflict-panel')).toHaveCount(0);
  gate.release();
  const panel = page.getByTestId('conflict-panel');
  await expect(panel).toBeVisible();
  await expect(panel.locator('[data-side="author"]').filter({ hasText: 'Typed just now.' })).toHaveCount(1);
});

test('leaving for another article while a resolve is on its way leaves that article alone', async ({ page }) => {
  await listen();
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page);
  await page.locator('.ProseMirror p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' Mine.');
  await saved(page);
  await outsideEdit(page);
  await page.getByTestId('conflict-band').getByRole('button', { name: ja['conflict.band.review'] }).click();
  const gate = await hold(page, (url, method) => method === 'POST' && url.endsWith('/resolve-conflict'));
  await page.getByTestId('conflict-panel').getByRole('button', { name: ja['conflict.keepAuthor'] }).click();
  await expect.poll(() => gate.held.length).toBe(1);
  // In-page navigation (no reload), so the old editor's promise is still alive when its answer comes.
  await page.goBack();
  const other = page.locator('.q-row').filter({ has: page.getByRole('heading', { name: 'Other', exact: true }) }).getByRole('link', { name: 'Other', exact: true });
  await other.click();
  await expect(page.locator('.ProseMirror h1')).toHaveText('Other');
  gate.release();
  await page.waitForTimeout(800);
  await expect(page.locator('.ProseMirror h1')).toHaveText('Other');
  await expect(page.locator('.ProseMirror')).toContainText('A different article.');
  await expect(page.getByTestId('conflict-resolved')).toHaveCount(0);
  await expect(page.getByTestId('conflict-band')).toHaveCount(0);
});

test('a failed decision taken back with Undo leaves nothing to retry, so the next save clears the notice', async ({ page }) => {
  await seedProposals({ root, storeDir, rel: 'story.md', patches: [{ expected_before: 'middle part stays', replacement: 'middle part moves' }] });
  await listen();
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page);
  const store = openWorkspaceStore(root, storeDir);
  store.db.exec('DROP TABLE state.webhook_outbox');
  store.close();
  await page.locator('.suggestion-list').getByRole('button', { name: ja['action.adopt'] }).click();
  await saved(page);
  const notice = page.getByTestId('store-decision-failed');
  await expect(notice).toBeVisible();

  await page.locator('.ProseMirror').focus();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.locator('.suggestion-list [data-suggestion-id]')).toHaveCount(1);
  // The autosave after the undo sends no decision: nothing is left to retry, so the notice goes.
  await saved(page);
  await expect(notice).toHaveCount(0);
  expect(await proposalStatus()).toBe('pending');
});

test('finishing an article changed outside opens the 3-way panel instead of stopping silently', async ({ page }) => {
  await listen();
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page);
  // Changed while the window stayed in front: no band yet; the finish is where it is found.
  await writeFile(path.join(root, 'story.md'), ARTICLE.replace('The opening line.', 'The opening line, edited outside.'));
  await page.getByRole('button', { name: ja['finish.button'] }).first().click();
  await page.getByRole('button', { name: ja['finish.ask.confirm'] }).click();
  await expect(page.getByTestId('conflict-panel')).toBeVisible();
  await expect(page.getByRole('heading', { name: ja['completion.title'] })).toHaveCount(0);
  expect(await readFile(path.join(root, 'story.md'), 'utf8')).toContain('edited outside');
});
