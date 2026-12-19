// PR 4B: a webhook endpoint registered in Settings (#/connect) is never shown or answered back as its URL, and the
// editor's 「レビューを依頼」 reaches a stand-in receiver as review.requested. The new Settings parts fit at 1440 and 390.
// The server runs here with a temporary home and an in-memory secret store: no Keychain, no real Bragi files.
import { test, expect, type Page } from '@playwright/test';
import http from 'node:http';
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error a plain .mjs module without types
import { createEditorServer } from '../../server.mjs';
import { testSecrets } from '../fixtures/secret-store.mjs';
import ja from '../../src/locales/ja.ts';
import en from '../../src/locales/en.ts';

const EVIDENCE = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results');
const HOOK_MARK = 'HOOKMARK5e2c8a1f7b3d';
let tmp: string, server: any, origin: string, receiver: http.Server, hookUrl: string;
let received: { headers: http.IncomingHttpHeaders; body: any }[];

test.beforeEach(async () => {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-pr4b-e2e-')));
  const vault = path.join(tmp, 'notes');
  await mkdir(path.join(vault, '記事'), { recursive: true });
  await mkdir(path.join(vault, '.obsidian'));
  await writeFile(path.join(vault, '記事', 'story.md'), '# Story\n\nThe opening line.\n');
  const configFile = path.join(tmp, 'app', 'bragi.config.json');
  const scope = { kind: 'obsidian', folders: ['記事'] };
  await mkdir(path.dirname(configFile), { recursive: true });
  await writeFile(configFile, JSON.stringify({ layout: 'plain', vault, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', agent: 'claude', scope }));
  received = [];
  receiver = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => { received.push({ headers: req.headers, body: JSON.parse(raw) }); res.writeHead(204).end(); });
  });
  await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
  hookUrl = `http://127.0.0.1:${(receiver.address() as any).port}/hooks/${HOOK_MARK}`;
  const env = { PATH: path.join(tmp, 'bin'), APPDATA: path.join(tmp, 'AppData'), BRAGI_AGENT: 'claude' };
  const setup = { configFile, home: tmp, env, secrets: testSecrets(), lookup: { home: tmp, systemDirs: [] } };
  server = await createEditorServer({
    port: 0, desktopToken: null, webhookUrl: undefined, github: null, taskNotesDir: null, distill: null,
    draftsRoot: path.join(vault, '.bragi', 'runs'), ledgerDir: path.join(vault, '.bragi', 'ledger'), proposalsDir: path.join(vault, '.bragi', 'proposals'),
    plainRoot: vault, scope, setup,
  });
  origin = `http://127.0.0.1:${server.address().port}`;
});
test.afterEach(async () => {
  await new Promise(resolve => server.close(resolve));
  await new Promise(resolve => receiver.close(resolve));
  await rm(tmp, { recursive: true, force: true });
});

async function expectNoOverflow(page: Page, selector: string) {
  const bad = await page.evaluate(sel => {
    const vw = document.documentElement.clientWidth, out: string[] = [];
    for (const root of document.querySelectorAll(sel)) for (const el of [root, ...root.querySelectorAll('*')]) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.left < -1 || r.right > vw + 1) out.push(`${el.tagName}.${(el as HTMLElement).className} [${r.left.toFixed(1)}, ${r.right.toFixed(1)}]`);
      const style = getComputedStyle(el);
      if (el.scrollWidth > el.clientWidth + 1 && style.overflowX !== 'visible' && el.tagName !== 'INPUT') out.push(`${el.tagName}.${(el as HTMLElement).className} clipped`);
    }
    if (document.documentElement.scrollWidth > vw) out.push(`document ${document.documentElement.scrollWidth} > ${vw}`);
    return out;
  }, selector);
  expect(bad).toEqual([]);
}

