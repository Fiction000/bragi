// The English UI (T4): the list, ledger, proposals and editor open with ?lang=en and show English chrome,
// and a plain browser in a language we don't ship falls back to English. Article text and ledger bodies are data and stay as written.
import { test, expect } from '@playwright/test';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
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
  await expect(page.getByRole('heading', { level: 1, name: /^Author's turn/ })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.lang)).toBe('en');
  const side = page.locator('nav.side');
  await expect(side.locator('a.side-item .side-label')).toHaveText(["Author's turn", 'To decide', 'Settings']);
  await expect(side.locator('a[data-view="proposals"] .side-badge')).toHaveText('1');
  await side.getByTestId('side-library-toggle').click();
  await expect(side.locator('a.side-item .side-label')).toHaveText(["Author's turn", 'To decide', 'Agents & CI', 'Other', 'Published', 'All', 'Decision ledger', 'Try editing app copy', 'Put away', 'Settings']);
  // The list carries no proposals band; they wait in their own view.
  await expect(page.locator('.cand-row')).toHaveCount(0);

  // The remembered choice carries across the in-page views, which do not reload.
  await side.locator('a[data-view="ledger"]').click();
  await expect(page.getByRole('heading', { name: 'Decision ledger' })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Scope' })).toBeVisible();
  await expect(page.locator('.ledger-head-count')).toHaveText('1');
  await expect(page.getByText('Do not print page numbers in the text.')).toBeVisible();
  await side.locator('a[data-view="proposals"]').click();
  await expect(page.locator('.cand-view').getByRole('heading', { level: 1 })).toHaveText(/To decide\s*1/);
  await expect(page.getByRole('button', { name: 'Accept' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Pass' })).toBeVisible();
  await page.getByRole('button', { name: 'Pass' }).click();
  // Wave 2: no dialog; the toast says what happened and offers Undo.
  await expect(page.locator('.cand-toast')).toContainText('Passed on');
  await page.locator('.cand-toast').getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByRole('button', { name: 'Pass' })).toBeVisible();

  const run = (await (await fetch(`${origin}/api/dashboard`)).json()).drafts.find((d: any) => d.slug === 'editing-sample').editorRuns[0];
  await page.goto(`${origin}/r/${run.key}/`);
  await expect(page.getByRole('button', { name: 'Finish editing' }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Editing menu' }).click();
  await expect(page.getByRole('menuitem', { name: /^Find and replace/ })).toBeVisible();
  await expect(page.getByText('Saved', { exact: true }).first()).toBeAttached();
});

test('a browser in an unsupported language gets English; ?lang=ja still gives Japanese', async ({ browser }) => {
  const french = await browser.newContext({ locale: 'fr-FR' });
  const frPage = await french.newPage();
  await frPage.goto(origin);
  await expect(frPage.getByRole('heading', { level: 1, name: /^Author's turn/ })).toBeVisible();
  await frPage.goto(`${origin}/?lang=ja`);
  await expect(frPage.getByRole('heading', { level: 1, name: /の番|書いている/ })).toBeVisible();
  await french.close();
});

test('?lang=en: stage names, the author and the medium on the list carry no Japanese from the server defaults', async ({ page }) => {
  await page.goto(`${origin}/?lang=en#/all`);
  await expect(page.getByRole('heading', { level: 1, name: /^All/ })).toBeVisible();
  const row = (slug: string) => page.locator(`.q-row[data-slug="${slug}"] .q-meta`);
  await expect(row('editing-sample')).toContainText('Waiting for Author to confirm');
  await expect(row('deciding-sample')).toContainText('Waiting for Author to decide');
  expect(await page.locator('main.dash').innerText()).not.toMatch(/著者/);
});

// Ask in English: the toolbar says "Request" for ⌘K and "Ask" for the question, and the card reads in English on every screen.
for (const [width, height, scheme] of [[1440, 960, 'light'], [1440, 960, 'dark'], [390, 844, 'light'], [390, 844, 'dark']] as const) {
  test(`?lang=en: Ask at ${width} · ${scheme}`, async ({ browser }) => {
    // Every agent setting is saved and cleared, so nothing from the shell running the tests reaches the server.
    const keys = ['BRAGI_AGENT', 'BRAGI_HERMES_API_URL', 'BRAGI_HERMES_API_KEY', 'BRAGI_AGENT_MODEL', 'BRAGI_CLAUDE_BIN', 'BRAGI_ANTHROPIC_API_KEY', 'BRAGI_ANTHROPIC_BASE_URL'] as const;
    const saved = keys.map(key => process.env[key]);
    for (const key of keys) delete process.env[key];
    const runs: { status: string; output: string }[] = [];
    const agent = http.createServer(async (req, res) => {
      for await (const _ of req) { /* drain */ }
      if (req.method === 'POST' && req.url === '/v1/runs') { runs.push({ status: 'queued', output: '' }); res.writeHead(202, { 'content-type': 'application/json' }); res.end(JSON.stringify({ run_id: `en-${runs.length}`, status: 'queued' })); return; }
      const run = runs[Number(req.url?.match(/^\/v1\/runs\/en-(\d+)$/)?.[1]) - 1];
      if (run) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ status: run.status, output: run.output })); return; }
      res.writeHead(404); res.end();
    });
    await new Promise<void>(resolve => agent.listen(0, '127.0.0.1', resolve));
    Object.assign(process.env, { BRAGI_AGENT: 'hermes', BRAGI_HERMES_API_URL: `http://127.0.0.1:${(agent.address() as import('node:net').AddressInfo).port}`, BRAGI_HERMES_API_KEY: 'fake' });
    const phone = width === 390;
    const context = await browser.newContext({ viewport: { width, height }, colorScheme: scheme, locale: 'en-US', ...(phone ? { hasTouch: true, isMobile: true } : {}) });
    const page = await context.newPage();
    const errors: string[] = [], puts: string[] = [];
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (request.method() === 'PUT') puts.push(request.url()); });
    try {
      const run = (await (await fetch(`${origin}/api/dashboard`)).json()).drafts.find((d: any) => d.slug === 'editing-sample').editorRuns[0];
      await page.goto(`${origin}/r/${run.key}/?lang=en`);
      const text = page.locator('.ProseMirror').first();
      await expect(text).toBeVisible();
      if (phone) await text.locator('p').first().tap(); else await text.click();
      await page.evaluate(() => {
        const node = document.querySelector('.ProseMirror p')!.firstChild!;
        const range = document.createRange(); range.setStart(node, 0); range.setEnd(node, 5);
        window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
      });
      const tools = page.getByRole('toolbar', { name: phone ? 'Edit' : 'Formatting' });
      if (!phone) await expect(tools.locator('button')).toContainText(['Request', 'Ask']);
      await tools.getByRole('button', { name: 'Ask', exact: true }).click();
      const card = page.getByRole('dialog', { name: 'Ask' });
      await expect(card.getByTestId('ask-scope')).toHaveText('Selection');
      await expect(card.getByTestId('ask-no-edit')).toHaveText("This won't change your text");
      await card.locator('.ask-input input').fill('Is this clear?');
      await card.locator('.ask-input input').press('Enter');
      await expect(card.getByRole('status').filter({ hasText: 'Thinking…' })).toBeVisible();
      await expect(card.getByTestId('ask-elapsed')).toHaveText(/^\d+s$/);
      await expect(card.getByRole('button', { name: 'Stop' })).toBeVisible();
      await expect.poll(() => runs.length).toBe(1);
      Object.assign(runs[0], { status: 'completed', output: JSON.stringify({ answer: '## Reading\n\nThe opening states the subject plainly.\n\n- It is short\n- It cannot be checked against a source' }) });
      await expect(card.getByTestId('ask-answer').locator('h2')).toHaveText('Reading');
      await expect(card.locator('.ask-actions').getByRole('button')).toHaveText(['Copy', 'Turn into a request', 'Close']);
      await expect(card.getByRole('textbox', { name: 'Ask a follow-up' })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      const evidence = process.env.BRAGI_EVIDENCE_DIR;
      if (evidence) { await mkdir(evidence, { recursive: true }); await page.screenshot({ path: path.join(evidence, `ask-en-${width}-${scheme}.png`) }); }
      await card.locator('.ask-actions').getByRole('button', { name: 'Close' }).click();
      await page.getByRole('button', { name: 'Editing menu' }).click();
      await page.getByRole('menuitem', { name: 'Ask about this article' }).click();
      await expect(card.getByTestId('ask-scope')).toHaveText('Whole article');
      expect(puts).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
      await new Promise(resolve => agent.close(resolve));
      keys.forEach((key, index) => { if (saved[index] === undefined) delete process.env[key]; else process.env[key] = saved[index]; });
    }
  });
}
