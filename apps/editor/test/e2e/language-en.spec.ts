// The English UI (T4): the list, ledger, proposals and editor open with ?lang=en and show English chrome,
// and a plain browser in a language we don't ship falls back to English. Article text and ledger bodies are data and stay as written.
import { test, expect } from '@playwright/test';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDecision, proposeDecision } from '@wle/core';
import { createEditorServer } from '../../server.mjs';

let tmp: string, server: any, origin: string;
test.beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-e2e-en-'));
  await cp(path.resolve('../../packages/core/test/fixtures/drafts'), path.join(tmp, 'drafts'), { recursive: true });
  const led = path.join(tmp, 'ledger');
  await createDecision(led, { id: 'D-2026-11-16-pages-q01', scope: 'global', kind: 'phrasing', status: 'active', decided_by: 'author', decided_at: '2026-11-16', source: 'synthetic', body: 'Do not print page numbers in the text.' });
  await proposeDecision(path.join(tmp, 'proposals'), led, { slug: 'no-negation-tail', proposed_by: 'Bragi', scope: 'medium', medium: 'essay', kind: 'phrasing', source: 'synthetic', body: 'Do not add a closing sentence that negates the point.' }, '2026-11-15');
  server = await createEditorServer({ draftsRoot: path.join(tmp, 'drafts'), port: 0, github: null, taskNotesDir: null, ledgerDir: led });
  origin = `http://127.0.0.1:${server.address().port}`;
});
test.afterEach(async () => { await new Promise(r => server.close(r)); await rm(tmp, { recursive: true, force: true }); });

test('?lang=en: list, ledger, proposals and editor show English chrome', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${origin}/?lang=en`);
  await expect(page.getByRole('heading', { name: 'Drafts' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.lang)).toBe('en');
  await expect(page.getByRole('link', { name: /^Decisions/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /^Proposed decisions/ })).toHaveCount(0);
  // The proposed-decisions band sits on the list itself, in English too.
  await expect(page.locator('.cand-banner').getByRole('heading')).toHaveText('1 decision from this revision is waiting for you to accept or pass');
  await expect(page.locator('.cand-banner').getByRole('button', { name: 'Accept' })).toBeVisible();
  await expect(page.locator('.cand-banner').getByRole('button', { name: 'Pass' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Published \d+/ })).toBeVisible();

  // The remembered choice carries across the in-page tabs, which do not reload.
  await page.getByRole('link', { name: /^Decisions/ }).click();
  await expect(page.getByRole('heading', { name: 'Decision ledger' })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Scope' })).toBeVisible();
  await expect(page.getByText('Active: 1')).toBeVisible();
  await expect(page.getByText('Do not print page numbers in the text.')).toBeVisible();
  // The same queue, in full, above the ledger.
  await expect(page.locator('.cand-section').getByRole('heading')).toHaveText('1 decision from this revision is waiting for you to accept or pass');
  await expect(page.getByRole('button', { name: 'Accept' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Pass' })).toBeVisible();
  await page.getByRole('button', { name: 'Pass' }).click();
  await expect(page.getByRole('dialog')).toContainText('Pass on this proposal?');
  await page.getByRole('button', { name: 'Cancel' }).click();

  const run = (await (await fetch(`${origin}/api/dashboard`)).json()).drafts.find((d: any) => d.slug === 'editing-sample').editorRuns[0];
  await page.goto(`${origin}/r/${run.key}/`);
  await expect(page.getByRole('button', { name: 'Finish editing' }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Editing menu' }).click();
  await expect(page.getByRole('button', { name: /^Find and replace/ })).toBeVisible();
  await expect(page.getByText('Saved', { exact: true }).first()).toBeAttached();
});

test('a browser in an unsupported language gets English; ?lang=ja still gives Japanese', async ({ browser }) => {
  const french = await browser.newContext({ locale: 'fr-FR' });
  const frPage = await french.newPage();
  await frPage.goto(origin);
  await expect(frPage.getByRole('heading', { name: 'Drafts' })).toBeVisible();
  await frPage.goto(`${origin}/?lang=ja`);
  await expect(frPage.getByRole('heading', { name: '下書き', exact: true })).toBeVisible();
  await french.close();
});

test('?lang=en: stage names, the author and the medium on the list carry no Japanese from the server defaults', async ({ page }) => {
  await page.goto(`${origin}/?lang=en`);
  await expect(page.getByRole('heading', { name: 'Drafts' })).toBeVisible();
  const row = (slug: string) => page.locator(`.q-row[data-slug="${slug}"] .q-meta`);
  await expect(row('editing-sample')).toContainText('Waiting for Author to confirm');
  await expect(row('deciding-sample')).toContainText('Waiting for Author to decide');
  await expect(page.getByRole('heading', { name: /^Author's turn/ })).toBeVisible();
  expect(await page.locator('main.dash').innerText()).not.toMatch(/著者/);
});
