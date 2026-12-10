// Wave 1 of the /impeccable pass on the editor: the masthead on phones and wide screens, the finish preflight, loading and
// load failure, ⌘S, margin notes, the ⋯ menu, the save-conflict notice, dialog focus, and the page's landmarks.
// Screenshots are written only when BRAGI_EVIDENCE_DIR is set.
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error a plain .mjs module without types
import { createEditorServer } from '../../server.mjs';

const EVIDENCE = process.env.BRAGI_EVIDENCE_DIR;
const fixture = path.resolve('test/fixtures/run');
const LONG_TITLE = 'AIペルソナと書き手の判断を分けて残すための編集ノート';
const ARTICLE = '# 朝の散歩\n\n最初の段落です。川辺へ出る前の静かな道を歩きます。\n\n## 橋の下\n\n二つ目の段落です。【ここに体験談】を入れる。\n\n### 帰り道\n\n三つ目の段落です。\n';

let server: any, tmp = '', run = '', port = 0;
const contexts: BrowserContext[] = [];

test.beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-wave1-'));
  run = path.join(tmp, 'run');
  await cp(fixture, run, { recursive: true });
  await writeFile(path.join(run, '05_final', 'walk.md'), ARTICLE);
  await writeFile(path.join(run, '05_final', 'walk2.md'), ARTICLE.replace('朝の散歩', '夜の散歩'));
  await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify({ targets: [
    { id: 'walk', title: LONG_TITLE, medium: 'Zenn', version: 'draft', source: '05_final/walk.md' },
    { id: 'walk2', title: '夜の散歩', medium: 'Zenn', version: 'second', source: '05_final/walk2.md' },
  ] }));
  server = await createEditorServer({ run, port: 0 });
  port = server.address().port;
});

test.afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.close();
  if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  server = undefined;
  await rm(tmp, { recursive: true, force: true });
});

async function open(browser: Browser, viewport = { width: 1440, height: 900 }, colorScheme: 'light' | 'dark' = 'light', options: { isMobile?: boolean; hasTouch?: boolean } = {}): Promise<Page> {
  const context = await browser.newContext({ viewport, colorScheme, ...options });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  return page;
}

async function edit(page: Page, text = '追記') {
  await page.locator('.ProseMirror p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(text);
  await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 5000 });
}

async function shoot(page: Page, name: string) {
  if (!EVIDENCE) return;
  await mkdir(EVIDENCE, { recursive: true });
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(EVIDENCE, `${name}.png`) });
}

type Box = { name: string; x: number; y: number; w: number; h: number };
const mastheadBoxes = (page: Page) => page.evaluate(() => {
  const pick = ['.masthead-brand', '.masthead-back', '.doc-title', '.diff-legend-trigger', '.save-state', '.judgments-chip', '.mobile-menu-trigger', '.finish-primary'];
  return pick.flatMap(selector => [...document.querySelectorAll<HTMLElement>(`header.top ${selector}`)].filter(el => el.getClientRects().length).map(el => {
    const r = el.getBoundingClientRect();
    return { name: selector, x: r.x, y: r.y, w: r.width, h: r.height };
  }));
});
const overlaps = (a: Box, b: Box) => a.x < b.x + b.w - 0.5 && b.x < a.x + a.w - 0.5 && a.y < b.y + b.h - 0.5 && b.y < a.y + a.h - 0.5;

