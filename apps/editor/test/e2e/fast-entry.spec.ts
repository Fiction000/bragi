import { test, expect } from '@playwright/test';
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStaleWhileRevalidate } from '@wle/core';
import { createEditorServer } from '../../server.mjs';

// The list loads without the editor's code; the editor arrives as its own file. Opening one article, going back and opening
// another must still show and save each one in its own place.
test('the editor loads as its own file, and A → list → B edits and saves each article where it belongs', async ({ page }) => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-fast-entry-')));
  const root = path.join(tmp, 'notes');
  await mkdir(root);
  await writeFile(path.join(root, 'alpha.md'), '# Alpha\n\nalpha body\n');
  await writeFile(path.join(root, 'beta.md'), '# Beta\n\nbeta body\n');
  const server: any = await createEditorServer({ draftsRoot: path.join(root, '.bragi', 'runs'), ledgerDir: path.join(root, '.bragi', 'ledger'), plainRoot: root, port: 0, github: null, taskNotesDir: null, distill: null });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const scripts: string[] = [];
  page.on('request', r => { if (r.resourceType() === 'script') scripts.push(new URL(r.url()).pathname); });
  // When the first row reached the page, on the page's own clock, to compare with when the editor file was asked for.
  await page.addInitScript(() => {
    new MutationObserver((_, observer) => {
      if (document.querySelector('.q-row')) { (window as any).firstRow = performance.now(); observer.disconnect(); }
    }).observe(document, { childList: true, subtree: true });
  });
  try {
    await page.goto(origin);
    await expect(page.locator('.q-row')).toHaveCount(2);
    await expect.poll(() => page.evaluate(() => performance.getEntriesByType('resource').some(e => /\/assets\/view-[^/]+\.js$/.test(e.name)))).toBe(true);
    const order = await page.evaluate(() => ({ row: (window as any).firstRow as number, editor: performance.getEntriesByType('resource').find(e => /\/assets\/view-[^/]+\.js$/.test(e.name))!.startTime }));
    expect(order.editor, 'the editor file is asked for only after the list is drawn').toBeGreaterThan(order.row);

    const edit = async (title: string, typed: string) => {
      await page.locator('.q-row a.open', { hasText: title }).click();
      await expect(page).toHaveURL(/\/r\/[A-Za-z0-9_-]+\/$/);
      await expect(page.locator('.doc-title')).toContainText(title);
      const prose = page.locator('.ProseMirror');
      await expect(prose).toContainText(`${title.toLowerCase()} body`);
      const key = new URL(page.url()).pathname.split('/')[2];
      const saved = page.waitForResponse(r => r.url() === `${origin}/r/${key}/api/drafts/text` && r.request().method() === 'PUT');
      await prose.click();
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+End' : 'Control+End');
      await page.keyboard.type(typed);
      expect((await saved).status()).toBe(200);
      await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved');
      return key;
    };

    const alpha = await edit('Alpha', ' typed into alpha');
    expect(scripts.filter(s => /\/assets\/view-[^/]+\.js$/.test(s)), 'the editor file is fetched once').toHaveLength(1);
    await page.locator('.masthead-back').click();
    await expect(page.locator('.q-row')).toHaveCount(2);
    const beta = await edit('Beta', ' typed into beta');
    expect(beta).not.toBe(alpha);
    await expect(page.locator('.ProseMirror')).not.toContainText('typed into alpha');

    const text = async (key: string) => (await (await fetch(`${origin}/r/${key}/api/drafts/text`)).json()).state.markdown as string;
    expect(await text(alpha)).toContain('typed into alpha');
    expect(await text(alpha)).not.toContain('typed into beta');
    expect(await text(beta)).toContain('typed into beta');
    expect(await text(beta)).not.toContain('typed into alpha');
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});

