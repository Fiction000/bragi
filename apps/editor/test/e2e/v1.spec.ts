import { test, expect } from '@playwright/test';
import { cp, mkdtemp, readFile, writeFile, mkdir, rm, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';

// Screenshots go to test-results unless BRAGI_EVIDENCE_DIR says otherwise.
const EVIDENCE = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results');
const fixture = path.resolve('test/fixtures/run');
const contexts = [];
let server, run, tmp, port, context, page;

async function start(custom = false, dashboard = false) {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-e2e-'));
  run = path.join(tmp, 'run');
  await cp(fixture, run, { recursive: true });
  if (custom) {
    const original = typeof custom === 'string' ? custom : `---
title: Bulk Replace Fixture
---
Claude Code skill.

A Skill helps.

Use \`skills/list\`.

\`\`\`json
{"skills":"skill"}
\`\`\`
`;
    if (Array.isArray(custom)) {
      for (const article of custom) await writeFile(path.join(run, '05_final', article.source), article.markdown);
      await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify({ targets: custom.map(({ id, title, medium, version, source }) => ({ id, title, medium, version, source: `05_final/${source}` })) }));
    } else {
      await writeFile(path.join(run, '05_final', 'bulk-original.md'), original);
      await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify({ targets: [{ id: 'bulkreplace', title: 'Bulk Replace Fixture', medium: 'Zenn', version: 'review', source: '05_final/bulk-original.md' }] }));
    }
  }
  server = await createEditorServer({ run, ...(dashboard ? { draftsRoot: tmp, github: null, taskNotesDir: null } : {}), port: 0 });
  port = server.address().port;
}
async function browser(browserFixture) {
  context = await browserFixture.newContext();
  contexts.push(context);
  page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}`);
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
}
async function browserDashboard(browserFixture) {
  context = await browserFixture.newContext();
  contexts.push(context);
  page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}`);
  await expect(page.getByRole('heading', { level: 1, name: /^下書き/ })).toBeVisible();
}
async function stop() {
  for (const item of contexts.splice(0)) await item.close();
  if (server) await new Promise(resolve => server.close(resolve));
  if (tmp) await rm(tmp, { recursive: true, force: true });
}
// 'clean' also reads 保存済み, so wait on the explicit state to prove an actual save completed.
const waitSaved = async () => { const status = page.locator('.save-state'); await expect(status).toHaveAttribute('data-save-state', 'saved', { timeout: 5000 }); await expect(status).toHaveText('保存済み'); };
const editor = () => page.locator('.ProseMirror');
const source = path.join('05_final', '川沿いの帰り道 レビュー反映稿.md');
async function addReasonToChanged(index = 0) {
  const node = editor().locator('[data-changed="true"]').nth(index);
  await node.click();
  await page.keyboard.press('Home');
  await page.keyboard.press('Shift+End');
  await page.getByRole('button', { name: '理由を追加', exact: true }).click();
}

test.beforeEach(async ({ browser: browserFixture }) => { await start(); await browser(browserFixture); });
test.afterEach(async () => { await stop(); });

test('8 edit, autosave, reload, note persistence and changed-block marker', async () => {
  const original = await readFile(path.join(run, source));
  const p = editor().locator('p').first();
  await page.route('**/api/drafts/kawazoi', async route => {
    if (route.request().method() === 'PUT') { const response = await route.fetch(); await page.waitForTimeout(350); await route.fulfill({ response }); }
    else await route.continue();
  });
  await p.click();
  await page.keyboard.press('End');
  const savingResponse = page.waitForRequest(request => request.method() === 'PUT' && request.url().includes('/api/drafts/kawazoi'));
  await page.keyboard.insertText('（編集）');
  await savingResponse;
  await expect(page.getByRole('status')).toHaveText('保存中…');
  await waitSaved();
  await page.unroute('**/api/drafts/kawazoi');
  const changed = editor().locator('[data-changed="true"]');
  await expect(changed).toHaveCount(1);
  await addReasonToChanged();
  await expect(page.getByLabel('理由', { exact: true })).toBeVisible();
  await page.getByLabel('理由', { exact: true }).fill('語尾の理由');
  await waitSaved();
  await page.reload();
  await expect(editor()).toContainText('（編集）');
  await expect(page.getByLabel('理由', { exact: true })).toHaveValue('語尾の理由');
  expect(await readFile(path.join(run, source))).toEqual(original);
});