for (const width of [390, 320]) {
  test(`F1/B4 phone ${width}: four controls in the bar, status on its own row, nothing overlaps, every target 44px`, async ({ browser }) => {
    const page = await open(browser, { width, height: 844 }, 'light', { isMobile: true, hasTouch: true });
    await edit(page);
    await page.locator('.ProseMirror').blur();
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(page.locator('header.top')).not.toHaveClass(/is-hidden/);
    await page.waitForTimeout(250);
    const boxes = await mastheadBoxes(page);
    const names = boxes.map(b => b.name);
    expect(names).toEqual(expect.arrayContaining(['.doc-title', '.diff-legend-trigger', '.save-state', '.mobile-menu-trigger', '.finish-primary']));
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) expect(overlaps(boxes[i], boxes[j]), `${boxes[i].name} overlaps ${boxes[j].name}`).toBe(false);
    for (const box of boxes) expect(box.x + box.w, `${box.name} stays on screen`).toBeLessThanOrEqual(width + 0.5);
    const at = (name: string) => boxes.find(b => b.name === name)!;
    expect(at('.doc-title').w).toBeGreaterThanOrEqual(80);
    // The bar's row holds the title, the menu and the primary; the status (save state, change count) sits under it.
    const barBottom = at('.doc-title').y + at('.doc-title').h;
    expect(at('.save-state').y).toBeGreaterThanOrEqual(barBottom - 1);
    expect(at('.diff-legend-trigger').y).toBeGreaterThanOrEqual(barBottom - 1);
    for (const name of ['.mobile-menu-trigger', '.finish-primary']) { expect(at(name).h).toBeGreaterThanOrEqual(44); expect(at(name).w).toBeGreaterThanOrEqual(44); }
    const way = boxes.find(b => b.name === '.masthead-back' || b.name === '.masthead-brand');
    if (way) { expect(way.w).toBeGreaterThanOrEqual(44); expect(way.h).toBeGreaterThanOrEqual(44); }
    // The change count is slim to the eye but its pressable box is 44px tall.
    const hit = await page.locator('.diff-legend-trigger').evaluate(el => {
      const r = el.getBoundingClientRect(), x = r.x + r.width / 2;
      return [r.top - 7, r.bottom + 7].map(y => el.contains(document.elementFromPoint(x, y)));
    });
    expect(hit).toEqual([true, true]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    // 直し終えた is in one place only.
    await page.getByRole('button', { name: '編集メニュー' }).click();
    await expect(page.getByRole('menu', { name: '編集メニュー' })).toBeVisible();
    await expect(page.getByRole('button', { name: '直し終えた' })).toHaveCount(1);
    await expect(page.getByRole('menuitem', { name: '直し終えた' })).toHaveCount(0);
    await shoot(page, `mobile-${width}-menu`);
  });
}

test('B4 phone: the front-matter toggle and code-language control are 44px for the thumb', async ({ browser }) => {
  await writeFile(path.join(run, '05_final', 'walk.md'), '---\ntitle: 朝\n---\n# 朝の散歩\n\n本文です。\n\n```js\nconst a = 1;\n```\n');
  const page = await open(browser, { width: 390, height: 844 }, 'light', { isMobile: true, hasTouch: true });
  for (const selector of ['button.fm-toggle', 'button.code-language']) {
    const box = await page.locator(selector).first().boundingBox();
    expect(box, selector).not.toBeNull();
    expect(box!.height, selector).toBeGreaterThanOrEqual(44);
  }
});

test('F4/F31 1440: the title gets the room the bar has, with a cue that it opens the other versions', async ({ browser }) => {
  const page = await open(browser);
  const title = page.locator('header.top .doc-title');
  await expect(title.locator('.doc-title-text')).toHaveText(LONG_TITLE);
  const widths = await title.evaluate(el => ({ title: el.getBoundingClientRect().width, text: (el.querySelector('.doc-title-text') as HTMLElement).scrollWidth, shown: (el.querySelector('.doc-title-text') as HTMLElement).clientWidth }));
  expect(widths.title).toBeGreaterThan(240);
  expect(widths.shown, 'the whole title is shown, not an ellipsis').toBeGreaterThanOrEqual(widths.text - 1);
  // F31: a chevron says other versions wait behind the title, drawn in CSS so it is neither read aloud nor part of the title text.
  expect(await title.evaluate(el => getComputedStyle(el, '::after').content)).toContain('▾');
  await expect(title).toHaveText(LONG_TITLE);
  await shoot(page, 'desktop-1440-light');
});