// An article opened while the editor file is still on its way, then left with Back before it arrives: when the file lands,
// nothing is drawn for the opening that was left.
test('leaving an article before the editor file arrives does not draw that article when it lands', async ({ page }) => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-fast-entry-back-')));
  const root = path.join(tmp, 'notes');
  await mkdir(root);
  await writeFile(path.join(root, 'alpha.md'), '# Alpha\n\nalpha body\n');
  const server: any = await createEditorServer({ draftsRoot: path.join(root, '.bragi', 'runs'), ledgerDir: path.join(root, '.bragi', 'ledger'), plainRoot: root, port: 0, github: null, taskNotesDir: null, distill: null });
  const origin = `http://127.0.0.1:${server.address().port}`;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(/\/assets\/view-[^/]+\.js$/, async route => { await held; await route.continue(); });
  await page.addInitScript(() => {
    (window as any).transitions = 0;
    const start = (document as any).startViewTransition;
    if (start) (document as any).startViewTransition = function (this: Document, ...args: unknown[]) { (window as any).transitions++; return start.apply(this, args); };
  });
  try {
    await page.goto(origin);
    await expect(page.locator('.q-row')).toHaveCount(1);
    await page.locator('.q-row a.open', { hasText: 'Alpha' }).click();
    await expect(page).toHaveURL(/\/r\/[A-Za-z0-9_-]+\/$/);
    await page.goBack();
    await expect(page).toHaveURL(`${origin}/`);
    await expect(page.locator('.q-row')).toHaveCount(1);
    const before = await page.evaluate(() => (window as any).transitions as number);
    release();
    await expect.poll(() => page.evaluate(() => performance.getEntriesByType('resource').some(e => /\/assets\/view-[^/]+\.js$/.test(e.name)))).toBe(true);
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => (window as any).transitions as number), 'no transition ran for the article that was left').toBe(before);
    await expect(page).toHaveURL(`${origin}/`);
    await expect(page.locator('.q-row')).toHaveCount(1);
    await expect(page.locator('.ProseMirror')).toHaveCount(0);
  } finally {
    release();
    await new Promise(resolve => server.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});

// An article opened while the editor file is still on its way, then another view picked in the sidebar before it arrives: the
// address is that view's at / (so a reload opens the view, not the article), and the view stays when the file lands.
test('picking a sidebar view before the editor file arrives leaves the address and the page on that view', async ({ page }) => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-fast-entry-side-')));
  const root = path.join(tmp, 'notes');
  await mkdir(root);
  await writeFile(path.join(root, 'alpha.md'), '# Alpha\n\nalpha body\n');
  const server: any = await createEditorServer({ draftsRoot: path.join(root, '.bragi', 'runs'), ledgerDir: path.join(root, '.bragi', 'ledger'), plainRoot: root, port: 0, github: null, taskNotesDir: null, distill: null });
  const origin = `http://127.0.0.1:${server.address().port}`;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(/\/assets\/view-[^/]+\.js$/, async route => { await held; await route.continue(); });
  try {
    await page.goto(origin);
    await expect(page.locator('.q-row')).toHaveCount(1);
    await page.locator('.q-row a.open', { hasText: 'Alpha' }).click();
    await expect(page).toHaveURL(/\/r\/[A-Za-z0-9_-]+\/$/);
    const settings = page.locator('.side-item[data-view="settings"]').first();
    await settings.click();
    await expect(settings).toHaveAttribute('aria-current', 'page');
    expect(await page.evaluate(() => ({ path: location.pathname, hash: location.hash }))).toEqual({ path: '/', hash: '#/settings' });
    release();
    await expect.poll(() => page.evaluate(() => performance.getEntriesByType('resource').some(e => /\/assets\/view-[^/]+\.js$/.test(e.name)))).toBe(true);
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => ({ path: location.pathname, hash: location.hash }))).toEqual({ path: '/', hash: '#/settings' });
    await expect(settings).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('.ProseMirror')).toHaveCount(0);
    await page.reload();
    await expect(page.locator('.side-item[data-view="settings"]').first()).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('.ProseMirror')).toHaveCount(0);
  } finally {
    release();
    await new Promise(resolve => server.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});

// The editor file fails to arrive. An opening the writer is still waiting on reloads the page (a rebuilt app has new file names);
// an opening already left with Back or the sidebar leaves the page the writer moved to alone.
for (const leave of ['none', 'back', 'sidebar'] as const) {
  test(`an editor file that fails to arrive reloads the page only while its opening is still awaited (left: ${leave})`, async ({ page }) => {
    const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-fast-entry-fail-')));
    const root = path.join(tmp, 'notes');
    await mkdir(root);
    await writeFile(path.join(root, 'alpha.md'), '# Alpha\n\nalpha body\n');
    const server: any = await createEditorServer({ draftsRoot: path.join(root, '.bragi', 'runs'), ledgerDir: path.join(root, '.bragi', 'ledger'), plainRoot: root, port: 0, github: null, taskNotesDir: null, distill: null });
    const origin = `http://127.0.0.1:${server.address().port}`;
    let fail!: () => void;
    const held = new Promise<void>(resolve => { fail = resolve; });
    let failed = false;
    await page.route(/\/assets\/view-[^/]+\.js$/, async route => {
      if (failed) return route.continue();
      await held;
      failed = true;
      await route.fulfill({ status: 404, body: 'gone' });
    });
    let loads = 0;
    page.on('load', () => { loads++; });
    try {
      await page.goto(origin);
      await expect(page.locator('.q-row')).toHaveCount(1);
      await page.evaluate(() => { (window as any).samePage = true; });
      await page.locator('.q-row a.open', { hasText: 'Alpha' }).click();
      await expect(page).toHaveURL(/\/r\/[A-Za-z0-9_-]+\/$/);
      if (leave === 'back') {
        await page.goBack();
        await expect(page).toHaveURL(`${origin}/`);
      } else if (leave === 'sidebar') {
        const settings = page.locator('.side-item[data-view="settings"]').first();
        await settings.click();
        await expect(settings).toHaveAttribute('aria-current', 'page');
      }
      const before = loads;
      fail();
      if (leave === 'none') {
        await expect.poll(() => loads, { message: 'the awaited opening reloads the page' }).toBeGreaterThan(before);
        return;
      }
      await expect.poll(() => failed).toBe(true);
      await page.waitForTimeout(1000);
      expect(loads, 'no reload of the page the writer moved to').toBe(before);
      expect(await page.evaluate(() => (window as any).samePage === true)).toBe(true);
      await expect(page).toHaveURL(leave === 'back' ? `${origin}/` : `${origin}/#/settings`);
      await expect(page.locator('.ProseMirror')).toHaveCount(0);
    } finally {
      fail();
      await new Promise(resolve => server.close(resolve));
      await rm(tmp, { recursive: true, force: true });
    }
  });
}