test('undo keys defer during IME composition and are ignored in readonly mode', async ({ browser: browserFixture }) => {
  const paragraph = editor().locator('p').first();
  await paragraph.click(); await page.keyboard.press('End'); await page.keyboard.insertText('composition-guard');
  const before = await editor().innerText();
  const dispatch = (init: { ctrlKey?: boolean; metaKey?: boolean; isComposing?: boolean; keyCode?: number; altKey?: boolean }) => editor().evaluate((node, init) => {
    const event = new KeyboardEvent('keydown', { key: 'z', bubbles: true, cancelable: true, ...init });
    if ('keyCode' in init) Object.defineProperty(event, 'keyCode', { value: init.keyCode });
    node.dispatchEvent(event);
    return event.defaultPrevented;
  }, init);
  expect(await dispatch({ ctrlKey: true, isComposing: true })).toBe(false);
  expect(await editor().innerText()).toBe(before);
  expect(await dispatch({ metaKey: true, isComposing: true })).toBe(false);
  expect(await editor().innerText()).toBe(before);
  expect(await dispatch({ ctrlKey: true, keyCode: 229 })).toBe(false);
  expect(await editor().innerText()).toBe(before);
  expect(await dispatch({ ctrlKey: true, altKey: true })).toBe(false);
  expect(await editor().innerText()).toBe(before);

  await stop();
  await start([
    { id: 'editable-before-readonly', title: 'Editable history', medium: 'Zenn', version: 'review', source: 'editable.md', markdown: 'Editable starting text.' },
    { id: 'readonly-after-edit', title: 'Readonly after edit', medium: 'Zenn', version: 'review', source: 'readonly.md', markdown: 'Readonly history marker.\n\n[ref]: https://example.com/a\n[ref]: https://example.com/b\n' },
  ]);
  await browser(browserFixture);
  const editable = editor().locator('p').first();
  await editable.click(); await page.keyboard.press('End'); await page.keyboard.insertText(' editable-history');
  await waitSaved();
  await page.getByRole('button', { name: /Editable history/ }).click();
  await page.getByRole('dialog', { name: /原稿を開く/ }).getByRole('button', { name: /Readonly after edit/ }).click();
  await expect(page.locator('.unsupported')).toBeVisible();
  await expect(editor()).toHaveAttribute('contenteditable', 'false');
  const readonlyText = await editor().innerText();
  expect(readonlyText).toContain('Readonly history marker.');
  expect(await dispatch({ ctrlKey: true })).toBe(false);
  expect(await editor().innerText()).toBe(readonlyText);
  expect(await dispatch({ metaKey: true })).toBe(false);
  expect(await editor().innerText()).toBe(readonlyText);
});

test('⌘Z and ⌘⇧Z undo and redo saved article text', async () => {
  const article = editor().locator('p').first();
  await article.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('履歴回帰確認');
  await waitSaved();
  await page.keyboard.press('Meta+z');
  await waitSaved();
  await expect(editor()).not.toContainText('履歴回帰確認');
  expect(await readFile(path.join(run, '05_final/editor/kawazoi/nat-final.md'), 'utf8')).not.toContain('履歴回帰確認');
  await page.keyboard.press('Meta+Shift+z');
  await waitSaved();
  await expect(editor()).toContainText('履歴回帰確認');
  expect(await readFile(path.join(run, '05_final/editor/kawazoi/nat-final.md'), 'utf8')).toContain('履歴回帰確認');
  await page.keyboard.press('Control+z');
  await waitSaved();
  await expect(editor()).not.toContainText('履歴回帰確認');
  await page.keyboard.press('Control+Shift+z');
  await waitSaved();
  await expect(editor()).toContainText('履歴回帰確認');
  expect(await readFile(path.join(run, '05_final/editor/kawazoi/nat-final.md'), 'utf8')).toContain('履歴回帰確認');
});