test('F2 直し終えた asks first: cancel posts nothing, open slots and proposals are named, confirm finishes', async ({ browser }) => {
  const page = await open(browser);
  const finishes: string[] = [];
  page.on('request', request => { if (request.method() === 'POST' && request.url().endsWith('/finish')) finishes.push(request.url()); });
  await edit(page);
  await page.getByRole('button', { name: '直し終えた' }).click();
  const dialog = page.getByRole('dialog', { name: '直し終えますか？' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('変更 1 か所を保存し、この版を確定します。');
  await expect(dialog.locator('[data-risk="placeholders"]')).toContainText('未記入の箇所が 1 件あります（【ここに体験談】）');
  await expect(dialog.getByRole('button', { name: '編集に戻る' })).toBeFocused();
  await shoot(page, 'finish-confirm-dialog');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await page.getByRole('button', { name: '直し終えた' }).click();
  await dialog.getByRole('button', { name: '編集に戻る' }).click();
  await expect(dialog).toHaveCount(0);
  expect(finishes).toEqual([]);
  await page.getByRole('button', { name: '直し終えた' }).click();
  await dialog.getByRole('button', { name: '確定して直し終える' }).click();
  await expect(page.locator('.finished-mark')).toBeVisible();
  expect(finishes).toHaveLength(1);
});

test('F2 with pending proposals: the preflight counts them', async ({ browser }) => {
  const page = await open(browser);
  await page.goto(`http://127.0.0.1:${port}/?__test=1`);
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).__bragiInjectSuggestion?.('三つ目の段落です。', '三つ目の段落。'))).toBe(true);
  await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 5000 });
  await page.getByRole('button', { name: '直し終えた' }).click();
  await expect(page.getByRole('dialog').locator('[data-risk="pending"]')).toContainText('決めていない提案が 1 件あります');
});

test('F3 while the draft read is on its way the page says it is loading, with the masthead on top', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  contexts.push(context);
  const page = await context.newPage();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/drafts/walk', async route => { if (route.request().method() === 'GET') await gate; await route.continue(); });
  await page.goto(`http://127.0.0.1:${port}/`);
  const busy = page.locator('main[aria-busy="true"]');
  await expect(busy).toBeVisible();
  await expect(busy.getByRole('status')).toHaveText('読み込み中…');
  await expect(page.locator('header.top')).toBeVisible();
  await expect(page.locator('.ProseMirror')).toHaveCount(0);
  release();
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await expect(busy).toHaveCount(0);
});

test('F3 the editor says it is loading, and a failed read explains and recovers', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  contexts.push(context);
  const page = await context.newPage();
  let fail = true;
  await page.route('**/api/drafts/walk', route => (fail && route.request().method() === 'GET' ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"boom"}' }) : route.continue()));
  await page.goto(`http://127.0.0.1:${port}/`);
  const failure = page.getByRole('alert').filter({ hasText: '原稿を読めませんでした' });
  await expect(failure).toBeVisible();
  await expect(page.locator('header.top')).toBeVisible();
  await expect(page.locator('main')).not.toHaveText('');
  fail = false;
  await failure.getByRole('button', { name: 'もう一度読む' }).click();
  await expect(page.locator('.ProseMirror')).toBeVisible();
});

test('F3 a list that cannot be read is an error with a retry, never a blank page', async ({ browser }) => {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.route('**/api/targets', route => route.abort());
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.getByRole('alert')).toContainText('通信できません');
  await page.unroute('**/api/targets');
  await page.getByRole('button', { name: 'もう一度読む' }).click();
  await expect(page.locator('.ProseMirror')).toBeVisible();
});

test('F10/F11 ⌘S saves at once; the status says 未保存 while the pause runs', async ({ browser }) => {
  const page = await open(browser);
  const puts: number[] = [];
  page.on('request', request => { if (request.method() === 'PUT') puts.push(Date.now()); });
  await page.locator('.ProseMirror p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('今すぐ');
  await expect(page.locator('.save-state')).toHaveText('未保存');
  const pressed = Date.now();
  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(() => puts.length, { timeout: 2000 }).toBeGreaterThan(0);
  expect(puts[0] - pressed, 'saved before the 800ms pause would have').toBeLessThan(700);
  await expect(page.locator('.save-state')).toHaveText('保存済み');
  // Nothing left to save: the press still answers.
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.locator('.save-state')).toHaveClass(/is-confirmed/);
});

