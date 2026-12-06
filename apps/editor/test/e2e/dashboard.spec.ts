import { test, expect } from '@playwright/test';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';
process.env.BRAGI_TASK_IDS = String.raw`\bTASK-\d+\b|||\bjob_[0-9a-f]{8}\b`;

const EVIDENCE = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results');
const fixture = path.resolve('../../packages/core/test/fixtures/drafts');
const infos = (list: Record<string, unknown>[]) => async () => ({ 'example/site': list });
const fakeGithub = infos([
  { url: 'https://github.com/example/site/pull/7', number: 7, state: 'open', repo: 'example/site' },
  { url: 'https://github.com/example/site/pull/8', number: 8, state: 'merged', repo: 'example/site' },
]);
let server: any, tmp: string, origin: string;

test.beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-dash-e2e-'));
  await cp(fixture, path.join(tmp, 'drafts'), { recursive: true });
  server = await createEditorServer({ draftsRoot: path.join(tmp, 'drafts'), port: 0, github: fakeGithub, taskNotesDir: path.resolve('../../packages/core/test/fixtures/tasknotes') });
  origin = `http://127.0.0.1:${server.address().port}`;
});
test.afterEach(async () => { await new Promise(r => server.close(r)); await rm(tmp, { recursive: true, force: true }); });

