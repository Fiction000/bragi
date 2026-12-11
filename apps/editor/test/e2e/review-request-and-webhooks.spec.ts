// PR 4B: a webhook endpoint registered in Settings (#/connect) is never shown or answered back as its URL, and the
// editor's 「レビューを依頼」 reaches a stand-in receiver as review.requested. The new Settings parts fit at 1440 and 390.
// The server runs here with a temporary home and an in-memory secret store: no Keychain, no real Bragi files.
import { test, expect, type Page } from '@playwright/test';
import http from 'node:http';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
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
    const form = page.getByTestId('webhook-form');
    await expect(form).toBeVisible();
    await expect(page.getByTestId('http-mcp')).toContainText('http://127.0.0.1:4328/mcp');
    await expect(page.getByTestId('http-mcp')).toContainText('<BRAGI_MCP_TOKEN>');
    await expect(page.getByTestId('webhooks-none')).toHaveText(d['settings.webhooks.none']);
    await expectNoOverflow(page, '[data-section="webhooks"], [data-testid="http-mcp"]');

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
    expect(JSON.parse(listed).endpoints[0]).toMatchObject({ name: 'orca', has_url: true, enabled: true });
    await page.locator('[data-section="webhooks"]').screenshot({ path: path.join(EVIDENCE, `pr4b-webhooks-${lang}-${viewport.width}.png`) });
    await page.getByTestId('http-mcp').screenshot({ path: path.join(EVIDENCE, `pr4b-http-mcp-${lang}-${viewport.width}.png`) });
    await expectNoOverflow(page, '[data-section="webhooks"], [data-testid="http-mcp"]');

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