test('F7 a margin note emptied to be retyped keeps its box and focus; an empty note goes on blur; × deletes', async ({ browser }) => {
  const page = await open(browser);
  await edit(page, '理由つき');
  await page.locator('.ProseMirror p').first().hover();
  await page.getByRole('button', { name: '理由を書く' }).first().click({ force: true });
  const note = page.getByRole('textbox', { name: '理由' });
  await expect(note).toBeFocused();
  await page.keyboard.type('最初の理由');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Backspace');
  await expect(note).toHaveCount(1);
  await expect(note).toBeFocused();
  await page.keyboard.type('書き直した理由');
  await expect(note).toHaveValue('書き直した理由');
  await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 5000 });
  await page.getByRole('button', { name: 'このメモを消す' }).click();
  await expect(note).toHaveCount(0);
  // An empty note whose focus leaves through its own × button (Tab, then Tab out) goes too.
  await page.locator('.ProseMirror p').first().hover();
  await page.getByRole('button', { name: '理由を書く' }).first().click({ force: true });
  await expect(note).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'このメモを消す' })).toBeFocused();
  await expect(note).toHaveCount(1);
  await page.locator('.ProseMirror p').first().click();
  await expect(note).toHaveCount(0);
});

test('F8/F16 the ⋯ menu: three short groups, arrow keys, shortcuts shown, outside press and Escape close it', async ({ browser }) => {
  const page = await open(browser);
  const trigger = page.getByRole('button', { name: '編集メニュー' });
  await trigger.click();
  const menu = page.getByRole('menu', { name: '編集メニュー' });
  await expect(menu).toBeVisible();
  const groups = menu.getByRole('group');
  await expect(groups).toHaveCount(3);
  for (const count of await groups.evaluateAll(list => list.map(group => group.querySelectorAll('[role="menuitem"]').length))) expect(count).toBeLessThanOrEqual(3);
  await expect(menu.getByRole('menuitem', { name: /別の版を開く/ })).toContainText('⌘O');
  await expect(menu.getByRole('menuitem', { name: /見出しへ移動/ })).toContainText('⌘⇧O');
  const items = menu.getByRole('menuitem');
  await expect(items.first()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(items.nth(1)).toBeFocused();
  await page.keyboard.press('End');
  const enabled = menu.locator('[role="menuitem"]:not(:disabled)');
  await expect(enabled.last()).toBeFocused();
  await page.keyboard.press('Home');
  await expect(items.first()).toBeFocused();
  await shoot(page, 'desktop-menu');
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(menu).toBeVisible();
  await page.mouse.click(700, 600);
  await expect(menu).toHaveCount(0);
});

test('F9/F24 the version switcher keeps Tab inside, Enter switches once, and focus comes back when it closes', async ({ browser }) => {
  const page = await open(browser);
  const loads: string[] = [];
  page.on('request', request => { if (request.method() === 'GET' && /\/api\/drafts\/walk2$/.test(request.url())) loads.push(request.url()); });
  const title = page.locator('header.top .doc-title');
  await title.click();
  const dialog = page.getByRole('dialog', { name: /原稿を開く/ });
  await expect(dialog).toBeVisible();
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press('Tab');
    expect(await dialog.evaluate(el => el.contains(document.activeElement))).toBe(true);
  }
  await page.keyboard.press('Shift+Tab');
  expect(await dialog.evaluate(el => el.contains(document.activeElement))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(title).toBeFocused();
  await title.click();
  await dialog.getByRole('button', { name: /夜の散歩/ }).focus();
  await page.keyboard.press('Enter');
  await expect(title.locator('.doc-title-text')).toHaveText('夜の散歩');
  await page.waitForTimeout(300);
  expect(loads).toHaveLength(1);
});

test('F9 heading jump and search keep Tab inside and give focus back', async ({ browser }) => {
  const page = await open(browser);
  await page.locator('.ProseMirror p').first().click();
  await page.keyboard.press('ControlOrMeta+Shift+o');
  const jump = page.getByRole('dialog', { name: '見出しへ移動' });
  await expect(jump).toBeVisible();
  for (let i = 0; i < 6; i++) { await page.keyboard.press('Tab'); expect(await jump.evaluate(el => el.contains(document.activeElement))).toBe(true); }
  await page.keyboard.press('Escape');
  await expect(jump).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+Shift+h');
  const search = page.getByRole('dialog', { name: '検索・置換' });
  await expect(search).toBeVisible();
  await expect(search).toHaveAttribute('aria-modal', 'true');
  for (let i = 0; i < 12; i++) { await page.keyboard.press('Tab'); expect(await search.evaluate(el => el.contains(document.activeElement))).toBe(true); }
  await page.keyboard.press('Escape');
  await expect(search).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement?.closest('.ProseMirror') !== null)).toBe(true);
});