test('20 the home screen is a read-only queue: the author first, then agents and CI, published folded away; it sends no write request', async ({ page }) => {
  const writes: string[] = [];
  page.on('request', r => { if (r.method() !== 'GET') writes.push(`${r.method()} ${r.url()}`); });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(origin);
  await expect(page.getByRole('heading', { name: '下書き', exact: true })).toBeVisible();
  const rows = page.locator('.q-row[data-slug]');
  await expect(rows).toHaveCount(8);
  await expect(page.locator('.dash table')).toHaveCount(0);
  // Sections in queue order; every row sits in the section its waiting side says.
  const sections = await page.locator('[data-section]').evaluateAll(items => items.map(item => item.getAttribute('data-section')));
  expect(sections[0]).toBe('author');
  expect(sections.at(-1)).toBe('published');
  for (const [section, waits] of [['author', ['author']], ['agents', ['agent', 'ci']], ['rest', ['none']]] as const) {
    const got = await page.locator(`[data-section="${section}"] .q-row`).evaluateAll(items => items.map(item => item.getAttribute('data-waiting')));
    for (const w of got) expect(waits).toContain(w);
    if (got.length) await expect(page.locator(`[data-section="${section}"] .q-count`)).toHaveText(String(got.length));
  }
  await expect(page.getByRole('heading', { name: /の番/ })).toHaveCSS('color', 'rgb(48, 45, 40)');
  // Published is one folded line; opening it adds the row at the end and closing hides it again.
  const fold = page.getByRole('button', { name: /^公開済み 1件/ });
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await expect(stageRow(page, 'override-sample')).toHaveCount(0);
  const initiallyVisible = await rows.evaluateAll(items => items.map(item => item.getAttribute('data-slug')));
  await fold.click();
  await expect(fold).toHaveAttribute('aria-expanded', 'true');
  await expect(rows).toHaveCount(9);
  expect(await rows.evaluateAll(items => items.map(item => item.getAttribute('data-slug')))).toEqual([...initiallyVisible, 'override-sample']);
  await expect(stageRow(page, 'override-sample')).toContainText('公開済み');
  await expect(stageRow(page, 'override-sample')).toContainText('期限 2026-12-01');
  await fold.click();
  await expect(rows).toHaveCount(8);
  await fold.click();
  await page.reload();
  await expect(page.getByRole('button', { name: /^公開済み 1件/ })).toHaveAttribute('aria-expanded', 'false');
  await expect(rows).toHaveCount(8);
  // The stages the files say, for the three kinds of synthetic run and the rest.
  const meta = (slug: string) => stageRow(page, slug).locator('.q-meta');
  await expect(meta('writing-sample')).toContainText('執筆中');
  await expect(meta('deciding-sample')).toContainText('著者判断待ち');
  await expect(meta('deciding-sample')).toContainText('未決 3');
  await expect(meta('deciding-sample')).toContainText('期限 2026-12-05');
  await expect(meta('editing-sample')).toContainText('著者確定待ち');
  await expect(meta('placeholder-sample')).toContainText('未決 1');
  await expect(meta('confirmed-sample')).toContainText('PR不明');
  await expect(meta('pr-sample')).toContainText('ゲート/CI');
  await expect(stageRow(page, 'pr-sample').getByRole('link', { name: /PR #7 open/ })).toHaveAttribute('href', 'https://github.com/example/site/pull/7');
  // The author's turn is on top, and the title is the way in.
  await expect(rows.first()).toHaveAttribute('data-waiting', 'author');
  // No accent colour on the list: links are ink.
  expect(await stageRow(page, 'editing-sample').locator('a.open').evaluate(el => getComputedStyle(el).color)).toBe('rgb(48, 45, 40)');
  await page.waitForTimeout(500);
  expect(writes).toEqual([]);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(rows).toHaveCount(8);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  const foldBox = await page.getByRole('button', { name: /^公開済み/ }).boundingBox();
  expect(foldBox?.height ?? 0).toBeGreaterThanOrEqual(44);
  // Titles wrap on phones instead of being cut.
  expect(await rows.first().locator('.q-title').evaluate(el => getComputedStyle(el).whiteSpace)).toBe('normal');
  await mkdir(EVIDENCE, { recursive: true });
  await page.screenshot({ path: path.join(EVIDENCE, 'dashboard-390-after.png'), fullPage: false });
  await page.setViewportSize({ width: 820, height: 1180 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  await page.screenshot({ path: path.join(EVIDENCE, 'dashboard-820-after.png'), fullPage: false });
  await page.setViewportSize({ width: 320, height: 720 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
});

test('20b empty states: nothing for the author, all published, and no drafts at all', async ({ page }) => {
  await page.route('**/api/dashboard', async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.drafts = data.drafts.filter((draft: { waitingOn: string }) => draft.waitingOn !== 'author');
    await route.fulfill({ response, json: data });
  });
  await page.goto(origin);
  await expect(page.locator('[data-section="author"] .q-count')).toHaveText('0');
  await expect(page.locator('[data-section="author"]')).toContainText('いまはありません');

  await page.unroute('**/api/dashboard');
  await page.route('**/api/dashboard', async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.drafts = data.drafts.filter((draft: { stage: string }) => draft.stage === 'published');
    await route.fulfill({ response, json: data });
  });
  await page.reload();
  await expect(page.getByText('未公開の下書きはありません。')).toBeVisible();
  await expect(page.getByText(/に記事のフォルダがありません。/)).toHaveCount(0);
  await page.getByRole('button', { name: /^公開済み 1件/ }).click();
  await expect(page.locator('.q-row[data-slug]')).toHaveCount(1);

  await page.unroute('**/api/dashboard');
  await page.route('**/api/dashboard', async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.drafts = [];
    await route.fulfill({ response, json: data });
  });
  await page.reload();
  await expect(page.getByText(/に記事のフォルダがありません。/)).toBeVisible();
  await expect(page.getByText('未公開の下書きはありません。')).toHaveCount(0);
});

test('21 開く opens the run in the existing editor under /r/<key>/, and 一覧へ comes back', async ({ page }) => {
  await page.goto(origin);
  await page.setViewportSize({ width: 390, height: 844 });
  const editingTitle = stageRow(page, 'editing-sample').locator('a.open');
  await expect(editingTitle).toBeVisible();
  await editingTitle.click();
  await expect(page).toHaveURL(/\/r\/[A-Za-z0-9_-]+\/$/);
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await expect(page.locator('.ProseMirror')).toContainText('合成データ');
  await mkdir(EVIDENCE, { recursive: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('button', { name: '編集メニュー' })).toBeVisible();
  const menuBox = await page.getByRole('button', { name: '編集メニュー' }).boundingBox();
  expect(menuBox?.width ?? 0).toBeGreaterThanOrEqual(44); expect(menuBox?.height ?? 0).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  await page.screenshot({ path: path.join(EVIDENCE, 'editor-390-after.png'), fullPage: false });
  await page.getByRole('button', { name: '編集メニュー' }).click();
  await expect(page.getByRole('button', { name: '検索・置換' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'この範囲をレビュー' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: '編集メニュー' }).getByRole('button', { name: '直し終えた' })).toBeVisible();
  await page.getByRole('button', { name: '検索・置換' }).click();
  const searchSheet = page.getByRole('dialog', { name: '検索・置換' });
  await expect(searchSheet).toBeVisible();
  await expect(searchSheet).toHaveClass(/is-collapsed/);
  const searchNext = searchSheet.locator('.search-sheet-peek').getByRole('button', { name: '次へ' });
  await expect(searchNext).toBeDisabled();
  await searchSheet.locator('.search-sheet-peek').getByRole('button', { name: '検索・置換を展開' }).click();
  await expect(searchSheet).not.toHaveClass(/is-collapsed/);
  await searchSheet.getByLabel('検索語').fill('合成');
  await expect(searchNext).toBeEnabled();
  await searchNext.click();
  await searchSheet.locator('.search-sheet-peek').getByRole('button', { name: '閉じる' }).click();
  await expect(searchSheet).toHaveCount(0);
  await page.getByRole('button', { name: '編集メニュー' }).click();
  await page.getByRole('button', { name: '検索・置換' }).click();
  await page.keyboard.press('Escape');
  await expect(searchSheet).toHaveCount(0);
  await page.locator('.ProseMirror').evaluate(element => { element.style.minHeight = '1600px'; });
  await page.evaluate(() => window.scrollTo(0, 400));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(72);
  await expect(page.locator('.top')).toHaveClass(/is-hidden/);
  await page.evaluate(() => window.scrollTo(0, 200));
  await expect(page.locator('.top')).not.toHaveClass(/is-hidden/);
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(page.locator('.top')).not.toHaveClass(/is-hidden/);
  await page.setViewportSize({ width: 820, height: 1180 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  await page.screenshot({ path: path.join(EVIDENCE, 'editor-820-after.png'), fullPage: false });
  await page.setViewportSize({ width: 320, height: 720 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  // Opening a run reads only; the first request that writes is the person's own edit.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole('navigation', { name: 'Bragi' }).getByRole('link', { name: /^下書き/ }).click();
  await expect(page.getByRole('heading', { name: '下書き', exact: true })).toBeVisible();
  // An article with no editor run has nothing to open.
  await expect(stageRow(page, 'writing-sample').locator('a.open')).toHaveCount(0);
});

test('switching runs from the list displays and saves only the selected run', async ({ page }) => {
  const makeRun = async (slug: string, title: string, body: string) => {
    const dir = path.join(tmp, 'drafts', slug, 'editor-run');
    await mkdir(path.join(dir, '05_final', 'editor', 'shared-v1'), { recursive: true });
    await writeFile(path.join(dir, 'editor-targets.json'), JSON.stringify({ targets: [{ id: 'shared-v1', title, medium: 'Test', version: 'review', source: '05_final/article.md' }] }));
    await writeFile(path.join(dir, '05_final', 'article.md'), `${title} source\n`);
    const working = path.join(dir, '05_final', 'editor', 'shared-v1', 'nat-final.md');
    await writeFile(working, body);
    await writeFile(path.join(dir, '05_final', 'editor', 'shared-v1', 'nat-notes.json'), '[]\n');
    return working;
  };
  const aPath = await makeRun('run-a', 'Run A', 'RUN A ARTICLE ONLY\n');
  const bPath = await makeRun('run-b', 'Run B', 'RUN B ARTICLE ONLY\n');
  const sha = (value: Buffer) => createHash('sha256').update(value).digest('hex');
  const aBefore = await readFile(aPath);
  const bBefore = await readFile(bPath);

  await page.goto(origin);
  await expect(stageRow(page, 'run-a')).toBeVisible();
  await stageRow(page, 'run-a').locator('a.open').click();
  await expect(page.locator('.ProseMirror')).toContainText('RUN A ARTICLE ONLY');
  await page.getByRole('navigation', { name: 'Bragi' }).getByRole('link', { name: /^下書き/ }).click();
  await expect(page.getByRole('heading', { name: '下書き', exact: true })).toBeVisible();
  await expect(page.locator('.app')).toHaveCount(0);
  await stageRow(page, 'run-b').locator('a.open').click();
  await expect(page.locator('.ProseMirror')).toBeVisible();
  const displayedB = await page.locator('.ProseMirror').innerText();

  const saveResponse = page.waitForResponse(response => response.request().method() === 'PUT' && new URL(response.url()).pathname.endsWith('/api/drafts/shared-v1'));
  await page.locator('.ProseMirror p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' B EDITED');
  const response = await saveResponse;
  const aAfter = await readFile(aPath);
  const bAfter = await readFile(bPath);
  expect({
    displayedB: displayedB.includes('RUN B ARTICLE ONLY'),
    saveStatus: response.status(),
    aShaUnchanged: sha(aAfter) === sha(aBefore),
    bShaChanged: sha(bAfter) !== sha(bBefore),
    savedBContainsB: bAfter.toString().includes('RUN B ARTICLE ONLY'),
    savedBContainsEdit: bAfter.toString().includes('B EDITED'),
  }).toEqual({ displayedB: true, saveStatus: 200, aShaUnchanged: true, bShaChanged: true, savedBContainsB: true, savedBContainsEdit: true });
});

test('browser back from the list restores the prior editor run and its save target', async ({ page }) => {
  const makeRun = async (slug: string, title: string, body: string) => {
    const dir = path.join(tmp, 'drafts', slug, 'editor-run');
    await mkdir(path.join(dir, '05_final', 'editor', 'shared-v1'), { recursive: true });
    await writeFile(path.join(dir, 'editor-targets.json'), JSON.stringify({ targets: [{ id: 'shared-v1', title, medium: 'Test', version: 'review', source: '05_final/article.md' }] }));
    await writeFile(path.join(dir, '05_final', 'article.md'), `${title} source\n`);
    const working = path.join(dir, '05_final', 'editor', 'shared-v1', 'nat-final.md');
    await writeFile(working, body);
    await writeFile(path.join(dir, '05_final', 'editor', 'shared-v1', 'nat-notes.json'), '[]\n');
    return working;
  };
  const aPath = await makeRun('run-a', 'Run A', 'RUN A ARTICLE ONLY\n');
  const bPath = await makeRun('run-b', 'Run B', 'RUN B ARTICLE ONLY\n');
  const sha = (value: Buffer) => createHash('sha256').update(value).digest('hex');
  const aBefore = await readFile(aPath);
  const bBefore = await readFile(bPath);

  await page.goto(origin);
  await stageRow(page, 'run-a').locator('a.open').click();
  await expect(page.locator('.ProseMirror')).toContainText('RUN A ARTICLE ONLY');
  await page.getByRole('navigation', { name: 'Bragi' }).getByRole('link', { name: /^下書き/ }).click();
  await expect(page.getByRole('heading', { name: '下書き', exact: true })).toBeVisible();
  await stageRow(page, 'run-b').locator('a.open').click();
  await expect(page.locator('.ProseMirror')).toContainText('RUN B ARTICLE ONLY');
  await page.getByRole('navigation', { name: 'Bragi' }).getByRole('link', { name: /^下書き/ }).click();
  await expect(page.getByRole('heading', { name: '下書き', exact: true })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/r\/[A-Za-z0-9_-]+\/$/);
  await expect(page.locator('.ProseMirror')).toContainText('RUN B ARTICLE ONLY');

  const saveResponse = page.waitForResponse(response => response.request().method() === 'PUT' && new URL(response.url()).pathname.endsWith('/api/drafts/shared-v1'));
  await page.locator('.ProseMirror p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' B POPSTATE EDITED');
  const response = await saveResponse;
  const aAfter = await readFile(aPath);
  const bAfter = await readFile(bPath);
  expect({
    displayedB: await page.locator('.ProseMirror').innerText().then(text => text.includes('RUN B ARTICLE ONLY')),
    saveStatus: response.status(),
    aShaUnchanged: sha(aAfter) === sha(aBefore),
    bShaChanged: sha(bAfter) !== sha(bBefore),
    savedBContainsEdit: bAfter.toString().includes('B POPSTATE EDITED'),
  }).toEqual({ displayedB: true, saveStatus: 200, aShaUnchanged: true, bShaChanged: true, savedBContainsEdit: true });
});

const makeSharedRun = async (slug: string, title: string, body: string) => {
  const dir = path.join(tmp, 'drafts', slug, 'editor-run');
  await mkdir(path.join(dir, '05_final', 'editor', 'shared-v1'), { recursive: true });
  await writeFile(path.join(dir, 'editor-targets.json'), JSON.stringify({ targets: [{ id: 'shared-v1', title, medium: 'Test', version: 'review', source: '05_final/article.md' }] }));
  await writeFile(path.join(dir, '05_final', 'article.md'), `${title} source\n`);
  await writeFile(path.join(dir, '05_final', 'editor', 'shared-v1', 'nat-final.md'), body);
  await writeFile(path.join(dir, '05_final', 'editor', 'shared-v1', 'nat-notes.json'), '[]\n');
};

test('browser back with unsaved changes asks first and keeps the editor on cancel', async ({ page }) => {
  await makeSharedRun('run-a', 'Run A', 'RUN A ARTICLE ONLY\n');
  let releasePut: () => void = () => {};
  await page.route('**/api/drafts/shared-v1', route => route.request().method() === 'PUT' ? new Promise<void>(r => { releasePut = () => { void route.continue(); r(); }; }) : route.continue());
  await page.goto(origin);
  await stageRow(page, 'run-a').locator('a.open').click();
  await expect(page.locator('.ProseMirror')).toContainText('RUN A ARTICLE ONLY');
  await page.locator('.ProseMirror p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' 戻る前の未保存');
  const dialogs: string[] = [];
  page.once('dialog', d => { dialogs.push(d.message()); void d.dismiss(); });
  await page.goBack();
  await expect(page).toHaveURL(/\/r\/[A-Za-z0-9_-]+\/$/);
  await expect(page.locator('.ProseMirror')).toContainText('戻る前の未保存');
  expect(dialogs).toEqual(['未保存の変更があります。ページを移動しますか？']);
  page.once('dialog', d => void d.accept());
  await page.goBack();
  await expect(page.getByRole('heading', { name: '下書き', exact: true })).toBeVisible();
  releasePut();
});

test('a finish still in flight after switching runs is sent to the run it started in', async ({ page }) => {
  await makeSharedRun('run-a', 'Run A', 'RUN A ARTICLE ONLY\n');
  await makeSharedRun('run-b', 'Run B', 'RUN B ARTICLE ONLY\n');
  let releasePut: () => void = () => {};
  let held = false;
  await page.route('**/api/drafts/shared-v1', route => {
    if (route.request().method() !== 'PUT' || held) return route.continue();
    held = true;
    return new Promise<void>(r => { releasePut = () => { void route.continue(); r(); }; });
  });
  const finishes: string[] = [];
  page.on('request', req => { if (req.method() === 'POST' && req.url().endsWith('/finish')) finishes.push(new URL(req.url()).pathname); });
  await page.goto(origin);
  const aHref = await stageRow(page, 'run-a').locator('a.open').getAttribute('href');
  await stageRow(page, 'run-a').locator('a.open').click();
  await expect(page.locator('.ProseMirror')).toContainText('RUN A ARTICLE ONLY');
  await page.locator('.ProseMirror p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' A');
  await page.getByRole('button', { name: '直し終えた' }).click();
  await expect.poll(() => held).toBe(true);
  page.once('dialog', d => void d.accept());
  await page.getByRole('navigation', { name: 'Bragi' }).getByRole('link', { name: /^下書き/ }).click();
  await stageRow(page, 'run-b').locator('a.open').click();
  await expect(page.locator('.ProseMirror')).toContainText('RUN B ARTICLE ONLY');
  releasePut();
  await expect.poll(() => finishes.length).toBe(1);
  expect(finishes[0]).toBe(`${aHref!.replace(/\/$/, '')}/api/drafts/shared-v1/finish`);
});

test('cancelling a browser forward keeps the history as it was', async ({ page }) => {
  await makeSharedRun('run-a', 'Run A', 'RUN A ARTICLE ONLY\n');
  await page.route('**/api/drafts/shared-v1', route => route.request().method() === 'PUT' ? new Promise<void>(() => {}) : route.continue());
  await page.goto(origin);
  await stageRow(page, 'run-a').locator('a.open').click();
  await expect(page.locator('.ProseMirror')).toContainText('RUN A ARTICLE ONLY');
  await page.getByRole('navigation', { name: 'Bragi' }).getByRole('link', { name: /^下書き/ }).click();
  await expect(page.getByRole('heading', { name: '下書き', exact: true })).toBeVisible();
  await page.goBack();
  await expect(page.locator('.ProseMirror')).toContainText('RUN A ARTICLE ONLY');
  await page.locator('.ProseMirror p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' 進む前の未保存');
  const lengthBefore = await page.evaluate(() => history.length);
  page.once('dialog', d => void d.dismiss());
  await page.evaluate(() => history.forward());
  await expect(page).toHaveURL(/\/r\/[A-Za-z0-9_-]+\/$/);
  await expect(page.locator('.ProseMirror')).toContainText('進む前の未保存');
  expect(await page.evaluate(() => history.length)).toBe(lengthBefore);
});

test('a failed mode check after leaving a directly opened editor still lets back return to it', async ({ page }) => {
  await page.goto(origin);
  const href = await stageRow(page, 'editing-sample').locator('a.open').getAttribute('href');
  await page.goto(`${origin}${href}`);
  await expect(page.locator('.ProseMirror')).toContainText('合成データ');
  let failed = false;
  await page.route('**/api/mode', route => { if (failed) return route.continue(); failed = true; return route.abort(); });
  await page.getByRole('navigation', { name: 'Bragi' }).getByRole('link', { name: /^下書き/ }).click();
  await expect(page.getByRole('heading', { name: '下書き', exact: true })).toBeVisible();
  // The failed check must really have happened on the way to the list.
  expect(failed).toBe(true);
  await page.goBack();
  await expect(page.locator('.ProseMirror')).toContainText('合成データ');
  await expect(page.getByRole('navigation', { name: 'Bragi' }).getByRole('link', { name: /^下書き/ })).toBeVisible();
});

test('direct editor URL returns to the list when clicking 一覧へ', async ({ page }) => {
  await page.goto(origin);
  const href = await stageRow(page, 'editing-sample').locator('a.open').getAttribute('href');
  expect(href).toMatch(/^\/r\/[A-Za-z0-9_-]+\/$/);
  await page.goto(`${origin}${href}`);
  await expect(page.locator('.ProseMirror')).toContainText('合成データ');
  // The list was never opened, yet the tab still shows how many drafts there are.
  await expect(page.getByRole('navigation', { name: 'Bragi' }).getByRole('link', { name: /^下書き/ }).locator('.shell-count')).toHaveText(/^\d+$/);
  await page.getByRole('navigation', { name: 'Bragi' }).getByRole('link', { name: /^下書き/ }).click();
  await expect(page.getByRole('heading', { name: '下書き', exact: true })).toBeVisible();
});

test('22 --run alone still opens the editor at /', async ({ page }) => {
  await new Promise(r => server.close(r));
  server = await createEditorServer({ run: path.resolve('test/fixtures/run'), port: 0 });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Bragi' }).getByRole('link', { name: /^下書き/ })).toHaveCount(0);
});

test('shell: one tab frame with counts; two tabs and Settings in one top bar on wide screens, two rows on phones with no fixed bar; the editor has one header row with the primary', async ({ page }) => {
  const { createDecision } = await import('@wle/core');
  const led = await mkdtemp(path.join(os.tmpdir(), 'wle-shell-e2e-'));
  await createDecision(led, { id: 'D-2026-11-16-syn-shell', scope: 'medium', medium: '合成の媒体', kind: 'fact-policy', status: 'active', decided_by: '著者', decided_at: '2026-11-16', source: 'synthetic#Q09', body: '合成：シェル確認用の判断。' });
  await new Promise(r => server.close(r));
  server = await createEditorServer({ draftsRoot: path.join(tmp, 'drafts'), port: 0, github: fakeGithub, taskNotesDir: null, ledgerDir: led });
  origin = `http://127.0.0.1:${server.address().port}`;
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(origin);
    const tabs = page.getByRole('navigation', { name: 'Bragi' });
    await expect(tabs.getByRole('link', { name: /^下書き/ })).toHaveAttribute('aria-current', 'page');
    await expect(tabs.getByRole('link', { name: /^判断/ })).toContainText('1');
    const top = await tabs.boundingBox();
    expect(top?.y).toBe(0);
    expect(top?.height).toBe(56);
    const settings = tabs.getByRole('link', { name: '設定' });
    expect(Math.round(((await settings.boundingBox())?.x ?? 0) + ((await settings.boundingBox())?.width ?? 0))).toBeGreaterThanOrEqual(1440 - 140 - 2);
    await tabs.getByRole('link', { name: /^判断/ }).click();
    await expect(page.getByRole('heading', { name: '判断台帳' })).toBeVisible();
    await expect(tabs.getByRole('link', { name: /^判断/ })).toHaveAttribute('aria-current', 'page');
    await page.setViewportSize({ width: 390, height: 844 });
    // Phones: the bar stays at the top in two rows (name and Settings, then two equal tabs); nothing is fixed to the bottom.
    const phone = await tabs.boundingBox();
    expect(phone?.y).toBe(0);
    expect(Math.round(phone?.height ?? 0)).toBe(97);
    const [one, two] = [await tabs.getByRole('link', { name: /^下書き/ }).boundingBox(), await tabs.getByRole('link', { name: /^判断/ }).boundingBox()];
    expect(Math.abs((one?.width ?? 0) - (two?.width ?? 1))).toBeLessThanOrEqual(1);
    expect(one?.y).toBe(two?.y);
    expect(await tabs.evaluate(el => getComputedStyle(el).position)).not.toBe('fixed');
    expect(await page.evaluate(() => [...document.querySelectorAll('body *')].filter(el => getComputedStyle(el).position === 'fixed' && el.getBoundingClientRect().bottom >= innerHeight - 1).length)).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
    await tabs.getByRole('link', { name: /^下書き/ }).click();
    await page.setViewportSize({ width: 1440, height: 900 });
    await stageRow(page, 'editing-sample').locator('a.open').click();
    await expect(page.locator('.ProseMirror')).toContainText('合成データ');
    // One header row: title, medium, save state, ⋯ and the primary, all on a single line.
    const header = page.locator('header.top');
    const box = await header.boundingBox();
    expect(box?.height).toBeLessThanOrEqual(61);
    const primary = header.locator('.finish-primary');
    await expect(primary).toBeVisible();
    expect(await primary.evaluate(el => getComputedStyle(el).backgroundColor)).toBe('rgb(163, 68, 50)');
    await expect(page.getByRole('button', { name: '直し終えた' })).toHaveCount(1);
    await page.getByRole('button', { name: '編集メニュー' }).click();
    const menu = page.getByRole('navigation', { name: '編集メニュー' });
    await expect(menu.getByRole('button', { name: '別の版を開く' })).toBeVisible();
    await expect(menu.getByRole('button', { name: '検索・置換', exact: true })).toBeVisible();
    await expect(menu.getByRole('button', { name: '直し終えた' })).toBeHidden();
    // D-5: the version sits on top of the menu under a small 版 label.
    await expect(menu.locator('.menu-version small')).toHaveText('版');
    expect((await menu.boundingBox())?.width).toBe(340);
    // Phones: the editor hides the tab bar and the primary moves into the menu.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(tabs).toBeHidden();
    await expect(primary).toBeHidden();
    await expect(menu.getByRole('button', { name: '直し終えた' })).toBeVisible();
    // After 直し終えた every finish button is gone or disabled, including the one under the text.
    await menu.getByRole('button', { name: '直し終えた' }).click();
    await expect(page.getByRole('heading', { name: '直し終えました' })).toBeVisible();
    await expect(page.locator('.actions button')).toHaveCount(0);
    await page.getByRole('button', { name: '編集メニュー' }).click();
    await expect(menu.getByRole('button', { name: '直し終えた' })).toBeDisabled();
    // The text is gone after finishing, so the tools that act on it are off too.
    await expect(menu.getByRole('button', { name: '検索・置換', exact: true })).toBeDisabled();
    await expect(menu.getByRole('button', { name: 'この範囲をレビュー' })).toBeDisabled();
    await menu.getByRole('link', { name: '一覧へ' }).click();
    await expect(page.getByRole('heading', { name: '下書き', exact: true })).toBeVisible();
  } finally {
    await rm(led, { recursive: true, force: true });
  }
});

const stageRow = (page: import('@playwright/test').Page, slug: string) => page.locator(`[data-slug="${slug}"]`);

test('23 判断台帳: the list shows the decisions, 取り消す asks first, and retiring keeps the file and marks it', async ({ page }) => {
  const { createDecision } = await import('@wle/core');
  const led = await mkdtemp(path.join(os.tmpdir(), 'wle-led-e2e-'));
  const base = { scope: 'medium' as const, medium: '合成の媒体', kind: 'fact-policy' as const, status: 'active' as const, decided_by: '著者', decided_at: '2026-11-16', source: 'synthetic#Q02' };
  await createDecision(led, { ...base, id: 'D-2026-11-16-syn-q02', body: '合成：確認表にない心情は書かない。\n\n**なぜ**：合成の理由。<img src=x onerror="window.__xss=1"> `code`' });
  await createDecision(led, { ...base, id: 'D-2026-11-16-syn-q03', scope: 'draft', medium: null, draft: 'writing-sample', kind: 'fact', body: '合成：この記事だけの判断。' });
  await new Promise(r => server.close(r));
  server = await createEditorServer({ draftsRoot: path.join(tmp, 'drafts'), port: 0, github: fakeGithub, taskNotesDir: null, ledgerDir: led });
  origin = `http://127.0.0.1:${server.address().port}`;
  try {
    await page.setViewportSize({ width: 1100, height: 700 });
    await page.goto(origin);
    await page.getByRole('link', { name: /^判断/ }).click();
    await expect(page.getByRole('heading', { name: '判断台帳' })).toBeVisible();
    const row = (id: string) => page.locator(`tr[data-id="${id}"]`);
    await expect(page.locator('tbody tr')).toHaveCount(2);
    // The body is shown as Markdown: bold is bold, markers are gone, and HTML in a file stays text.
    await expect(row('D-2026-11-16-syn-q02').locator('strong')).toHaveText('なぜ');
    await expect(row('D-2026-11-16-syn-q02').locator('.ledger-body')).not.toContainText('**');
    await expect(row('D-2026-11-16-syn-q02').locator('.ledger-body img')).toHaveCount(0);
    await expect(row('D-2026-11-16-syn-q02').locator('.ledger-body')).toContainText('<img src=x');
    expect(await page.evaluate(() => (window as any).__xss)).toBeUndefined();
    // The date stays on one line; 範囲 is one line too (媒体・合成の媒体).
    expect(await row('D-2026-11-16-syn-q02').locator('td').nth(3).evaluate(e => getComputedStyle(e).whiteSpace)).toBe('nowrap');
    await expect(row('D-2026-11-16-syn-q02').locator('.cell-scope')).toHaveText('媒体・合成の媒体');
    await expect(row('D-2026-11-16-syn-q03').locator('.cell-scope')).toHaveText('記事・writing-sample');
    // 出どころ is shortened to the file name and the Q number; the full text stays in the tooltip.
    await expect(row('D-2026-11-16-syn-q02').locator('.ledger-source')).toHaveAttribute('title', 'synthetic#Q02');
    await expect(row('D-2026-11-16-syn-q02').locator('.ledger-source small')).toHaveText('Q02');
    // D-10a/b: 取り消す sits behind the row's ⋯ and asks in a dialog; やめる has the focus first.
    await expect(row('D-2026-11-16-syn-q02').getByRole('button', { name: '取り消す' })).toHaveCount(0);
    await row('D-2026-11-16-syn-q02').getByRole('button', { name: 'この判断の操作' }).click();
    await page.getByRole('menuitem', { name: '取り消す…' }).click();
    const dialog = page.getByRole('dialog', { name: 'この判断を取り消しますか' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'やめる' })).toBeFocused();
    expect(await dialog.getByRole('button', { name: '取り消す' }).evaluate(e => getComputedStyle(e).backgroundColor)).toBe('rgb(179, 38, 30)');
    // Dismissing the confirmation changes nothing.
    await dialog.getByRole('button', { name: 'やめる' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('tbody tr')).toHaveCount(2);
    expect(await readFile(path.join(led, 'D-2026-11-16-syn-q02.md'), 'utf8')).toContain('status: active');
    await row('D-2026-11-16-syn-q02').getByRole('button', { name: 'この判断の操作' }).click();
    await page.getByRole('menuitem', { name: '取り消す…' }).click();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    // A click inside the dialog's own padding does not cancel it; only the backdrop does.
    await row('D-2026-11-16-syn-q02').getByRole('button', { name: 'この判断の操作' }).click();
    await page.getByRole('menuitem', { name: '取り消す…' }).click();
    const box = (await dialog.boundingBox())!;
    await page.mouse.click(box.x + 6, box.y + 6);
    await expect(dialog).toBeVisible();
    await page.mouse.click(4, 4);
    await expect(dialog).toHaveCount(0);
    // A network failure says so instead of closing silently, and the decision stays active.
    await page.route('**/api/ledger/retire', r => r.abort());
    await row('D-2026-11-16-syn-q02').getByRole('button', { name: 'この判断の操作' }).click();
    await page.getByRole('menuitem', { name: '取り消す…' }).click();
    await dialog.getByRole('button', { name: '取り消す' }).click();
    await expect(page.getByRole('alert')).toContainText('取り消せませんでした');
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('tbody tr')).toHaveCount(2);
    await page.unroute('**/api/ledger/retire');
    await row('D-2026-11-16-syn-q02').getByRole('button', { name: 'この判断の操作' }).click();
    await page.getByRole('menuitem', { name: '取り消す…' }).click();
    await dialog.getByRole('button', { name: '取り消す' }).click();
    await expect(page.locator('tbody tr')).toHaveCount(1);
    await page.getByLabel('取り消し済みも表示').check();
    await expect(row('D-2026-11-16-syn-q02')).toContainText('取り消し済み');
    expect(await readFile(path.join(led, 'D-2026-11-16-syn-q02.md'), 'utf8')).toContain('status: retired');
    // D-11: phones stack each decision instead of hiding the table.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(row('D-2026-11-16-syn-q03').locator('.ledger-body')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
    await page.setViewportSize({ width: 1100, height: 700 });
    await mkdir(EVIDENCE, { recursive: true });
    await page.screenshot({ path: path.join(EVIDENCE, 'ledger-synthetic.png') });
  } finally { await rm(led, { recursive: true, force: true }); }
});

test('24 判断の候補: the list shows the pending candidates as a band, 採る asks first and writes one ledger decision, 見送る keeps the file as rejected', async ({ page }) => {
  const { proposeDecision } = await import('@wle/core');
  const base = await mkdtemp(path.join(os.tmpdir(), 'wle-prop-e2e-'));
  const led = path.join(base, 'ledger'), prop = path.join(base, 'proposals');
  const mk = (slug: string, body: string, over = {}) => proposeDecision(prop, led, { slug, proposed_by: 'e2e-agent', draft: 'writing-sample', kind: 'fact', source: 'synthetic#Q01', body, ...over }, '2026-11-21');
  await mk('adopt-me', '合成：確認表にない心情は書かない。\n\n**なぜ**：合成の理由。<img src=x onerror="window.__xss=1"> `code`');
  await mk('reject-me', '合成：見送る候補。', { scope: 'medium', draft: null, medium: '合成の媒体', kind: 'phrasing' });
  await new Promise(r => server.close(r));
  server = await createEditorServer({ draftsRoot: path.join(tmp, 'drafts'), port: 0, github: fakeGithub, taskNotesDir: null, ledgerDir: led });
  origin = `http://127.0.0.1:${server.address().port}`;
  try {
    await page.setViewportSize({ width: 1100, height: 700 });
    await page.goto(origin);
    // The old Proposals tab is gone: the nav is two tabs and Settings.
    await expect(page.locator('.shell-tabs a')).toHaveCount(3);
    await expect(page.getByRole('link', { name: '判断の候補' })).toHaveCount(0);
    const row = (id: string) => page.locator(`li.cand-row[data-id="${id}"]`);

    // The Judgments tab shows the same queue in full: the whole text (escaped, never HTML), the scope and where it came from.
    await page.getByRole('link', { name: /^判断/ }).click();
    await expect(page.getByRole('heading', { name: '判断台帳' })).toBeVisible();
    await expect(page.locator('.cand-section li.cand-row')).toHaveCount(2);
    await expect(page.locator('tbody tr')).toHaveCount(0);
    await expect(row('P-2026-11-21-adopt-me').locator('strong')).toHaveText('なぜ');
    await expect(row('P-2026-11-21-adopt-me').locator('.cand-statement img')).toHaveCount(0);
    await expect(row('P-2026-11-21-adopt-me').locator('.cand-statement')).toContainText('<img src=x');
    expect(await page.evaluate(() => (window as any).__xss)).toBeUndefined();
    await expect(row('P-2026-11-21-adopt-me')).toContainText('記事');
    await expect(row('P-2026-11-21-reject-me')).toContainText('媒体');

    // The Drafts list holds the band: the statement only, where it came from by the article's title, no raw path.
    await page.getByRole('link', { name: /^下書き/ }).click();
    await expect(page.getByRole('heading', { name: '下書き', exact: true })).toBeVisible();
    const band = page.locator('.cand-banner');
    await expect(band.getByRole('heading')).toHaveText('この直しから見えた判断が 2 件、あなたの採否を待っています');
    await expect(band).toContainText('台帳に入るのは、あなたが採ったものだけです');
    await expect(band.locator('li.cand-row')).toHaveCount(2);
    await expect(row('P-2026-11-21-adopt-me').locator('.cand-statement')).toHaveText('合成：確認表にない心情は書かない。');
    await expect(row('P-2026-11-21-adopt-me').locator('.cand-from')).toHaveText(/^「.+」の直しから$/);
    await expect(row('P-2026-11-21-reject-me').locator('.cand-from')).toHaveText('syntheticから');
    await expect(band).not.toContainText('Q01');
    expect(await band.evaluate(e => getComputedStyle(e).backgroundColor)).toBe(await page.evaluate(() => { const probe = document.createElement('i'); probe.style.background = 'var(--paper-hover)'; document.body.append(probe); const c = getComputedStyle(probe).backgroundColor; probe.remove(); return c; }));
    expect(await row('P-2026-11-21-adopt-me').getByRole('button', { name: '採る' }).evaluate(e => e.getBoundingClientRect().height)).toBeGreaterThanOrEqual(40);
    // D-12: no red on the page; 見送る is plain text (no border, no fill).
    expect(await row('P-2026-11-21-reject-me').getByRole('button', { name: '見送る' }).evaluate(e => [getComputedStyle(e).borderTopColor, getComputedStyle(e).backgroundColor])).toEqual(['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)']);
    await mkdir(EVIDENCE, { recursive: true });
    await page.screenshot({ path: path.join(EVIDENCE, 'proposals-synthetic.png') });
    // Dismissing the confirmation changes nothing.
    await row('P-2026-11-21-adopt-me').getByRole('button', { name: '採る' }).click();
    await page.getByRole('dialog', { name: 'この候補を台帳に入れますか' }).getByRole('button', { name: 'やめる' }).click();
    await expect(band.locator('li.cand-row')).toHaveCount(2);
    await expect(readdir(led).catch(() => [])).resolves.toEqual([]);
    // Adopting writes one decision and leaves the proposal as adopted.
    await row('P-2026-11-21-adopt-me').getByRole('button', { name: '採る' }).click();
    await page.getByRole('dialog', { name: 'この候補を台帳に入れますか' }).getByRole('button', { name: '採る' }).click();
    // D-19: the handled row stays where it was, faded, with the result in place of its buttons.
    await expect(band.locator('li.cand-row')).toHaveCount(2);
    await expect(row('P-2026-11-21-adopt-me')).toHaveClass(/is-just-resolved/);
    await expect(row('P-2026-11-21-adopt-me').getByRole('status')).toHaveText('採りました');
    await expect(row('P-2026-11-21-adopt-me').getByRole('button')).toHaveCount(0);
    await expect(band.getByRole('heading')).toHaveText('この直しから見えた判断が 1 件、あなたの採否を待っています');
    // The Judgments tab count follows without a reload.
    await expect(page.getByRole('link', { name: /^判断/ }).locator('.shell-count')).toHaveText('1');
    expect((await readdir(led)).length).toBe(1);
    expect(await readFile(path.join(led, (await readdir(led))[0]), 'utf8')).toContain('decided_by: 著者');
    expect(await readFile(path.join(prop, 'P-2026-11-21-adopt-me.md'), 'utf8')).toContain('status: adopted');
    // Passing on keeps the file and writes nothing to the ledger. If the refresh after it fails, the row still
    // shows the result (no live buttons on a decided row) and the failed refresh is said out loud.
    await page.route('**/api/proposals', r => r.abort('internetdisconnected'));
    await row('P-2026-11-21-reject-me').getByRole('button', { name: '見送る' }).click();
    await page.getByRole('dialog', { name: 'この候補を見送りますか' }).getByRole('button', { name: '見送る' }).click();
    await expect(page.getByRole('alert')).toContainText('最新の判断の候補を読めませんでした');
    await expect(row('P-2026-11-21-reject-me').getByRole('button')).toHaveCount(0);
    await page.unroute('**/api/proposals');
    await page.getByRole('alert').getByRole('button', { name: 'もう一度読む' }).click();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(row('P-2026-11-21-reject-me').getByRole('status')).toHaveText('見送りました');
    await expect(band.locator('li.cand-row')).toHaveCount(2);
    expect((await readdir(led)).length).toBe(1);
    expect(await readFile(path.join(prop, 'P-2026-11-21-reject-me.md'), 'utf8')).toContain('status: rejected');
    // Coming back later, nothing is waiting: the band is gone from the list and the queue from the Judgments tab.
    await page.getByRole('link', { name: /^判断/ }).click();
    await expect(page.getByRole('heading', { name: '判断台帳' })).toBeVisible();
    await expect(page.locator('tbody tr')).toHaveCount(1);
    await expect(page.locator('.cand')).toHaveCount(0);
    await page.getByRole('link', { name: /^下書き/ }).click();
    await expect(page.getByRole('heading', { name: '下書き', exact: true })).toBeVisible();
    await expect(page.locator('.cand')).toHaveCount(0);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('25 片付け: a row is put away and comes back; published can be put away at once; the files only gain a flag', async ({ page }) => {
  const drafts = path.join(tmp, 'drafts');
  const override = path.join(drafts, 'writing-sample', 'status.override.json');
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(origin);
  const row = stageRow(page, 'writing-sample');
  const action = row.getByRole('button', { name: /を片付ける$/ });
  await expect(action).toHaveCSS('opacity', '0');
  await row.hover();
  await expect(action).toHaveCSS('opacity', '1');
  await page.screenshot({ path: path.join(EVIDENCE, '25-archive-hover.png') });
  await action.click();
  await expect(page.getByRole('status').filter({ hasText: 'を片付けました' })).toBeVisible();
  await expect(row).toHaveCount(0);
  expect(JSON.parse(await readFile(override, 'utf8'))).toEqual({ archived: true });
  const fold = page.getByRole('button', { name: /^片付けたもの 1件/ });
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await page.screenshot({ path: path.join(EVIDENCE, '25-archive-notice.png') });

  await page.getByRole('button', { name: '元に戻す' }).click();
  await expect(row).toHaveCount(1);
  await expect(fold).toHaveCount(0);
  await expect(readFile(override, 'utf8')).rejects.toThrow();

  await page.getByRole('button', { name: /^公開済み 1件/ }).click();
  await page.getByRole('button', { name: '公開済みをまとめて片付ける' }).click();
  await expect(page.getByRole('button', { name: /^公開済み/ })).toHaveCount(0);
  await fold.click();
  const away = stageRow(page, 'override-sample');
  await expect(away).toHaveCount(1);
  expect(JSON.parse(await readFile(path.join(drafts, 'override-sample', 'status.override.json'), 'utf8')).archived).toBe(true);
  await page.screenshot({ path: path.join(EVIDENCE, '25-archived-open.png') });

  // A reload reads the flag back from the files.
  await page.reload();
  await expect(page.getByRole('button', { name: /^片付けたもの 1件/ })).toBeVisible();
  await page.getByRole('button', { name: /^片付けたもの 1件/ }).click();
  await away.hover();
  await away.getByRole('button', { name: /を一覧に戻す$/ }).click();
  await expect(page.getByRole('button', { name: /^公開済み 1件/ })).toBeVisible();
  expect(JSON.parse(await readFile(path.join(drafts, 'override-sample', 'status.override.json'), 'utf8')).archived).toBeUndefined();
});

test('25b 片付け on a phone: the action is always visible and 44px tall', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  try {
    await page.goto(origin);
    const action = stageRow(page, 'writing-sample').getByRole('button', { name: /を片付ける$/ });
    await expect(action).toHaveCSS('opacity', '1');
    const box = await action.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: path.join(EVIDENCE, '25b-archive-phone.png') });
  } finally { await context.close(); }
});

test('26 D-13/D-14: loading says so after a moment; a failed read explains offline vs server and 「もう一度読む」 recovers', async ({ page }) => {
  const led = await mkdtemp(path.join(os.tmpdir(), 'wle-load-ledger-'));
  await new Promise(r => server.close(r));
  server = await createEditorServer({ draftsRoot: path.join(tmp, 'drafts'), port: 0, github: fakeGithub, taskNotesDir: null, ledgerDir: led });
  origin = `http://127.0.0.1:${server.address().port}`;
  await page.setViewportSize({ width: 1280, height: 800 });
  let hold: (() => void) | null = null;
  await page.route('**/api/dashboard', async route => { await new Promise<void>(r => { hold = r; }); await route.continue(); });
  await page.goto(origin);
  await expect(page.getByRole('heading', { name: '下書き', exact: true })).toBeVisible();
  await expect(page.getByRole('status')).toHaveText('読み込み中…');
  hold!();
  await expect(page.locator('.q-row').first()).toBeVisible();
  await page.unroute('**/api/dashboard');
  // #/proposals is the old address of the candidates: it opens the Judgments tab, whose queue reads /api/proposals.
  for (const [hash, what, api, heading] of [['', '一覧', '/api/dashboard', '下書き'], ['#/ledger', '判断台帳', '/api/ledger', '判断台帳'], ['#/proposals', '判断の候補', '/api/proposals', '判断台帳']] as const) {
    let mode: 'offline' | 'server' | 'garbage' | 'ok' = 'offline';
    await page.route(`**${api}`, route => mode === 'offline' ? route.abort('internetdisconnected') : mode === 'garbage' ? route.fulfill({ status: 200, contentType: 'text/html', body: '<html>login</html>' }) : mode === 'server' ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"boom"}' }) : route.continue());
    // A fresh page each time: #/ledger and #/proposals are one page, which would otherwise keep what it had already read.
    await page.goto('about:blank');
    await page.goto(origin + '/' + hash);
    const alert = page.getByRole('alert');
    await expect(alert.getByRole('heading', { name: `${what}を読めませんでした` })).toBeVisible();
    await expect(alert).toContainText('通信できません。');
    await expect(alert.locator('details')).not.toHaveAttribute('open', '');
    mode = 'server';
    await alert.getByRole('button', { name: 'もう一度読む' }).click();
    await expect(alert).toContainText('サーバーでエラーが起きました。');
    await alert.getByText('詳細').click();
    await expect(alert.locator('pre')).toContainText('500 boom');
    // A 200 that is not the expected JSON (a proxy or login page) is a server failure, not a crash.
    mode = 'garbage' as any;
    await alert.getByRole('button', { name: 'もう一度読む' }).click();
    await expect(alert).toContainText('サーバーでエラーが起きました。');
    await expect(alert.locator('pre')).toContainText('想定と違う応答');
    mode = 'ok';
    await alert.getByRole('button', { name: 'もう一度読む' }).click();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
    await page.unroute(`**${api}`);
  }
  await rm(led, { recursive: true, force: true });
});
