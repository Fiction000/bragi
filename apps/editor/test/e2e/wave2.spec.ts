// Wave 2 of the /impeccable pass: help and shortcuts, the section pill and the editor tip, the margin's note icon, heading
// jump's filter, search with nothing typed, source mode's single exit, the leave dialog, the ledger's filters and honest
// source, one-click candidates with Undo, Settings' split count, the masthead's reload, skipped files named, the 390px
// toolbar, and the PR #113 cleanups (⌘S during a conflict, whitespace notes on fork, the focus trap).
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error a plain .mjs module without types
import { createEditorServer } from '../../server.mjs';

const ARTICLE = '# 朝の散歩\n\n最初の段落です。川辺へ出る前の静かな道を歩きます。\n\n## 橋の下\n\n二つ目の段落です。\n\n### 帰り道\n\n三つ目の段落です。\n';

test.describe('the editor of one run', () => {
  let server: any, tmp = '', port = 0;
  const contexts: BrowserContext[] = [];
  const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
  test.beforeEach(async () => {
    // A review endpoint is configured (never reached here), so the section actions are offered.
    process.env.BRAGI_HERMES_API_URL = 'http://127.0.0.1:9'; process.env.BRAGI_HERMES_API_KEY = 'fake';
    tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-wave2-'));
    const run = path.join(tmp, 'run');
    await cp(path.resolve('test/fixtures/run'), run, { recursive: true });
    await writeFile(path.join(run, '05_final', 'walk.md'), ARTICLE);
    await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify({ targets: [{ id: 'walk', title: '朝の散歩', medium: 'Zenn', version: 'draft', source: '05_final/walk.md' }] }));
    server = await createEditorServer({ run, port: 0 });
    port = server.address().port;
  });
  test.afterEach(async () => {
    for (const ctx of contexts.splice(0)) await ctx.close();
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(tmp, { recursive: true, force: true });
    if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = oldUrl;
    if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = oldKey;
  });
  const open = async (browser: Browser, viewport = { width: 1440, height: 900 }) => {
    const context = await browser.newContext({ viewport, locale: 'ja-JP' });
    contexts.push(context);
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${port}/`);
    await expect(page.locator('.ProseMirror')).toBeVisible();
    return page;
  };

  test('F14 help: ⋯ menu and ? open one dialog of shortcuts; Esc closes it and focus comes back; ? in the text is just a character', async ({ browser }) => {
    const page = await open(browser);
    const help = page.getByRole('dialog', { name: '使い方とショートカット' });
    await page.getByRole('button', { name: '編集メニュー' }).click();
    await page.getByRole('menuitem', { name: /ヘルプとショートカット|使い方とショートカット/ }).click();
    await expect(help).toBeVisible();
    await expect(help.getByRole('heading', { name: '基本の流れ' })).toBeVisible();
    await expect(help.getByRole('heading', { name: 'エディターのショートカット' })).toBeVisible();
    await expect(help).toContainText('スタイルルール');
    await expect(help).toContainText('ルールの提案');
    await expect(help).toContainText('修正例');
    await expect(help.getByRole('button', { name: '閉じる' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(help).toHaveCount(0);
    await expect(page.getByRole('button', { name: '編集メニュー' })).toBeFocused();
    // ? outside text entry opens it; ? typed in the article is text.
    await page.locator('body').click({ position: { x: 4, y: 600 } });
    await page.keyboard.press('?');
    await expect(help).toBeVisible();
    await page.keyboard.press('Escape');
    await page.locator('.ProseMirror p').first().click();
    await page.keyboard.press('Meta+ArrowRight');
    await page.keyboard.press('End');
    await page.keyboard.type('?');
    await expect(help).toHaveCount(0);
    await expect(page.locator('.ProseMirror p').first()).toContainText('歩きます。?');
  });

  test('F13/F31 the section pill sits on the heading line with both actions; a resting hint marks every heading; the tip is dismissed for good', async ({ browser }) => {
    const page = await open(browser);
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
    await expect(page.locator('.section-hint')).not.toHaveCount(0);
    const h2 = page.locator('.ProseMirror h2').first();
    await expect(async () => { await h2.hover(); await expect(page.locator('.section-pill')).toBeVisible({ timeout: 1000 }); }).toPass({ timeout: 10_000 });
    const pill = page.locator('.section-pill');
    await expect(pill.getByRole('button', { name: '「橋の下」の節をレビュー' })).toBeVisible();
    const [headBox, pillBox] = [await h2.boundingBox(), await pill.boundingBox()];
    // On the heading's own line, or just above it when the line is full: never below, over the paragraph.
    expect(pillBox!.y).toBeLessThan(headBox!.y + headBox!.height);
    // Plan A: persistent bottom-right editor-tip card is removed (shortcuts live in ? help).
    await expect(page.locator('.editor-tip')).toHaveCount(0);
  });

  test('F29 the margin note button is a pen icon, not a + that reads as insert', async ({ browser }) => {
    const page = await open(browser);
    await page.locator('.ProseMirror p').first().click();
    await page.keyboard.press('End');
    await page.keyboard.insertText('追記');
    const add = page.locator('.add-note.visible').first();
    await expect(add).toBeVisible();
    await expect(add.locator('svg.note-icon')).toHaveCount(1);
    expect((await add.textContent())?.trim()).toBe('');
    await expect(add).toHaveAccessibleName('理由を追加');
  });

  test('F23 heading jump opens at the start of the article, marks where it is, filters as you type, and Tab stays inside without landing on rows', async ({ browser }) => {
    const page = await open(browser);
    await page.getByRole('button', { name: '編集メニュー' }).click();
    await page.getByRole('menuitem', { name: /見出しへ移動/ }).click();
    const jump = page.getByRole('dialog', { name: '見出しへ移動' });
    await expect(jump).toBeVisible();
    const find = jump.getByRole('combobox', { name: '見出しを絞り込む…' });
    await expect(jump.locator('[aria-current="location"]')).toContainText('朝の散歩');
    await expect(jump.locator('[aria-current="location"]')).toBeFocused();
    expect(await jump.locator('[aria-current="location"]').evaluate(el => getComputedStyle(el).fontWeight)).toBe('500');
    // Typing goes to the filter.
    await page.keyboard.press('x');
    await expect(find).toBeFocused();
    await expect(find).toHaveValue('x');
    await find.fill('帰り');
    await expect(jump.locator('.heading-jump-item')).toHaveCount(1);
    await find.fill('ない見出し');
    await expect(jump.getByRole('status')).toHaveText('一致する見出しはありません');
    await find.fill('');
    // The focus trap skips tabindex=-1 rows: Tab goes from the filter to the buttons and back.
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => document.activeElement?.getAttribute('tabindex'))).not.toBe('-1');
      expect(await page.evaluate(() => Boolean(document.activeElement?.closest('.heading-jump')))).toBe(true);
    }
  });

  test('F23 after a jump, heading jump opens on the heading it jumped to', async ({ browser }) => {
    const page = await open(browser);
    const jump = page.getByRole('dialog', { name: '見出しへ移動' });
    const openJump = async () => { await page.getByRole('button', { name: '編集メニュー' }).click(); await page.getByRole('menuitem', { name: /見出しへ移動/ }).click(); await expect(jump).toBeVisible(); };
    await openJump();
    await jump.locator('.heading-jump-item').filter({ hasText: '帰り道' }).click();
    await expect(jump).toHaveCount(0);
    await openJump();
    await expect(jump.locator('[aria-current="location"]')).toContainText('帰り道');
  });

  test('F22 search: with nothing typed it asks for a word; one close button on a phone', async ({ browser }) => {
    const page = await open(browser);
    await page.locator('.ProseMirror p').first().click();
    await page.keyboard.press('Meta+Shift+H');
    const sheet = page.getByRole('dialog', { name: '検索・置換' });
    await expect(sheet.locator('.search-count')).toHaveText('検索語を入力してください');
    await sheet.getByLabel('検索語', { exact: true }).fill('段落');
    await expect(sheet.locator('.search-count')).toHaveText(/3/);
    const phone = await open(browser, { width: 390, height: 844 });
    await phone.locator('.ProseMirror p').first().click();
    await phone.getByRole('button', { name: '編集メニュー' }).click();
    await phone.getByRole('menuitem', { name: '検索・置換', exact: true }).click();
    const close = phone.locator('.search-replace').getByRole('button', { name: '閉じる' });
    await expect(close.filter({ visible: true })).toHaveCount(1);
  });

  test('F26 source mode keeps one exit, and hides the change count and the protected notice', async ({ browser }) => {
    const page = await open(browser);
    await page.locator('.ProseMirror p').first().click();
    await page.keyboard.press('End');
    await page.keyboard.insertText('追記');
    await expect(page.locator('.diff-legend')).toBeVisible();
    await page.locator('.top .mobile-menu-trigger').click();
    await page.getByTestId('source-toggle-menu').click();
    await expect(page.locator('.source-textarea')).toBeVisible();
    await expect(page.locator('.diff-legend')).toHaveCount(0);
    await expect(page.locator('.protected-notice')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '本文に戻る' }).filter({ visible: true })).toHaveCount(1);
    await page.getByRole('button', { name: '本文に戻る' }).filter({ visible: true }).click();
    await expect(page.locator('.ProseMirror')).toBeVisible();
  });

  test('PR #113: ⌘S during a save conflict sends no PUT, and a fork drops whitespace-only notes', async ({ browser }) => {
    const page = await open(browser);
    const puts: string[] = [];
    let forkBody: any, conflict = false;
    await page.route('**/api/drafts/walk', route => {
      if (route.request().method() !== 'PUT' || !conflict) return route.continue();
      puts.push(route.request().url());
      return route.fulfill({ status: 409, contentType: 'application/json', body: '{}' });
    });
    await page.route('**/api/drafts/walk/fork', route => { forkBody = route.request().postDataJSON(); return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"stop"}' }); });
    await page.locator('.ProseMirror p').first().click();
    await page.keyboard.press('End');
    await page.keyboard.insertText('手元の変更');
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 5000 });
    await page.locator('.add-note.visible').first().click();
    // The note holds only spaces while the save that follows it meets a conflict.
    conflict = true;
    await page.locator('.note textarea').first().fill('   ');
    const notice = page.getByRole('alert', { name: 'ファイルが別の場所で変更されました' });
    await expect(notice).toBeVisible();
    const before = puts.length;
    await page.keyboard.press('Meta+s');
    await page.waitForTimeout(800);
    expect(puts.length, '⌘S does not retry a conflict').toBe(before);
    // Pressed without moving focus, so the note still holds its spaces when the fork is sent.
    await notice.getByRole('button', { name: '自分の版を別ファイルに保存' }).evaluate(b => (b as HTMLButtonElement).click());
    await expect.poll(() => forkBody).toBeTruthy();
    expect(forkBody.state.notes.filter((n: { body: string }) => !n.body.trim())).toEqual([]);
  });
});

test.describe('the list, the ledger and Settings', () => {
  let server: any, tmp = '', origin = '', led = '', prop = '';
  test.beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-wave2-dash-'));
    await cp(path.resolve('../../packages/core/test/fixtures/drafts'), path.join(tmp, 'drafts'), { recursive: true });
    led = path.join(tmp, 'ledger'); prop = path.join(tmp, 'proposals');
    const { createDecision, proposeDecision } = await import('@wle/core');
    const base = { status: 'active' as const, decided_by: '著者', decided_at: '2026-11-16' };
    await createDecision(led, { ...base, id: 'D-2026-11-16-a', scope: 'global', medium: null, kind: 'phrasing', source: 'synthetic#Q01', body: '合成：「らしい」で逃げずに言い切る。理由まで一文で書くと、次のレビューが同じ直しを繰り返さずに済む。' });
    await createDecision(led, { ...base, id: 'D-2026-11-16-b', scope: 'medium', medium: '合成の媒体', kind: 'fact', source: 'synthetic#Q02', body: '合成：確認表にない心情は書かない。' });
    await createDecision(led, { ...base, id: 'D-2026-11-16-c', scope: 'draft', medium: null, draft: 'writing-sample', kind: 'fact', source: 'synthetic#Q03', body: '合成：この記事だけの判断。' });
    await proposeDecision(prop, led, { slug: 'scope-me', proposed_by: 'e2e-agent', draft: 'writing-sample', kind: 'fact', source: 'synthetic#Q04', body: '合成：範囲を選んで採る候補。' }, '2026-11-21');
    server = await createEditorServer({ draftsRoot: path.join(tmp, 'drafts'), port: 0, github: async () => ({}), taskNotesDir: null, ledgerDir: led });
    origin = `http://127.0.0.1:${server.address().port}`;
  });
  test.afterEach(async () => { if (server) await new Promise(r => server.close(r)); await rm(tmp, { recursive: true, force: true }); });

  test('F14 help opens from the sidebar foot and from ? on the list', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(origin);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    const help = page.getByRole('dialog', { name: '使い方とショートカット' });
    await page.getByRole('navigation', { name: 'ビューの切り替え' }).getByRole('button', { name: /ヘルプとショートカット|使い方とショートカット/ }).click();
    await expect(help).toBeVisible();
    await expect(help.getByRole('heading', { name: '一覧とルールの提案のショートカット' })).toBeVisible();
    await page.mouse.click(4, 4);
    await expect(help).toHaveCount(0);
    await page.keyboard.press('?');
    await expect(help).toBeVisible();
  });

  test('F5/F20 the ledger: the rule column holds half the table at 1440; search, scope and kind narrow it with a count and a reset', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${origin}/#/ledger`);
    await expect(page.locator('tbody tr')).toHaveCount(3);
    const share = await page.evaluate(() => {
      const table = document.querySelector('.decision-table') as HTMLElement;
      const body = document.querySelector('td.ledger-body') as HTMLElement;
      return body.offsetWidth / table.offsetWidth;
    });
    expect(share).toBeGreaterThanOrEqual(0.5);
    // 出どころ never shows a raw ID or a hover-only tooltip.
    await expect(page.locator('.ledger-source[title]')).toHaveCount(0);
    await expect(page.locator('.decision-table')).not.toContainText('synthetic');
    const find = page.getByRole('searchbox', { name: 'ルールを検索' });
    await find.fill('心情');
    await expect(page.locator('tbody tr')).toHaveCount(1);
    await expect(page.getByRole('status').filter({ hasText: '件' })).toHaveText('1 / 3 件');
    await find.fill('');
    const scope = page.getByRole('radiogroup', { name: '適用範囲' });
    await scope.getByRole('radio', { name: 'すべて' }).first().focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('tbody tr')).toHaveCount(1);
    await expect(scope.getByRole('radio').nth(1)).toHaveAttribute('aria-checked', 'true');
    await find.fill('どこにもない言葉');
    await expect(page.getByText('条件に合うルールはありません。')).toBeVisible();
    // One clear button only: the browser's own is turned off.
    expect(await page.evaluate(() => [...document.styleSheets].flatMap(sheet => [...sheet.cssRules]).some(rule =>
      rule instanceof CSSStyleRule && rule.selectorText.includes('::-webkit-search-cancel-button') && rule.style.getPropertyValue('appearance') === 'none'))).toBe(true);
    await page.getByRole('button', { name: '絞り込みを解除' }).click();
    await expect(page.locator('tbody tr')).toHaveCount(3);
    await expect(find).toHaveValue('');
  });

  test('F21 a candidate shows its scope inline and is adopted with the scope picked there', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${origin}/#/proposals`);
    const detail = page.getByTestId('cand-detail');
    await expect(detail).toBeVisible();
    const scope = detail.getByRole('radiogroup', { name: '適用範囲' });
    await expect(scope.getByRole('radio', { checked: true })).toHaveText('この原稿');
    await scope.getByRole('radio', { name: '共通' }).click();
    await page.keyboard.press('Escape');
    await page.locator('li.cand-row').first().focus();
    await page.keyboard.press('a');
    await expect(page.locator('.cand-toast')).toContainText('ルールに追加しました');
    await expect.poll(async () => (await readdir(led)).length, { timeout: 10_000 }).toBe(4);
    const files = await readdir(led);
    const added = files.find(f => !/-[abc]\.md$/.test(f))!;
    expect(await readFile(path.join(led, added), 'utf8')).toContain('scope: global');
  });

  // The adopt is held for Undo and sent when the queue is left; the network here holds that POST, so the next view's read
  // races it. The read must wait for the write.
  const slowAdopt = async (page: Page) => {
    await page.route('**/api/proposals/adopt', async route => { await new Promise(r => setTimeout(r, 500)); await route.continue(); });
  };
  const adoptOnly = async (page: Page) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${origin}/#/proposals`);
    await page.getByTestId('cand-detail').getByRole('button', { name: /ルールに追加/ }).click();
    await expect(page.locator('.cand-toast')).toBeVisible();
  };

  test('an adopt still held for Undo shows in the ledger opened right after it', async ({ page }) => {
    await slowAdopt(page);
    await adoptOnly(page);
    await page.locator('.cand-empty').getByRole('link', { name: 'スタイルルール' }).click();
    await expect(page.locator('tbody tr')).toHaveCount(4);
    await expect(page.locator('.decision-table')).toContainText('範囲を選んで採る候補');
  });

  test('an adopt still held for Undo does not come back as waiting when the queue is left and opened again', async ({ page }) => {
    await slowAdopt(page);
    await adoptOnly(page);
    const side = page.getByRole('navigation', { name: 'ビューの切り替え' });
    await side.getByRole('link', { name: /スタイルルール/ }).click();
    await side.getByRole('link', { name: /ルールの提案/ }).click();
    await expect(page.locator('.cand-empty')).toBeVisible();
    // Past the held POST: the row stays gone and the badge stays empty.
    await page.waitForTimeout(800);
    await expect(page.locator('li.cand-row')).toHaveCount(0);
    await expect(side.locator('.side-badge')).toHaveCount(0);
  });

  test('F27/F33 Settings splits the count; the masthead time reloads; loose files are listed with the reason', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(origin);
    const reload = page.locator('nav.side .side-brand').getByRole('button', { name: /最終読み込み: \d{2}:\d{2}（再読み込み）/ });
    await expect(reload).toBeVisible();
    await expect(reload).toHaveText('');
    await expect(reload).toHaveAttribute('title', /最終読み込み: \d{2}:\d{2}（再読み込み）/);
    let reads = 0;
    page.on('request', r => { if (new URL(r.url()).pathname === '/api/dashboard') reads += 1; });
    await reload.click();
    await expect.poll(() => reads).toBeGreaterThan(0);
    await expect(reload).toHaveAttribute('aria-busy', 'false');
    await page.goto(`${origin}/#/all`);
    const skipped = page.locator('details.dash-skipped');
    await expect(skipped.locator('summary')).toContainText('フォルダに入っていないファイル');
    await skipped.locator('summary').click();
    await expect(skipped).toContainText('loose-note.md');
    await expect(skipped).toContainText('フォルダに入っていない');
    await page.goto(`${origin}/#/settings`);
    await expect(page.getByTestId('settings-split')).toHaveText(/^下書き・完了 \d+ 件、アーカイブ \d+ 件$/);
  });

  test('F25 the right inspector starts closed, opens on toggle, and persists its state after a reload', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${origin}/#/all`);
    await page.locator('[data-slug="editing-sample"] a.open').click();
    await expect(page.locator('.ProseMirror')).toBeVisible();
    const toggle = page.getByTestId('inspector-toggle');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByTestId('judgments-rail')).toHaveCount(0);
    await toggle.click();
    await expect(page.getByTestId('judgments-rail')).toBeVisible();
    await expect(page.getByTestId('judgments-rail')).not.toContainText('この記事ではまだ');
    await page.reload();
    await expect(page.locator('.ProseMirror')).toBeVisible();
    await expect(page.getByTestId('judgments-rail')).toBeVisible();
    await toggle.click();
    await expect(page.getByTestId('judgments-rail')).toHaveCount(0);
    await page.reload();
    await expect(page.locator('.ProseMirror')).toBeVisible();
    await expect(page.getByTestId('judgments-rail')).toHaveCount(0);
  });
});