for (const [lang, d, viewport] of [['ja', ja, { width: 1440, height: 900 }], ['en', en, { width: 390, height: 844 }]] as const) {
  test(`${lang} ${viewport.width}px: register a webhook in Settings with its URL hidden, then request a review from the editor`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto(`${origin}/?lang=${lang}#/connect`);
    await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
    await expect(page.getByTestId('http-mcp')).toContainText('http://127.0.0.1:4328/mcp');
    await page.getByTestId('http-mcp-toggle').click();
    await expect(page.getByTestId('http-mcp')).toContainText('<BRAGI_MCP_TOKEN>');
    await expectNoOverflow(page, '[data-testid="http-mcp"]');
    await page.getByTestId('http-mcp').screenshot({ path: path.join(EVIDENCE, `pr4b-http-mcp-${lang}-${viewport.width}.png`) });

    await page.getByRole('tab', { name: d['settings.tab.notifications'] }).click();
    await expect(page.getByTestId('webhooks-none')).toHaveText(d['settings.webhooks.none']);
    await page.getByTestId('webhook-add-toggle').click();
    const form = page.getByTestId('webhook-form');
    await expect(form).toBeVisible();
    await expectNoOverflow(page, '[data-section="webhooks"]');

    const nameInput = form.locator('input[name="name"]');
    await expect(nameInput).toHaveValue('');
    await nameInput.fill('my-hook');
    const url = form.locator('input[name="url"]');
    await expect(url).toHaveAttribute('type', 'password');
    await url.fill(hookUrl);
    await form.getByRole('button', { name: d['settings.webhooks.save'] }).click();
    await expect(page.getByTestId('webhook-said')).toHaveText(d['settings.webhooks.saved']);
    await expect(page.getByTestId('webhook-url-mask')).toHaveText('••••••••');
    await expect(url).toHaveValue('');
    // Neither the page nor the API answer carries the URL.
    expect(await page.content()).not.toContain(HOOK_MARK);
    const listed = await (await page.request.get(`${origin}/api/webhooks`)).text();
    expect(listed).not.toContain(HOOK_MARK);
    expect(JSON.parse(listed).endpoints[0]).toMatchObject({ name: 'my-hook', has_url: true, enabled: true });
    await page.locator('[data-section="webhooks"]').screenshot({ path: path.join(EVIDENCE, `pr4b-webhooks-${lang}-${viewport.width}.png`) });
    await expectNoOverflow(page, '[data-section="webhooks"]');

    await page.goto(`${origin}/?lang=${lang}`);
    await page.locator('.q-row').filter({ has: page.getByRole('heading', { name: 'Story', exact: true }) }).getByRole('link', { name: 'Story', exact: true }).click();
    await expect(page.locator('.ProseMirror')).toContainText('The opening line.');
    await page.locator('.ProseMirror p').first().click();
    await page.keyboard.press('End');
    await page.keyboard.insertText(' Edited.');
    await page.getByRole('button', { name: d['menu.aria'] }).click();
    await page.getByRole('menuitem', { name: d['review.request.menu'] }).click();
    const notice = page.getByTestId('review-request');
    await expect(notice).toHaveAttribute('data-state', 'sent');
    await expect(notice).toHaveText(d['review.request.sent'].replace('{n}', '1'));
    await page.screenshot({ path: path.join(EVIDENCE, `pr4b-review-requested-${lang}-${viewport.width}.png`) });
    await expect.poll(() => received.length).toBe(1);
    const [{ headers, body }] = received;
    expect(headers['x-bragi-event']).toBe('review.requested');
    expect(body.event).toBe('review.requested');
    expect(body.mcp.http_url).toBe('http://127.0.0.1:4328/mcp');
    expect(body.doc.title).toBe('Story');
    // The unsaved words were saved first: the request names the version that holds them.
    const draft = await (await page.request.get(`${page.url().replace(/#.*$/, '').replace(/\/$/, '')}/api/drafts/text`)).json();
    expect(draft.state.markdown).toContain('Edited.');
    expect(body.data.base_revision).toBe(draft.revision);
  });
}

// Gate on #139: one save per press; a URL typed during the save stays.
test('webhook save: a double press sends once; a URL typed meanwhile stays, the sent secret is cleared', async ({ page }) => {
  let posts = 0, release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/webhooks', async route => { if (route.request().method() !== 'POST') return route.continue(); posts++; await held; await route.continue(); });
  await page.goto(`${origin}/?lang=ja#/connect`);
  await page.getByRole('tab', { name: ja['settings.tab.notifications'] }).click();
  await page.getByTestId('webhook-add-toggle').click();
  const form = page.getByTestId('webhook-form');
  await form.locator('input[name="name"]').fill('my-hook');
  await form.locator('input[name="url"]').fill(hookUrl);
  await form.locator('input[name="signingSecret"]').fill('signing-secret-for-e2e-01');
  const save = form.getByRole('button', { name: ja['settings.webhooks.save'] });
  await save.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await form.locator('input[name="url"]').fill(`${hookUrl}/again`);
  release();
  await expect(page.getByTestId('webhook-said')).toHaveText(ja['settings.webhooks.saved']);
  expect(posts).toBe(1);
  await expect(form.locator('input[name="url"]')).toHaveValue(`${hookUrl}/again`);
  await expect(form.locator('input[name="signingSecret"]')).toHaveValue('');
});