test('one undo or redo shortcut advances exactly one history group', async () => {
  const paragraph = editor().locator('p').first();
  const append = async (text: string) => {
    await paragraph.click(); await page.keyboard.press('End'); await page.keyboard.insertText(text); await waitSaved();
  };
  const undoAndRedo = async (undo: string, redo: string) => {
    await page.keyboard.press(undo); await expect(editor()).toContainText('undo-step-one'); await expect(editor()).not.toContainText('undo-step-two');
    await page.keyboard.press(undo); await expect(editor()).not.toContainText('undo-step-one'); await expect(editor()).not.toContainText('undo-step-two');
    await page.keyboard.press(redo); await expect(editor()).toContainText('undo-step-one'); await expect(editor()).not.toContainText('undo-step-two');
    await page.keyboard.press(redo); await expect(editor()).toContainText('undo-step-two');
  };
  await append(' undo-step-one');
  await page.waitForTimeout(700);
  await append(' undo-step-two');
  await undoAndRedo('Meta+z', 'Meta+Shift+z');
  await undoAndRedo('Control+z', 'Control+Shift+z');
});


test('16 idle draft reads 保存済み without saving or creating editor folders', async () => {
  let writes = 0;
  page.on('request', request => { if (request.method() !== 'GET' && request.url().includes('/api/drafts/')) writes++; });
  await expect(page.getByRole('status')).toHaveAttribute('data-save-state', 'clean');
  await expect(page.getByRole('status')).toHaveText('保存済み');
  await page.getByRole('button', { name: /川沿いの帰り道/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: /市場のひとこと/ }).click();
  await expect(page.getByRole('status')).toHaveText('保存済み');
  await page.waitForTimeout(1000);
  expect(writes).toBe(0);
  await expect(access(path.join(run, '05_final', 'editor'))).rejects.toThrow();
  await editor().locator('p').first().click(); await page.keyboard.press('End'); await page.keyboard.insertText('追記');
  await expect(page.getByRole('status')).not.toHaveText('保存済み');
  await waitSaved();
});

test('9 IME composition does not save uncommitted text and commits only final kana', async () => {
  let writes = 0;
  page.on('request', request => { if (request.method() === 'PUT' && request.url().includes('/api/drafts/')) writes++; });
  const p = editor().locator('p').first(); await p.click(); await page.keyboard.press('End');
  const cdp = await context.newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: 'かわ', selectionStart: 2, selectionEnd: 2 });
  await page.waitForTimeout(1000);
  expect(writes).toBe(0);
  expect(await page.getByRole('status').innerText()).not.toBe('保存済み');
  await cdp.send('Input.insertText', { text: '川' });
  await waitSaved();
  await expect(editor()).toContainText('川');
  await expect(editor()).not.toContainText('かわ');
  expect(writes).toBe(1);
});

test('10 conflict preserves the outside edit and forks the local version', async () => {
  const folder = path.join(run, '05_final', 'editor', 'kawazoi');
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'nat-final.md'), '外部で変更された本文');
  await writeFile(path.join(folder, 'nat-notes.json'), '[]\n');
  const p = editor().locator('p').first();
  await p.click(); await page.keyboard.press('End'); await page.keyboard.insertText('ローカル変更');
  await expect(page.getByRole('status')).toHaveText('ファイルが別の場所で変更されました');
  await expect(page.getByText('自分の変更はこの端末に保持されています。')).toBeVisible();
  await page.getByRole('button', { name: '自分の版を別ファイルに保存' }).click();
  await expect(editor()).toContainText('外部で変更された本文');
  const files = await (await import('node:fs/promises')).readdir(folder);
  expect(files.some(name => name.startsWith('nat-final.conflict-'))).toBe(true);
  expect(await readFile(path.join(folder, 'nat-final.md'), 'utf8')).toBe('外部で変更された本文');
});

test('11 failed save retains recoverable local backup and retry saves', async () => {
  await page.route('**/api/drafts/kawazoi', async route => {
    if (route.request().method() === 'PUT') await route.fulfill({ status: 500, body: '{}' });
    else await route.continue();
  });
  const p = editor().locator('p').first(); await p.click(); await page.keyboard.press('End'); await page.keyboard.type('再試行対象');
  await expect(page.getByRole('status')).toHaveText('保存できませんでした');
  await expect(page.getByText('変更はこの端末に保持されています。')).toBeVisible();
  // D-15: the notice floats over the page instead of pushing the text down, and 直し終えた waits until it is saved.
  const notice = page.locator('aside.save-notice');
  expect(await notice.evaluate(e => getComputedStyle(e).position)).toBe('absolute');
  expect(await notice.evaluate(e => e.closest('header.top') !== null)).toBe(true);
  await expect(page.getByRole('button', { name: '編集を完了' })).toBeDisabled();
  expect(await page.evaluate(() => Object.keys(localStorage).some(k => k.startsWith('wle@')))).toBe(true);
  await page.unroute('**/api/drafts/kawazoi');
  await page.getByRole('button', { name: '再試行' }).click();
  await waitSaved();
  expect(await readFile(path.join(run, '05_final/editor/kawazoi/nat-final.md'), 'utf8')).toContain('再試行対象');
  await expect(page.locator('aside.save-notice')).toHaveCount(0);
});