// GitHub is read in the background: the list is there at once, and the PRs arrive without a reload.
test('the list is shown while GitHub is still answering, then asks again until the PRs are in', async ({ page }) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-fast-entry-gh-'));
  await cp(path.resolve('../../packages/core/test/fixtures/drafts'), path.join(tmp, 'drafts'), { recursive: true });
  let finish!: (value: Record<string, unknown[]>) => void;
  const slow = createStaleWhileRevalidate(() => new Promise(resolve => { finish = resolve as typeof finish; }), 60_000, { cold: 'background' });
  const server: any = await createEditorServer({ draftsRoot: path.join(tmp, 'drafts'), port: 0, github: slow, taskNotesDir: null });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const isList = (r: { url(): string }) => new URL(r.url()).pathname === '/api/dashboard';
  try {
    const first = page.waitForResponse(isList);
    await page.goto(`${origin}/#/all`);
    expect((await (await first).json()).github).toBe('pending');
    await expect(page.getByRole('main').locator('.q-row[data-slug]')).toHaveCount(9);
    const ok = page.waitForResponse(async r => isList(r) && (await r.json()).github === 'ok');
    finish({ 'example/site': [
      { url: 'https://github.com/example/site/pull/7', number: 7, state: 'open', repo: 'example/site' },
      { url: 'https://github.com/example/site/pull/8', number: 8, state: 'merged', repo: 'example/site' },
    ] });
    await ok;
    await expect(page.getByRole('main').locator('.q-row[data-slug]')).toHaveCount(9);
    await expect(page.getByRole('main').locator('.q-pr a.badge[href="https://github.com/example/site/pull/7"]').first(), 'the PR arrives on the page without a reload').toBeVisible();
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});

// A read of the list that fails while GitHub is still answering does not end the asking.
test('a failed read while GitHub is still answering is followed by another read until the PRs are in', async ({ page }) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-fast-entry-gh-fail-'));
  await cp(path.resolve('../../packages/core/test/fixtures/drafts'), path.join(tmp, 'drafts'), { recursive: true });
  let finish!: (value: Record<string, unknown[]>) => void;
  const slow = createStaleWhileRevalidate(() => new Promise(resolve => { finish = resolve as typeof finish; }), 60_000, { cold: 'background' });
  const server: any = await createEditorServer({ draftsRoot: path.join(tmp, 'drafts'), port: 0, github: slow, taskNotesDir: null });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const isList = (r: { url(): string }) => new URL(r.url()).pathname === '/api/dashboard';
  try {
    const first = page.waitForResponse(isList);
    await page.goto(`${origin}/#/all`);
    expect((await (await first).json()).github).toBe('pending');
    let failed = 0;
    await page.route(u => u.pathname === '/api/dashboard', route => { failed++; return route.fulfill({ status: 503, body: '{}' }); });
    await expect.poll(() => failed, { timeout: 5000 }).toBeGreaterThan(0);
    await page.unrouteAll();
    const ok = page.waitForResponse(async r => isList(r) && r.status() === 200 && (await r.json()).github === 'ok', { timeout: 10_000 });
    finish({ 'example/site': [{ url: 'https://github.com/example/site/pull/7', number: 7, state: 'open', repo: 'example/site' }] });
    await ok;
    await expect(page.getByRole('main').locator('.q-pr a.badge[href="https://github.com/example/site/pull/7"]').first(), 'the PR arrives on the page').toBeVisible();
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});