// Gate on #139: a request waiting for one article never blocks the next; source mode turns the item off.
test('a request waiting for article A does not block article B; the item is off in source mode', async ({ page }) => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-pr4b-switch-')));
  const run = path.join(dir, 'run');
  await cp(path.resolve('test/fixtures/run'), run, { recursive: true });
  const app = await createEditorServer({ run, storeDir: path.join(dir, 'state'), port: 0, github: null, taskNotesDir: null, distill: null, desktopToken: null, webhookUrl: undefined });
  try {
    const base = `http://127.0.0.1:${app.address().port}`;
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/drafts/kawazoi/request-review', async route => { await held; await route.continue(); });
    await page.goto(`${base}/?lang=ja`);
    await expect(page.locator('.ProseMirror')).toBeVisible();
    const ask = async () => { await page.getByRole('button', { name: ja['menu.aria'] }).click(); await page.getByRole('menuitem', { name: ja['review.request.menu'] }).click(); };
    await ask();
    await expect(page.getByTestId('review-request')).toHaveAttribute('data-state', 'sending');
    await page.keyboard.press('Meta+o');
    await page.getByRole('dialog', { name: ja['switcher.title'] }).getByText('市場のひとこと').first().click();
    await expect(page.getByTestId('review-request')).toHaveCount(0);
    const sentB = page.waitForRequest(r => r.url().endsWith('/api/drafts/market-note/request-review') && r.method() === 'POST', { timeout: 5000 });
    await ask();
    await sentB;
    // No endpoint here: B is answered, with where to add one.
    await expect(page.getByTestId('review-request')).toHaveAttribute('data-state', 'noEndpoint');
    // A's late answer leaves B's note.
    release();
    await page.waitForTimeout(300);
    await expect(page.getByTestId('review-request')).toHaveAttribute('data-state', 'noEndpoint');
    await page.getByRole('button', { name: ja['menu.aria'] }).click();
    await page.getByRole('menuitem', { name: ja['source.open'] }).click();
    await page.getByRole('button', { name: ja['menu.aria'] }).click();
    await expect(page.getByRole('menuitem', { name: ja['review.request.menu'] })).toBeDisabled();
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await new Promise(resolve => app.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('PR-5 webhooks UI: copy event checkboxes register in desktop mode; CMS server mode hides the URL/secret form and keeps list + toggle', async ({ page }) => {
  await page.goto(`${origin}/?lang=ja#/settings`);
  await page.getByRole('tab', { name: ja['settings.tab.notifications'] }).click();
  await page.getByTestId('webhook-add-toggle').click();
  const form = page.getByTestId('webhook-form');
  await expect(form).toBeVisible();
  const copySubmitted = form.getByLabel(ja['settings.webhooks.event.copy.submitted']);
  const copyReview = form.getByLabel(ja['settings.webhooks.event.copy.review_requested']);
  await expect(copySubmitted).toBeVisible();
  await expect(copyReview).toBeVisible();
  await copySubmitted.check();
  await copyReview.check();
  await form.locator('input[name="name"]').fill('my-hook');
  await form.locator('input[name="url"]').fill(hookUrl);
  await form.getByRole('button', { name: ja['settings.webhooks.save'] }).click();
  await expect(page.getByTestId('webhook-said')).toHaveText(ja['settings.webhooks.saved']);
  const endpointRow = page.getByTestId('webhook-endpoints').locator('li[data-endpoint="my-hook"]');
  await expect(endpointRow).toContainText(ja['settings.webhooks.event.copy.submitted']);
  await expect(endpointRow).toContainText(ja['settings.webhooks.event.copy.review_requested']);

  // CMS server mode (!desktop, with storeDir so /api/webhooks returns 200): list + toggle only, no URL/secret registration form.
  const cmsDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-pr5-cms-')));
  const cmsVault = path.join(cmsDir, 'vault');
  const cmsStoreDir = path.join(cmsDir, 'state');
  await mkdir(cmsVault, { recursive: true });
  await writeFile(path.join(cmsVault, 'note.md'), '# Note\n\nBody.\n');
  const cmsServer = await createEditorServer({
    port: 0, desktopToken: null, webhookUrl: undefined, github: null, taskNotesDir: null, distill: null,
    draftsRoot: path.join(cmsVault, '.bragi', 'runs'), ledgerDir: path.join(cmsVault, '.bragi', 'ledger'),
    plainRoot: cmsVault, scope: null, storeDir: cmsStoreDir, secretStore: testSecrets(),
  });
  try {
    const cmsOrigin = `http://127.0.0.1:${cmsServer.address().port}`;
    await page.request.post(`${cmsOrigin}/api/webhooks`, {
      headers: { 'content-type': 'application/json', origin: cmsOrigin },
      data: { name: 'receiver', url: hookUrl, eventTypes: ['copy.submitted', 'copy.review_requested'] },
    });
    await page.goto(`${cmsOrigin}/?lang=ja#/settings`);
    await page.getByRole('tab', { name: ja['settings.tab.notifications'] }).click();
    await expect(page.getByTestId('webhook-endpoints')).toBeVisible();
    await expect(page.getByTestId('webhook-form')).toHaveCount(0);
    const receiverRow = page.getByTestId('webhook-endpoints').locator('li[data-endpoint="receiver"]');
    await expect(receiverRow).toContainText(ja['settings.webhooks.event.copy.submitted']);
    await expect(receiverRow).toContainText(ja['settings.webhooks.on']);
    const toggle = receiverRow.getByRole('switch');
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(receiverRow).toContainText(ja['settings.webhooks.off']);
    await expect(toggle).not.toBeChecked();
  } finally {
    await new Promise(resolve => cmsServer.close(resolve));
    await rm(cmsDir, { recursive: true, force: true });
  }
});