// The folder select is drawn only for a plain folder with notes in two or more folders, so this one reads such a folder.
test('F33 at 390px the list header stays slim with folder + Display trigger at 44px, and on-demand search opens cleanly', async ({ page }) => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'wle-wave2-390-')));
  let server: any;
  try {
    const root = path.join(tmp, 'notes');
    for (const name of [0, 1, 2, 3].flatMap(i => [`Blog/b${i}.md`, `Notes/n${i}.md`])) {
      await mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await writeFile(path.join(root, name), `# ${name}\n`);
    }
    server = await createEditorServer({ draftsRoot: path.join(root, '.bragi', 'runs'), ledgerDir: path.join(root, '.bragi', 'ledger'), plainRoot: root, port: 0, github: null, taskNotesDir: null, distill: null });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`http://127.0.0.1:${server.address().port}/#/all`);
    await expect(page.locator('.dash-head .dash-find')).toHaveCount(0);
    const folder = page.locator('.dash-head .dash-folder select');
    await expect(folder).toBeVisible();
    const f = await folder.boundingBox();
    expect(f!.width).toBeGreaterThanOrEqual(110);
    expect(f!.height).toBeGreaterThanOrEqual(44);
    const display = await page.getByTestId('dash-display-trigger').boundingBox();
    expect(display!.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // Open search via drawer trigger -> search bar opens full-width at 44px
    await page.locator('.mhead-menu').click();
    await page.locator('#side-drawer').getByTestId('side-search').click();
    const find = page.getByRole('searchbox', { name: '原稿を検索' });
    await expect(find).toBeVisible();
    const box = await find.boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(260);
    expect(box!.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally {
    if (server) await new Promise(r => server.close(r));
    await rm(tmp, { recursive: true, force: true });
  }
});