test('F6/F11 a save conflict is announced, names its actions plainly, and copies the local text', async ({ browser }) => {
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await page.route('**/api/drafts/walk', route => (route.request().method() === 'PUT' ? route.fulfill({ status: 409, contentType: 'application/json', body: '{}' }) : route.continue()));
  await page.locator('.ProseMirror p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('手元の変更');
  const notice = page.getByRole('alert', { name: 'ファイルが別の場所で変更されました' });
  await expect(notice).toBeVisible();
  await expect(notice.getByRole('button', { name: 'サーバーの最新版を読み込む（手元の変更を退避）' })).toBeVisible();
  await expect(notice.getByRole('button', { name: '別の版を開く' })).toHaveCount(0);
  await notice.getByRole('button', { name: '手元の原稿をコピー' }).click();
  await expect(notice.getByRole('status')).toHaveText('コピーしました');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('手元の変更');
  await page.route('**/api/drafts/walk/fork', route => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"disk full"}' }));
  await notice.getByRole('button', { name: '自分の版を別に保存' }).click();
  await expect(notice.getByRole('alert')).toContainText('500 disk full');
});

async function conflictOn(page: Page, text: string) {
  await page.locator('.ProseMirror p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(text);
  const notice = page.getByRole('alert', { name: 'ファイルが別の場所で変更されました' });
  await expect(notice).toBeVisible();
  return notice;
}

test('F6 gate: a double press forks once, and a fork answered after loading the server version changes nothing', async ({ browser }) => {
  const page = await open(browser);
  let conflict = true;
  await page.route('**/api/drafts/walk', route => (conflict && route.request().method() === 'PUT' ? route.fulfill({ status: 409, contentType: 'application/json', body: '{}' }) : route.continue()));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let forks = 0;
  await page.route('**/api/drafts/walk/fork', async route => { forks += 1; await gate; await route.fulfill({ status: 200, contentType: 'application/json', body: '{"id":"walk-fork"}' }); });
  const notice = await conflictOn(page, '手元の変更');
  const fork = notice.getByRole('button', { name: '自分の版を別に保存' });
  await fork.dblclick();
  await expect(fork).toBeDisabled();
  await expect.poll(() => forks).toBe(1);
  // While the fork is on its way, the writer takes the server version and starts again.
  conflict = false;
  await notice.getByRole('button', { name: 'サーバーの最新版を読み込む（手元の変更を退避）' }).click();
  await expect(notice).toHaveCount(0);
  await page.locator('.ProseMirror p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('やり直した編集');
  await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 5000 });
  const reads: string[] = [];
  page.on('request', request => { if (request.method() === 'GET' && /\/api\/drafts\/walk$/.test(new URL(request.url()).pathname)) reads.push(request.url()); });
  const backups = () => page.evaluate(() => Object.keys(localStorage).length);
  const before = await backups();
  release();
  await page.waitForTimeout(800);
  expect(forks).toBe(1);
  expect(reads, 'the late fork answer reloads nothing').toEqual([]);
  expect(await backups(), 'the late fork answer leaves local backups alone').toBe(before);
  await expect(page.locator('.ProseMirror')).toContainText('やり直した編集');
});

test('F6 gate: a second conflict starts clean, with no copy note or fork error left from the first', async ({ browser }) => {
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await page.route('**/api/drafts/walk', route => (route.request().method() === 'PUT' ? route.fulfill({ status: 409, contentType: 'application/json', body: '{}' }) : route.continue()));
  await page.route('**/api/drafts/walk/fork', route => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"disk full"}' }));
  let notice = await conflictOn(page, '一回目');
  await notice.getByRole('button', { name: '手元の原稿をコピー' }).click();
  await expect(notice.getByRole('status')).toHaveText('コピーしました');
  await notice.getByRole('button', { name: '自分の版を別に保存' }).click();
  await expect(notice.locator('.save-notice-error')).toContainText('disk full');
  await notice.getByRole('button', { name: 'サーバーの最新版を読み込む（手元の変更を退避）' }).click();
  await expect(notice).toHaveCount(0);
  notice = await conflictOn(page, '二回目');
  await expect(notice.getByRole('status')).toHaveCount(0);
  await expect(notice.locator('.save-notice-error')).toHaveCount(0);
  await expect(notice.getByRole('button', { name: '自分の版を別に保存' })).toBeEnabled();
});

test('F11 a finish that fails says why and offers to try again', async ({ browser }) => {
  const page = await open(browser);
  await page.route('**/api/drafts/walk/finish', route => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"write failed"}' }));
  await page.getByRole('button', { name: '直し終えた' }).click();
  await page.getByRole('button', { name: '確定して直し終える' }).click();
  const alert = page.getByRole('alert').filter({ hasText: '完了を記録できませんでした' });
  await expect(alert).toContainText('500');
  await expect(alert).toContainText('write failed');
  await expect(alert.getByRole('button', { name: '再試行' })).toBeVisible();
});

test('B5 the masthead is the page banner (outside main) and the article h1 leads the heading outline', async ({ browser }) => {
  const page = await open(browser, { width: 1500, height: 900 });
  const landmarks = await page.evaluate(() => ({ inMain: Boolean(document.querySelector('main header.top')), banner: document.querySelector('header.top')?.parentElement?.tagName }));
  expect(landmarks.inMain).toBe(false);
  await expect(page.getByRole('banner')).toHaveCount(1);
  const levels = await page.evaluate(() => [...document.querySelectorAll('h1, h2, h3, h4, h5, h6')].filter(el => el.getClientRects().length).map(el => Number(el.tagName[1])));
  expect(levels[0]).toBe(1);
  for (let i = 1; i < levels.length; i++) expect(levels[i] - levels[i - 1], `heading ${i} skips a level`).toBeLessThanOrEqual(1);
});

test('B2 a prose heading sits closer to its own text than to the block above it', async ({ browser }) => {
  const page = await open(browser);
  const gaps = await page.evaluate(() => ['h2', 'h3'].map(tag => {
    const heading = document.querySelector(`.ProseMirror ${tag}`)!;
    const before = heading.previousElementSibling!.getBoundingClientRect(), box = heading.getBoundingClientRect(), after = heading.nextElementSibling!.getBoundingClientRect();
    return { tag, above: box.top - before.bottom, below: after.top - box.bottom };
  }));
  for (const gap of gaps) expect(gap.above / gap.below, gap.tag).toBeGreaterThanOrEqual(1.5);
});

test('evidence: dark 1440 and the phone editor', async ({ browser }) => {
  test.skip(!EVIDENCE, 'screenshots only');
  const dark = await open(browser, { width: 1440, height: 900 }, 'dark');
  await edit(dark);
  await shoot(dark, 'desktop-1440-dark');
  const phone = await open(browser, { width: 390, height: 844 }, 'light', { isMobile: true, hasTouch: true });
  await edit(phone);
  await shoot(phone, 'mobile-390-editor');
  const phoneDark = await open(browser, { width: 390, height: 844 }, 'dark', { isMobile: true, hasTouch: true });
  await edit(phoneDark);
  await shoot(phoneDark, 'mobile-390-editor-dark');
  await phone.getByRole('button', { name: '直し終えた' }).click();
  await shoot(phone, 'mobile-390-finish-confirm');
});