test('12 market Markdown supported syntax round-trips byte-for-byte except edited sentence', async () => {
  await page.getByRole('button', { name: /川沿いの帰り道/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: /市場のひとこと/ }).click();
  const original = await readFile(path.join(run, '05_final/市場のひとこと レビュー反映稿.md'), 'utf8');
  await expect(page.locator('.unsupported')).toHaveCount(0);
  await expect(editor().locator('h1')).toHaveText('市場のひとこと');
  await expect(editor().locator('ul li')).toHaveCount(2);
  await expect(editor().locator('blockquote')).toContainText('書かれていないことも');
  await expect(editor().locator('a')).toHaveAttribute('href', 'https://example.com/market');
  await expect(editor().locator('strong')).toContainText('最後の一軒');
  const p = editor().locator('p').first(); await p.click(); await page.keyboard.press('Meta+ArrowRight'); await page.keyboard.press('End'); await page.keyboard.insertText('改');
  await waitSaved();
  const result = await readFile(path.join(run, '05_final/editor/market-note/nat-final.md'), 'utf8');
  expect(result).toBe(original.replace('違う顔を見せます。', '違う顔を見せます。改'));
});

test('13 finish records exact changed and reason counts; unchanged finish reports zero', async () => {
  const p = editor().locator('p').first(); await p.click(); await page.keyboard.press('End'); await page.keyboard.insertText('完了対象');
  await waitSaved();
  const changed = editor().locator('[data-changed="true"]'); await expect(changed).toHaveCount(1); await addReasonToChanged();
  await page.getByLabel('理由', { exact: true }).fill('確認した'); await waitSaved();
  await page.getByRole('button', { name: '編集を完了' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await expect(page.getByRole('heading', { name: '編集が完了しました' })).toBeVisible();
  await expect(page.getByText('編集内容を確定版として保存しました。変更前の原稿も残しています。')).toBeVisible();
  await expect(page.getByTestId('diff-passage')).toHaveCount(1);
  // D-9: the primary gives way to a plain mark, and the band offers the next version.
  await expect(page.locator('.top .finished-mark')).toHaveText('編集完了');
  await expect(page.locator('.top .finish-primary')).toHaveCount(0);
  await expect(page.getByText(/「市場のひとこと.*」を開きます。/)).toBeVisible();
  await expect(page.getByRole('button', { name: '次の原稿を編集 →' })).toBeVisible();
  const record = JSON.parse(await readFile(path.join(run, '05_final/editor/kawazoi/finished.json'), 'utf8'));
  expect(record.changedBlocks).toBe(1); expect(record.notes).toBe(1); expect(record.unchanged).toBe(false);
  await page.getByRole('button', { name: /川沿いの帰り道/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: /市場のひとこと/ }).click();
  await page.getByRole('button', { name: '編集を完了' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await expect(page.getByText('文章を変えずに編集を完了しました。')).toBeVisible();
  await expect(page.getByTestId('diff-passage')).toHaveCount(0);
});

test('14 desktop and compact screenshots render without horizontal clipping', async () => {
  await page.setViewportSize({ width: 1440, height: 960 });
  await expect(editor()).toBeVisible();
  await page.screenshot({ path: path.join(EVIDENCE, 'desktop-editing.png'), fullPage: true });
  expect(await editor().evaluate(el => getComputedStyle(el).fontFamily)).toContain('Shippori Mincho');
  expect(await editor().evaluate(el => el.getBoundingClientRect().width)).toBe(684);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: path.join(EVIDENCE, 'compact-editing.png'), fullPage: true });
  const dimensions = await page.evaluate(() => ({ client: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
  expect(dimensions.scroll).toBeLessThanOrEqual(dimensions.client);
  expect(await editor().evaluate(el => getComputedStyle(el).fontSize)).toBe('17px');
});

test('14b iPad width keeps a reason note inside the page (no sideways scroll)', async () => {
  await page.setViewportSize({ width: 820, height: 1180 });
  const p = editor().locator('p').first(); await p.click(); await page.keyboard.press('End'); await page.keyboard.insertText('幅の確認');
  await waitSaved(); await addReasonToChanged(); await page.getByLabel('理由', { exact: true }).fill('iPad 幅で理由メモがはみ出さないこと。'); await waitSaved();
  await expect(page.locator('.note')).toBeVisible();
  const dimensions = await page.evaluate(() => ({ client: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
  expect(dimensions.scroll).toBeLessThanOrEqual(dimensions.client);
  const note = await page.locator('.note').boundingBox();
  expect((note?.x ?? 0) + (note?.width ?? 0)).toBeLessThanOrEqual(820);
});

test('17 changed paragraph carries a brass margin mark beside its note', async () => {
  await page.setViewportSize({ width: 1440, height: 960 });
  const p = editor().locator('p').nth(1); await p.click(); await page.keyboard.press('End'); await page.keyboard.insertText('川の音だけが残りました。');
  await waitSaved();
  await addReasonToChanged(); await page.getByLabel('理由', { exact: true }).fill('橋の場面に音を足した。');
  await editor().locator('p').nth(3).click(); await waitSaved();
  const changed = await editor().locator('[data-changed="true"]').first().evaluate(el => ({ bg: getComputedStyle(el).backgroundColor, shadow: getComputedStyle(el).boxShadow, before: getComputedStyle(el, '::before').content }));
  expect(changed.bg).not.toBe('rgba(0, 0, 0, 0)');
  expect(changed.shadow).toContain('inset');
  expect(changed.before).toBe('none');
  await expect(page.getByText('橋の場面に音を足した。')).toBeVisible();
  const noteTop = await page.locator('.note').first().evaluate(el => el.getBoundingClientRect().top);
  const paraTop = await editor().locator('[data-changed="true"]').first().evaluate(el => el.getBoundingClientRect().top);
  expect(Math.abs(noteTop - paraTop)).toBeLessThan(4);
  await page.screenshot({ path: path.join(EVIDENCE, 'desktop-changed.png') });
});

test('18 margin ＋ is a real button: hover the text, move right, click opens a note', async () => {
  await page.setViewportSize({ width: 1440, height: 960 });
  const para = editor().locator('p').nth(2); await para.click(); await page.keyboard.press('End'); await page.keyboard.insertText('袋は軽かった。');
  await waitSaved();
  await page.locator('.top').click({ position: { x: 5, y: 5 } });
  await page.mouse.move(10, 900);
  const plus = page.getByRole('button', { name: '理由を追加' });
  await expect(plus).toHaveCount(1);
  await expect(plus).not.toHaveClass(/visible/);
  const box = (await para.boundingBox())!;
  await page.mouse.move(box.x + 40, box.y + 10);
  await expect(plus).toHaveClass(/visible/);
  const pb = (await plus.boundingBox())!;
  await page.mouse.move(pb.x + pb.width / 2, pb.y + pb.height / 2, { steps: 12 });
  await expect(plus).toHaveClass(/visible/);
  await page.mouse.down(); await page.mouse.up();
  const note = page.getByLabel('理由', { exact: true }); await expect(note).toBeFocused();
  await page.keyboard.insertText('ほんとうに軽かった。'); await page.mouse.move(10, 600); await waitSaved();
  await expect(plus).toHaveCount(0);
  const noteTop = (await page.locator('.note').first().boundingBox())!.y;
  expect(Math.abs(noteTop - box.y)).toBeLessThan(4);
});

test('19 links use the paper ink color, not the browser default blue', async () => {
  await page.locator('.doc-title').click();
  await page.getByRole('dialog').getByRole('button', { name: /市場のひとこと/ }).click();
  const link = editor().locator('a').first();
  await expect(link).toBeVisible();
  expect(await link.evaluate(el => getComputedStyle(el).color)).toBe('rgb(43, 39, 35)');
});

test('20 bulk replacement saves selected prose only and one undo restores exact fixture bytes', async ({ browser: browserFixture }) => {
  await stop();
  await start(true);
  await browser(browserFixture);
  const original = await readFile(path.join(run, '05_final/bulk-original.md'));
  await page.keyboard.press('Meta+Shift+h');
  const dialog = page.getByRole('dialog', { name: '検索・置換' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('検索語').fill('skill');
  await dialog.getByLabel('置換後').fill('スキル');
  await expect(dialog.getByText('該当 2 件')).toBeVisible();
  await dialog.getByRole('checkbox', { name: '置換箇所 2' }).uncheck();
  await dialog.getByRole('button', { name: '選択した 1 件を置換' }).click();
  await expect(dialog.getByText('1 件を置換しました。')).toBeVisible();
  await expect(editor().locator('[data-changed="true"]')).toHaveCount(1);
  await waitSaved();
  const saved = Buffer.from(`---
title: Bulk Replace Fixture
---
Claude Code スキル.

A Skill helps.

Use \`skills/list\`.

\`\`\`json
{"skills":"skill"}
\`\`\`
`);
  expect(await readFile(path.join(run, '05_final/editor/bulkreplace/nat-final.md'))).toEqual(saved);
  await dialog.getByRole('button', { name: '元に戻す' }).click();
  await waitSaved();
  expect(await readFile(path.join(run, '05_final/editor/bulkreplace/nat-final.md'))).toEqual(original);
});

test('21 readonly fixture disables bulk search and never writes article bytes', async ({ browser: browserFixture }) => {
  await stop();
  await start('---\ntitle: Readonly Fixture\n---\nskill kept\n\n[参考]: https://example.com/a\n[参考]: https://example.com/b\n');
  await browser(browserFixture);
  const original = await readFile(path.join(run, '05_final/bulk-original.md'));
  let writes = 0;
  page.on('request', request => { if (request.method() !== 'GET' && request.url().includes('/api/drafts/')) writes++; });
  await expect(page.locator('.unsupported')).toBeVisible();
  await page.getByRole('button', { name: '編集メニュー' }).click();
  await expect(page.getByRole('menuitem', { name: /検索・置換/ })).toBeDisabled();
  await page.keyboard.press('Meta+Shift+h');
  await expect(page.getByRole('dialog', { name: '検索・置換' })).toHaveCount(0);
  await page.waitForTimeout(900);
  expect(writes).toBe(0);
  expect(await readFile(path.join(run, '05_final/bulk-original.md'))).toEqual(original);
  await expect(readFile(path.join(run, '05_final/editor/bulkreplace/nat-final.md'))).rejects.toThrow();
});

test('22 IME composition edits invalidate one-step bulk undo', async ({ browser: browserFixture }) => {
  await stop(); await start(true); await browser(browserFixture);
  const dialog = page.getByRole('dialog', { name: '検索・置換' });
  await page.keyboard.press('Meta+Shift+h');
  await dialog.getByLabel('検索語').fill('skill');
  await dialog.getByLabel('置換後').fill('スキル');
  await dialog.getByRole('button', { name: '選択した 2 件を置換' }).click();
  await waitSaved();
  await dialog.getByRole('button', { name: '閉じる' }).click();
  await editor().locator('p').first().click(); await page.keyboard.press('End');
  const cdp = await context.newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: 'IME確定', selectionStart: 4, selectionEnd: 4 });
  await cdp.send('Input.insertText', { text: 'IME確定' });
  await waitSaved();
  await page.keyboard.press('Meta+Shift+h');
  const reopened = page.getByRole('dialog', { name: '検索・置換' });
  await expect(reopened.getByRole('button', { name: '元に戻す' })).toHaveCount(0);
  expect(await readFile(path.join(run, '05_final/editor/bulkreplace/nat-final.md'), 'utf8')).toContain('IME確定');
});

test('23 undo stays available when TipTap normalizes the replaced Markdown', async ({ browser: browserFixture }) => {
  await stop();
  const original = 'skill\n\nskill\n';
  await start(original); await browser(browserFixture);
  const dialog = page.getByRole('dialog', { name: '検索・置換' });
  await page.keyboard.press('Meta+Shift+h');
  await dialog.getByLabel('検索語').fill('skill');
  await dialog.getByLabel('置換後').fill('+ skill');
  await dialog.getByRole('button', { name: '選択した 2 件を置換' }).click();
  await expect(dialog.getByRole('button', { name: '元に戻す' })).toBeVisible();
  await dialog.getByRole('button', { name: '元に戻す' }).click();
  await waitSaved();
  expect(await readFile(path.join(run, '05_final/editor/bulkreplace/nat-final.md'))).toEqual(Buffer.from(original));
});

test('24 switching documents resets hit selection and result status', async ({ browser: browserFixture }) => {
  await stop();
  await start([
    { id: 'bulk-one', title: 'First fixture', medium: 'Zenn', version: 'review', source: 'bulk-one.md', markdown: 'skill first. skill second.' },
    { id: 'bulk-two', title: 'Second fixture', medium: 'Zenn', version: 'review', source: 'bulk-two.md', markdown: 'Only skill here.' },
  ]);
  await browser(browserFixture);
  const dialog = page.getByRole('dialog', { name: '検索・置換' });
  await page.keyboard.press('Meta+Shift+h');
  await dialog.getByLabel('検索語').fill('skill');
  await dialog.getByLabel('置換後').fill('スキル');
  await dialog.getByRole('checkbox', { name: '置換箇所 1' }).uncheck();
  await dialog.getByLabel('置換後').fill('語');
  await expect(dialog.getByRole('button', { name: '選択した 1 件を置換' })).toBeEnabled();
  await dialog.getByRole('button', { name: '選択した 1 件を置換' }).click();
  await expect(dialog.getByText('1 件を置換しました。')).toBeVisible();
  const remaining = dialog.getByRole('checkbox', { name: '置換箇所 1' });
  await remaining.uncheck();
  await dialog.getByRole('button', { name: '閉じる' }).click();
  await page.getByRole('button', { name: /First fixture/ }).click();
  await page.getByRole('dialog', { name: /原稿を開く/ }).getByRole('button', { name: /Second fixture/ }).click();
  await expect(editor()).toContainText('Only skill here.');
  await page.keyboard.press('Meta+Shift+h');
  await expect(dialog.getByText('該当 1 件')).toBeVisible();
  await expect(dialog.getByRole('checkbox', { name: '置換箇所 1' })).toBeChecked();
  await expect(dialog.getByText('1 件を置換しました。')).toHaveCount(0);
});

test('25 Cmd+O and Cmd+Shift+H never leave both dialogs open', async () => {
  const search = page.getByRole('dialog', { name: '検索・置換' });
  const switcher = page.getByRole('dialog', { name: /原稿を開く/ });
  await page.getByRole('button', { name: '編集メニュー' }).click();
  await page.getByRole('menuitem', { name: /検索・置換/ }).click();
  await page.keyboard.press('Meta+o');
  await expect(switcher).toBeVisible();
  await expect(search).toHaveCount(0);
  await page.keyboard.press('Meta+Shift+h');
  await expect(search).toBeVisible();
  await expect(switcher).toHaveCount(0);
});

test('26 Escape during IME composition leaves the search dialog open', async () => {
  await page.getByRole('button', { name: '編集メニュー' }).click();
  await page.getByRole('menuitem', { name: /検索・置換/ }).click();
  await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true })));
  await expect(page.getByRole('dialog', { name: '検索・置換' })).toBeVisible();
});

test('27 identical replacement text does not report successful changes', async ({ browser: browserFixture }) => {
  await stop(); await start(['skill', '', 'skill', ''].join(String.fromCharCode(10))); await browser(browserFixture);
  const dialog = page.getByRole('dialog', { name: '検索・置換' });
  await page.keyboard.press('Meta+Shift+h');
  await dialog.getByLabel('検索語').fill('skill');
  await dialog.getByLabel('置換後').fill('skill');
  await dialog.getByRole('button', { name: '選択した 2 件を置換' }).click();
  await expect(dialog.getByText(/件を置換しました/)).toHaveCount(0);
});

test('29 editor back navigation does not reload the document', async ({ browser: browserFixture }) => {
  await stop();
  await start(false, true);
  await browserDashboard(browserFixture);
  await page.locator('a.open').first().click();
  await expect(editor()).toBeVisible();
  const documents: string[] = [];
  page.on('request', request => { if (request.isNavigationRequest()) documents.push(request.url()); });
  await page.locator('header.top a.masthead-back').click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { level: 1, name: /^下書き/ })).toBeVisible();
  expect(documents).toHaveLength(0);
});

test('30 editor back keeps the current unsaved-change confirmation', async ({ browser: browserFixture }) => {
  await stop();
  await start(false, true);
  await browserDashboard(browserFixture);
  await page.locator('a.open').first().click();
  await expect(editor()).toBeVisible();
  await editor().locator('p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('未保存確認');
  // Wave 2: the question is Bragi's own dialog, not the browser's.
  const leave = page.getByRole('dialog', { name: '保存していない変更があります' });
  await page.locator('header.top a.masthead-back').click();
  await expect(leave).toBeVisible();
  await leave.getByRole('button', { name: 'このページに残る' }).click();
  await expect(page).toHaveURL(/\/r\//);
  await expect(editor()).toContainText('未保存確認');
  await page.locator('header.top a.masthead-back').click();
  await leave.getByRole('button', { name: '移動する' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { level: 1, name: /^下書き/ })).toBeVisible();
});

test('28 a replacement the editor keeps verbatim is its own undo step', async ({ browser: browserFixture }) => {
  await stop();
  const original = ['skill', '', 'skill', ''].join(String.fromCharCode(10));
  await start(original); await browser(browserFixture);
  const dialog = page.getByRole('dialog', { name: '検索・置換' });
  await page.keyboard.press('Meta+Shift+h');
  await dialog.getByLabel('検索語').fill('skill');
  await dialog.getByLabel('置換後').fill('- skill');
  await dialog.getByRole('button', { name: '選択した 2 件を置換' }).click();
  await expect(dialog.getByRole('button', { name: '元に戻す' })).toBeVisible();
  await dialog.getByLabel('検索語').fill('- skill');
  await dialog.getByLabel('置換後').fill('-  skill');
  await dialog.getByRole('button', { name: '選択した 2 件を置換' }).click();
  await expect(dialog.getByRole('button', { name: '元に戻す' })).toBeVisible();
  await dialog.getByRole('button', { name: '元に戻す' }).click();
  await waitSaved();
  expect(await readFile(path.join(run, '05_final/editor/bulkreplace/nat-final.md'), 'utf8')).toBe('- skill\n\n- skill\n');
});

test('a finish that is answered after another article was opened does not finish that other article', async () => {
  let open!: () => void, held!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  const arrived = new Promise<void>(resolve => { held = resolve; });
  await page.route('**/api/drafts/kawazoi/finish', async route => {
    held(); await gate;
    const response = await route.fetch();
    await route.fulfill({ response });
  });
  const answer = page.waitForResponse(r => r.url().endsWith('/api/drafts/kawazoi/finish'));
  await page.getByRole('button', { name: '編集を完了' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await arrived;
  await page.getByRole('button', { name: /川沿いの帰り道/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: /市場のひとこと/ }).click();
  await expect(page.getByRole('button', { name: /市場のひとこと/ }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: '編集を完了' })).toBeEnabled();
  open();
  await (await answer).body();
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.getByRole('button', { name: '編集を完了' }), 'the article that was opened since is still waiting to be confirmed').toBeEnabled();
  await expect(page.locator('.top .finished-mark')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '編集が完了しました' })).toHaveCount(0);
});

test('a finish answered after switching away and back to the same article does not finish the reloaded session', async () => {
  let open!: () => void, held!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  const arrived = new Promise<void>(resolve => { held = resolve; });
  await page.route('**/api/drafts/kawazoi/finish', async route => {
    held(); await gate;
    const response = await route.fetch();
    await route.fulfill({ response });
  });
  const answer = page.waitForResponse(r => r.url().endsWith('/api/drafts/kawazoi/finish'));
  await page.getByRole('button', { name: '編集を完了' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await arrived;
  await page.getByRole('button', { name: /川沿いの帰り道/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: /市場のひとこと/ }).click();
  await expect(page.getByRole('button', { name: /市場のひとこと/ }).first()).toBeVisible();
  await page.getByRole('button', { name: /市場のひとこと/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: /川沿いの帰り道/ }).click();
  await expect(page.getByRole('button', { name: /川沿いの帰り道/ }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: '編集を完了' })).toBeEnabled();
  open();
  await (await answer).body();
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.getByRole('button', { name: '編集を完了' }), 'the reloaded session of the same article is not finished by the stale response').toBeEnabled();
  await expect(page.locator('.top .finished-mark')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '編集が完了しました' })).toHaveCount(0);
});
