import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';

const EVIDENCE = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results/headings-legend');
const fixture = path.resolve('test/fixtures/run');

const LONG_ARTICLE = [
  '# 朝の散歩',
  '',
  '最初の段落です。川辺へ出る前の静かな道を歩きます。まだ車の音は遠く、空気は冷たいままでした。',
  '',
  '駅前の角を曲がると、シャッターの閉まった店が並んでいます。ガラス越しに昨日の値札が見えました。',
  '',
  '橋の手前には小さな公園があり、ベンチの上に露が降りています。誰も座っていない木陰を通り抜けました。',
  '',
  '## 第一章 川辺',
  '',
  '堤防に上がると、水面がうっすらと白く光っていました。向こう岸の建物がまだ輪郭だけを見せています。',
  '',
  '散歩の犬を連れた人がすれ違い、軽く会釈を交わしました。砂利を踏む音がしばらく後ろから聞こえます。',
  '',
  '### 橋のたもと',
  '',
  '古い鉄橋の下は風が通り抜けて、一段と涼しく感じました。橋脚のそばに水鳥が一羽だけ止まっています。',
  '',
  '手すりに手を置くと、夜の冷気がそのまま残っていました。遠くで始発の電車が渡る音が響きます。',
  '',
  '## 第二章 商店街',
  '',
  '川から離れて細い路地に入ると、焼きたてのパンの匂いが漂ってきました。角の店に明かりが灯っています。',
  '',
  '八百屋の軒先では、箱を並べる音が軽快に響いていました。朝の仕入れがちょうど終わったところです。',
  '',
  '### パン屋の前',
  '',
  'ガラス窓の奥で、トレーに並んだ食パンから湯気が立っています。開店まであと十分ほどありました。',
  '',
  '隣の喫茶店でも、ドアの鍵を開ける音が聞こえました。通りの空気が少しずつ昼の匂いへ変わります。',
  '',
  '## 第三章 帰り道',
  '',
  '角を曲がって住宅街へ戻ると、洗濯物を干す気配があちこちから聞こえてきました。太陽が屋根を越えます。',
  '',
  '玄関の前に着いたころには、指先の冷たさもすっかり取れていました。鍵を回して静かな部屋へ戻ります。',
  '',
].join('\n');

const NO_HEADINGS_ARTICLE = [
  '見出しのない短い原稿です。',
  '',
  '二つ目の段落には、ただ穏やかな文章が続きます。',
  '',
].join('\n');

let server: Awaited<ReturnType<typeof createEditorServer>> | undefined;
let tmp: string | undefined;
let port = 0;
const contexts: BrowserContext[] = [];

async function start(targets?: { id: string; title: string; medium: string; version: string; source: string; markdown: string }[]) {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-headings-legend-'));
  const run = path.join(tmp, 'run');
  await cp(fixture, run, { recursive: true });
  const articles = targets ?? [
    { id: 'long-walk', title: '朝の散歩', medium: 'Zenn', version: 'draft', source: 'long-walk.md', markdown: LONG_ARTICLE },
    { id: 'plain-note', title: '見出しなし原稿', medium: 'Zenn', version: 'draft', source: 'plain-note.md', markdown: NO_HEADINGS_ARTICLE },
  ];
  for (const article of articles) {
    await writeFile(path.join(run, '05_final', article.source), article.markdown);
  }
  await writeFile(
    path.join(run, 'editor-targets.json'),
    JSON.stringify({
      targets: articles.map(({ id, title, medium, version, source }) => ({
        id,
        title,
        medium,
        version,
        source: `05_final/${source}`,
      })),
    }),
  );
  server = await createEditorServer({ run, port: 0 });
  const address = server.address();
  port = typeof address === 'object' && address ? address.port : 0;
}

async function openPage(browser: Browser, query = '', viewport = { width: 1280, height: 640 }): Promise<Page> {
  const context = await browser.newContext({ viewport });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}/${query}`);
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  return page;
}

const waitSaved = async (page: Page) => {
  const status = page.locator('.save-state');
  await expect(status).toHaveAttribute('data-save-state', 'saved', { timeout: 5000 });
};

test.afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.close();
  if (server) {
    await new Promise<void>(resolve => server!.close(() => resolve()));
    server = undefined;
  }
  if (tmp) {
    await rm(tmp, { recursive: true, force: true });
    tmp = undefined;
  }
});

test('heading jump opens from menu and Cmd+Shift+O, jumps by pointer and keyboard without mutating text or save state, and can return to origin', async ({ browser }) => {
  await start();
  const page = await openPage(browser);
  let writes = 0;
  page.on('request', req => {
    if (req.method() !== 'GET' && req.url().includes('/api/drafts/')) writes++;
  });

  const editor = page.locator('.ProseMirror');
  const initialText = await editor.innerText();
  const firstParagraph = editor.locator('p').first();
  await firstParagraph.click();
  await page.evaluate(() => window.scrollTo(0, 0));

  await page.getByRole('button', { name: '編集メニュー' }).click();
  await page.getByRole('menuitem', { name: /見出しへ移動/ }).click();

  const dialog = page.getByRole('dialog', { name: '見出しへ移動' });
  await expect(dialog).toBeVisible();
  const items = dialog.locator('.heading-jump-item');
  await expect(items).toHaveCount(6);
  await expect(items.nth(0)).toHaveAttribute('data-level', '1');
  await expect(items.nth(1)).toHaveAttribute('data-level', '2');
  await expect(items.nth(2)).toHaveAttribute('data-level', '3');

  await dialog.getByRole('option', { name: '第三章 帰り道' }).click();
  await expect(dialog).toHaveCount(0);

  const lastHeading = editor.locator('h2', { hasText: '第三章 帰り道' });
  const headingBox = await lastHeading.boundingBox();
  expect(headingBox).not.toBeNull();
  expect(headingBox!.y).toBeGreaterThanOrEqual(48);
  expect(headingBox!.y).toBeLessThan(640);
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(200);

  const caretHeadingText = await page.evaluate(() => {
    const node = window.getSelection()?.anchorNode;
    const el = node instanceof HTMLElement ? node : node?.parentElement;
    return el?.closest('h1,h2,h3,h4,h5,h6')?.textContent ?? '';
  });
  expect(caretHeadingText).toBe('第三章 帰り道');
  await expect(editor).toBeFocused();
  expect(await editor.innerText()).toBe(initialText);
  await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'clean');

  await page.keyboard.press('Meta+Shift+o');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '元の位置へ戻る' }).click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => window.scrollY)).toBeLessThanOrEqual(10);
  const returnedText = await page.evaluate(() => {
    const node = window.getSelection()?.anchorNode;
    const el = node instanceof HTMLElement ? node : node?.parentElement;
    return el?.closest('p,h1,h2,h3,h4,h5,h6')?.textContent ?? '';
  });
  expect(returnedText).toContain('最初の段落です');

  await page.keyboard.press('Control+Shift+o');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  const keyboardTargetText = await page.evaluate(() => {
    const node = window.getSelection()?.anchorNode;
    const el = node instanceof HTMLElement ? node : node?.parentElement;
    return el?.closest('h1,h2,h3,h4,h5,h6')?.textContent ?? '';
  });
  expect(keyboardTargetText).toBe('橋のたもと');
  expect(await editor.innerText()).toBe(initialText);
  await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'clean');
  await page.waitForTimeout(900);
  expect(writes).toBe(0);

  await page.keyboard.insertText('陽性対照');
  await waitSaved(page);
  expect(writes).toBeGreaterThan(0);
});

test('Escape restores scroll position and caret, respects IME composition, and shows empty state when no headings exist', async ({ browser }) => {
  await start();
  const page = await openPage(browser);
  const editor = page.locator('.ProseMirror');

  const midParagraph = editor.locator('p').nth(5);
  await midParagraph.scrollIntoViewIfNeeded();
  await midParagraph.click();
  const beforeScrollY = await page.evaluate(() => window.scrollY);
  const beforeBlockText = await page.evaluate(() => {
    const node = window.getSelection()?.anchorNode;
    const el = node instanceof HTMLElement ? node : node?.parentElement;
    return el?.closest('p')?.textContent ?? '';
  });
  expect(beforeScrollY).toBeGreaterThan(100);

  await page.keyboard.press('Meta+Shift+o');
  const dialog = page.getByRole('dialog', { name: '見出しへ移動' });
  await expect(dialog).toBeVisible();

  await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true })));
  await expect(dialog).toBeVisible();

  await page.evaluate(() => window.scrollTo(0, 0));
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  const afterScrollY = await page.evaluate(() => window.scrollY);
  expect(Math.abs(afterScrollY - beforeScrollY)).toBeLessThanOrEqual(4);
  const afterBlockText = await page.evaluate(() => {
    const node = window.getSelection()?.anchorNode;
    const el = node instanceof HTMLElement ? node : node?.parentElement;
    return el?.closest('p')?.textContent ?? '';
  });
  expect(afterBlockText).toBe(beforeBlockText);
  await expect(editor).toBeFocused();

  await page.getByRole('button', { name: /朝の散歩/ }).click();
  await page.getByRole('dialog', { name: /原稿を開く/ }).getByRole('button', { name: /見出しなし原稿/ }).click();
  await expect(editor).toContainText('見出しのない短い原稿です');

  await page.keyboard.press('Meta+Shift+o');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('この原稿には見出しがありません')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('Cmd+O, Cmd+Shift+H, and Cmd+Shift+O stay mutually exclusive', async ({ browser }) => {
  await start();
  const page = await openPage(browser);
  const switcher = page.getByRole('dialog', { name: /原稿を開く/ });
  const search = page.getByRole('dialog', { name: '検索・置換' });
  const headings = page.getByRole('dialog', { name: '見出しへ移動' });

  await page.keyboard.press('Meta+Shift+o');
  await expect(headings).toBeVisible();
  await expect(switcher).toHaveCount(0);
  await expect(search).toHaveCount(0);

  await page.keyboard.press('Meta+o');
  await expect(switcher).toBeVisible();
  await expect(headings).toHaveCount(0);
  await expect(search).toHaveCount(0);

  await page.keyboard.press('Meta+Shift+o');
  await expect(headings).toBeVisible();
  await expect(switcher).toHaveCount(0);
  await expect(search).toHaveCount(0);

  await page.keyboard.press('Meta+Shift+h');
  await expect(search).toBeVisible();
  await expect(headings).toHaveCount(0);
  await expect(switcher).toHaveCount(0);

  await page.keyboard.press('Meta+Shift+o');
  await expect(headings).toBeVisible();
  await expect(search).toHaveCount(0);
  await expect(switcher).toHaveCount(0);

  await page.keyboard.press('Escape');
  await expect(headings).toHaveCount(0);
  await expect(search).toHaveCount(0);
  await expect(switcher).toHaveCount(0);
});

test('diff legend tracks changed paragraph count, explains the brass margin mark, hides at zero, and appears on completion', async ({ browser }) => {
  await start();
  const page = await openPage(browser);
  const editor = page.locator('.ProseMirror');
  const legendTrigger = page.locator('.diff-legend-trigger');

  await expect(legendTrigger).toHaveCount(0);

  const p0 = editor.locator('p').nth(0);
  await p0.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('追記一');
  await expect(legendTrigger).toHaveText('変更 1 か所');
  await expect(legendTrigger).not.toHaveAttribute('aria-controls');

  await legendTrigger.click();
  await expect(legendTrigger).toHaveAttribute('aria-controls', 'diff-legend-popover');
  const popover = page.locator('.diff-legend-popover');
  await expect(popover).toBeVisible();
  await expect(popover).toHaveText('朱色の下線＝元の原稿から変えた段落');

  const changedStyle = await editor.locator('[data-changed="true"]').first().evaluate(el => ({
    bg: getComputedStyle(el).backgroundColor,
    shadow: getComputedStyle(el).boxShadow,
    before: getComputedStyle(el, '::before').content,
  }));
  expect(changedStyle.bg).not.toBe('rgba(0, 0, 0, 0)');
  expect(changedStyle.shadow).toContain('inset');
  expect(changedStyle.before).toBe('none');

  const p1 = editor.locator('p').nth(1);
  await p1.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('追記二');
  await expect(legendTrigger).toHaveText('変更 2 か所');

  for (let i = 0; i < 3; i++) await page.keyboard.press('Backspace');
  await expect(legendTrigger).toHaveText('変更 1 か所');
  await p0.click();
  await page.keyboard.press('End');
  for (let i = 0; i < 3; i++) await page.keyboard.press('Backspace');
  await expect(legendTrigger).toHaveCount(0);
  await expect(popover).toHaveCount(0);

  await p0.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('確定用');
  await expect(legendTrigger).toHaveText('変更 1 か所');
  await waitSaved(page);

  await page.getByRole('button', { name: '編集を完了' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await expect(page.getByRole('heading', { name: '編集が完了しました' })).toBeVisible();
  await expect(page.getByTestId('diff-passage')).toHaveCount(1);
  await expect(page.locator('.completion-legend')).toHaveCount(0);
  await expect(legendTrigger).toHaveCount(0);

  await page.getByRole('button', { name: '次の原稿を編集 →' }).click();
  await expect(editor).toContainText('見出しのない短い原稿です');
  await page.getByRole('button', { name: '編集を完了' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await expect(page.getByText('文章を変えずに編集を完了しました。')).toBeVisible();
  await expect(page.locator('.completion-legend')).toHaveCount(0);
});

test('English UI (?lang=en) supports heading jump and diff legend in editing and completion', async ({ browser }) => {
  await start();
  const page = await openPage(browser, '?lang=en');
  const editor = page.locator('.ProseMirror');

  await page.getByRole('button', { name: 'Editing menu' }).click();
  await page.getByRole('menuitem', { name: /Jump to heading/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Jump to heading' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('option', { name: '第三章 帰り道' }).click();
  await expect(dialog).toHaveCount(0);

  await page.keyboard.press('Meta+Shift+o');
  await expect(dialog.getByRole('button', { name: 'Back to previous position' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Back to previous position' }).click();
  await expect(dialog).toHaveCount(0);

  const legendTrigger = page.locator('.diff-legend-trigger');
  await expect(legendTrigger).toHaveCount(0);

  const p0 = editor.locator('p').nth(0);
  await p0.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' edited');
  await expect(legendTrigger).toHaveText('1 changed');
  await legendTrigger.click();
  await expect(page.locator('.diff-legend-popover')).toHaveText('Vermilion underline = paragraphs changed from the original');

  await p0.click();
  await page.keyboard.press('End');
  for (let i = 0; i < 7; i++) await page.keyboard.press('Backspace');
  await expect(legendTrigger).toHaveCount(0);
  await expect(page.locator('.diff-legend-popover')).toHaveCount(0);

  await p0.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' final');
  await expect(legendTrigger).toHaveText('1 changed');
  await waitSaved(page);

  await page.getByRole('button', { name: 'Finish editing' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Finish editing' }).click();
  await expect(page.getByRole('heading', { name: 'Editing finished' })).toBeVisible();
  await expect(page.getByTestId('diff-passage')).toHaveCount(1);
  await expect(page.locator('.completion-legend')).toHaveCount(0);
});

test('responsive viewports (1440, 820, 390) keep heading jump and diff legend free of horizontal overflow', async ({ browser }) => {
  await mkdir(EVIDENCE, { recursive: true });
  await start();
  const page = await openPage(browser, '', { width: 1440, height: 960 });
  const editor = page.locator('.ProseMirror');

  await editor.locator('p').first().click();
  await page.keyboard.insertText('幅検証');
  await expect(page.locator('.diff-legend-trigger')).toHaveText('変更 1 か所');
  await waitSaved(page);
  await page.evaluate(() => window.scrollTo(0, 0));

  for (const viewport of [
    { width: 1440, height: 960 },
    { width: 820, height: 1180 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);

    await page.locator('.diff-legend-trigger').click();
    const popover = page.locator('.diff-legend-popover');
    await expect(popover).toBeVisible();
    const legendOverflow = await page.evaluate(() => ({
      client: document.documentElement.clientWidth,
      scroll: document.documentElement.scrollWidth,
    }));
    expect(legendOverflow.scroll).toBeLessThanOrEqual(legendOverflow.client);
    const popBox = await popover.boundingBox();
    const saveBox = await page.locator('.save-state').boundingBox();
    expect(popBox).not.toBeNull();
    expect(saveBox).not.toBeNull();
    expect(popBox!.x).toBeGreaterThanOrEqual(0);
    expect(popBox!.x + popBox!.width).toBeLessThanOrEqual(viewport.width + 1);
    expect(popBox!.y).toBeGreaterThanOrEqual(saveBox!.y + saveBox!.height - 1);
    await page.screenshot({ path: path.join(EVIDENCE, `diff-legend-${viewport.width}.png`) });
    await page.keyboard.press('Escape');
    await expect(popover).toHaveCount(0);

    await page.keyboard.press('Meta+Shift+o');
    const dialog = page.getByRole('dialog', { name: '見出しへ移動' });
    await expect(dialog).toBeVisible();
    const headingOverflow = await page.evaluate(() => ({
      client: document.documentElement.clientWidth,
      scroll: document.documentElement.scrollWidth,
    }));
    expect(headingOverflow.scroll).toBeLessThanOrEqual(headingOverflow.client);
    const dlgBox = await dialog.boundingBox();
    expect(dlgBox).not.toBeNull();
    expect(dlgBox!.x).toBeGreaterThanOrEqual(0);
    expect(dlgBox!.x + dlgBox!.width).toBeLessThanOrEqual(viewport.width + 1);
    const listOverflow = await dialog.locator('.heading-jump-list').evaluate(el => ({
      client: el.clientWidth,
      scroll: el.scrollWidth,
    }));
    expect(listOverflow.scroll).toBeLessThanOrEqual(listOverflow.client);
    await page.screenshot({ path: path.join(EVIDENCE, `heading-jump-${viewport.width}.png`) });
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  }
});

test('return to origin maps bookmark across edits made before the origin and scrolls it into view', async ({ browser }) => {
  await start();
  const page = await openPage(browser);
  const editor = page.locator('.ProseMirror');

  const lastParagraph = editor.locator('p').last();
  await lastParagraph.scrollIntoViewIfNeeded();
  await lastParagraph.click();
  const originText = await page.evaluate(() => {
    const node = window.getSelection()?.anchorNode;
    const el = node instanceof HTMLElement ? node : node?.parentElement;
    return el?.closest('p')?.textContent ?? '';
  });
  expect(originText).toContain('玄関の前に着いたころには');

  await page.keyboard.press('Meta+Shift+o');
  const dialog = page.getByRole('dialog', { name: '見出しへ移動' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('option', { name: '朝の散歩' }).click();
  await expect(dialog).toHaveCount(0);

  await page.keyboard.press('End');
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Enter');
    await page.keyboard.insertText(`追加段落${i + 1}：見出しの直後に長い段落を複数差し込んで元の段落の文書オフセットと縦位置を大きくずらします。`);
  }

  await page.keyboard.press('Meta+Shift+o');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '元の位置へ戻る' }).click();
  await expect(dialog).toHaveCount(0);

  const restoredText = await page.evaluate(() => {
    const node = window.getSelection()?.anchorNode;
    const el = node instanceof HTMLElement ? node : node?.parentElement;
    return el?.closest('p')?.textContent ?? '';
  });
  expect(restoredText).toContain('玄関の前に着いたころには');
  await expect(editor).toBeFocused();

  const headerBottom = await page.locator('.top').evaluate(el => el.getBoundingClientRect().bottom);
  const lastBox = await lastParagraph.boundingBox();
  expect(lastBox).not.toBeNull();
  expect(lastBox!.y).toBeGreaterThanOrEqual(headerBottom - 1);
  expect(lastBox!.y).toBeLessThan(640);
});

test('Escape preserves NodeSelection on a horizontal rule', async ({ browser }) => {
  const hrArticle = [
    '# 区切りのある原稿',
    '',
    '上の段落です。',
    '',
    '---',
    '',
    '## 次の節',
    '',
    '下の段落です。',
    '',
  ].join('\n');
  await start([
    { id: 'hr-doc', title: '区切りのある原稿', medium: 'Zenn', version: 'draft', source: 'hr-doc.md', markdown: hrArticle },
  ]);
  const page = await openPage(browser);
  const editor = page.locator('.ProseMirror');

  const hr = editor.locator('hr');
  await hr.click();
  await expect(editor.locator('hr.ProseMirror-selectednode')).toHaveCount(1);

  await page.keyboard.press('Meta+Shift+o');
  const dialog = page.getByRole('dialog', { name: '見出しへ移動' });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  await expect(editor.locator('hr.ProseMirror-selectednode')).toHaveCount(1);
});

test('Cmd+Shift+H on a readonly draft does not discard heading jump origin before Escape', async ({ browser }) => {
  const readonlyArticle = [
    LONG_ARTICLE,
    '',
    '[参考]: https://example.com/a',
    '[参考]: https://example.com/b',
    '',
  ].join('\n');
  await start([
    { id: 'ro-long', title: '読み取り専用の長文', medium: 'Zenn', version: 'draft', source: 'ro-long.md', markdown: readonlyArticle },
  ]);
  const page = await openPage(browser);
  const editor = page.locator('.ProseMirror');
  await expect(page.locator('.unsupported')).toBeVisible();
  await expect(editor).toHaveAttribute('contenteditable', 'false');

  await editor.locator('p').nth(6).scrollIntoViewIfNeeded();
  const beforeScrollY = await page.evaluate(() => window.scrollY);
  expect(beforeScrollY).toBeGreaterThan(150);

  await page.keyboard.press('Meta+Shift+o');
  const dialog = page.getByRole('dialog', { name: '見出しへ移動' });
  await expect(dialog).toBeVisible();

  await page.keyboard.press('Meta+Shift+h');
  await expect(dialog).toBeVisible();
  await expect(page.getByRole('dialog', { name: '検索・置換' })).toHaveCount(0);

  await page.evaluate(() => window.scrollTo(0, 0));
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  const afterScrollY = await page.evaluate(() => window.scrollY);
  expect(Math.abs(afterScrollY - beforeScrollY)).toBeLessThanOrEqual(4);
});

test('clicking the heading jump backdrop restores focus so typing works immediately', async ({ browser }) => {
  await start();
  const page = await openPage(browser);
  const editor = page.locator('.ProseMirror');

  await editor.locator('p').first().click();
  await page.keyboard.press('Meta+Shift+o');
  const dialog = page.getByRole('dialog', { name: '見出しへ移動' });
  await expect(dialog).toBeVisible();

  await page.mouse.click(10, 10);
  await expect(dialog).toHaveCount(0);
  await expect(editor).toBeFocused();

  await page.keyboard.insertText('背景クリック後入力');
  await expect(editor).toContainText('背景クリック後入力');
});
