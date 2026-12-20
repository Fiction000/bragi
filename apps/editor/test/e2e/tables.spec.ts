import { test, expect, type Page } from '@playwright/test';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';

// Tables as the writer meets them: aligned columns, flat rules, a wide table that scrolls on its own, row and column
// tools, and the agent's proposals (section review and ⌘K) landing inside cells without disturbing the table.
const fixture = path.resolve('test/fixtures/run');
const evidence = process.env.BRAGI_EVIDENCE_DIR || path.join('test-results', 'evidence');
const ARTICLE = [
  '# 表の記事',
  '',
  '本文です。',
  '',
  '| 左 | 中 | 右 |',
  '| :-- | :-: | --: |',
  '| りんご | 二個 | 120円 |',
  '| みかん | 三個 | 90円 |',
  '',
  '| 一月 | 二月 | 三月 | 四月 | 五月 | 六月 | 七月 | 八月 |',
  '| --- | --- | --- | --- | --- | --- | --- | --- |',
  '| 長い説明の入った列です | 二 | 三 | 四 | 五 | 六 | 七 | 八 |',
  '',
  '末尾の段落',
  '',
].join('\n');

// A stand-in for the Messages API: the editor's agent is pointed at it, and each test says what it answers.
type Answer = (prompt: string) => unknown;
let answer: Answer = () => ({});
const prompts: string[] = [];
let temp: string, run: string, agent: http.Server, server: Awaited<ReturnType<typeof createEditorServer>>;
const saved: Record<string, string | undefined> = {};
const FAKE_KEY = 'e2e-fake-key';
const ENV = ['BRAGI_AGENT', 'BRAGI_ANTHROPIC_API_KEY', 'BRAGI_ANTHROPIC_BASE_URL'] as const;

test.beforeEach(async () => {
  prompts.length = 0;
  agent = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk as Buffer);
    if (req.method !== 'POST' || req.url !== '/v1/messages') { res.writeHead(404); res.end(); return; }
    const prompt = JSON.parse(Buffer.concat(chunks).toString()).messages.at(-1).content as string;
    prompts.push(prompt);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(answer(prompt)) }], stop_reason: 'end_turn' }));
  });
  await new Promise<void>(resolve => agent.listen(0, '127.0.0.1', resolve));
  for (const key of ENV) saved[key] = process.env[key];
  Object.assign(process.env, { BRAGI_AGENT: 'anthropic', BRAGI_ANTHROPIC_API_KEY: FAKE_KEY, BRAGI_ANTHROPIC_BASE_URL: `http://127.0.0.1:${(agent.address() as { port: number }).port}` });
  await mkdir(evidence, { recursive: true });
  temp = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), 'bragi-tables-'));
  run = path.join(temp, 'run');
  await cp(fixture, run, { recursive: true });
  await writeFile(path.join(run, '05_final/tables.md'), ARTICLE);
  await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify({ targets: [{ id: 'tables', title: '表の記事', medium: 'note', version: 'draft', source: '05_final/tables.md' }] }));
  server = await createEditorServer({ run, port: 0 });
});

test.afterEach(async () => {
  await new Promise(resolve => server.close(resolve));
  await new Promise(resolve => agent.close(resolve));
  await rm(temp, { recursive: true, force: true });
  for (const key of ENV) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
});

const editor = (page: Page) => page.locator('.ProseMirror');
const file = () => readFile(path.join(run, '05_final/editor/tables/nat-final.md'), 'utf8');
const settled = (page: Page) => expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 8000 });
async function open(page: Page) {
  await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/`);
  await expect(editor(page)).toHaveAttribute('contenteditable', 'true');
  await expect(editor(page)).toContainText('末尾の段落');
}
async function select(page: Page, exact: string) {
  await page.evaluate(text => {
    const root = document.querySelector('.ProseMirror')!;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.textContent!.indexOf(text);
      if (at < 0) continue;
      const range = document.createRange(); range.setStart(node, at); range.setEnd(node, at + text.length);
      const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range); (root as HTMLElement).focus(); return;
    }
    throw new Error(`Text not found: ${text}`);
  }, exact);
}

for (const scheme of ['light', 'dark'] as const) {
  test(`columns keep their alignment, and the rules are flat: under the header and between rows only (${scheme})`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: scheme });
    await open(page);
    const style = await page.evaluate(() => {
      const table = document.querySelector('.ProseMirror table')!;
      const resolve = (value: string) => { const probe = document.createElement('span'); probe.style.color = value; document.body.append(probe); const color = getComputedStyle(probe).color; probe.remove(); return color; };
      const resolveFont = (value: string) => { const probe = document.createElement('span'); probe.style.fontFamily = value; document.body.append(probe); const fam = getComputedStyle(probe).fontFamily; probe.remove(); return fam; };
      const cell = (el: Element) => { const s = getComputedStyle(el); return { align: s.textAlign, bottom: `${s.borderBottomWidth} ${s.borderBottomStyle} ${s.borderBottomColor}`, top: s.borderTopWidth, weight: s.fontWeight, size: s.fontSize, color: s.color }; };
      const wrapper = getComputedStyle(table.closest('.tableWrapper')!), own = getComputedStyle(table);
      return {
        header: [...table.querySelectorAll('th')].map(cell),
        body: [...table.querySelectorAll('td')].map(cell),
        frame: { tableTop: own.borderTopWidth, wrapperTop: wrapper.borderTopWidth, wrapperShadow: wrapper.boxShadow, family: own.fontFamily },
        sans: resolveFont('var(--font-sans)'),
        muted: resolve('var(--ink-muted)'), border: resolve('var(--border)'), strong: resolve('var(--ink-strong)'),
      };
    });
    expect(style.header.map(cell => cell.align)).toEqual(['left', 'center', 'right']);
    expect(style.body.slice(0, 3).map(cell => cell.align)).toEqual(['left', 'center', 'right']);
    for (const cell of style.header) expect(cell).toMatchObject({ bottom: `1px solid ${style.muted}`, top: '0px', weight: '500', size: '15px', color: style.strong });
    for (const cell of style.body) expect(cell).toMatchObject({ bottom: `1px solid ${style.border}`, top: '0px', size: '15px' });
    expect(style.frame).toMatchObject({ tableTop: '0px', wrapperTop: '0px', wrapperShadow: 'none' });
    expect(style.frame.family.replace(/\s/g, '')).toBe(style.sans.replace(/\s/g, ''));
    await editor(page).locator('table').first().scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(evidence, `tables-${scheme}-1440.png`) });
  });
}

test('at 390px a wide table scrolls inside its own wrapper, and nothing around it scrolls or clips sideways', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  const wide = editor(page).locator('.tableWrapper').nth(1);
  await wide.scrollIntoViewIfNeeded();
  const layout = await wide.evaluate(wrapper => {
    const ancestors: { name: string; extra: number; overflow: string }[] = [];
    for (let el = wrapper.parentElement; el; el = el.parentElement) ancestors.push({ name: `${el.tagName.toLowerCase()}.${el.className}`, extra: el.scrollWidth - el.clientWidth, overflow: getComputedStyle(el).overflowX });
    const box = wrapper.getBoundingClientRect();
    wrapper.scrollLeft = wrapper.scrollWidth;
    return { page: document.documentElement.scrollWidth - document.documentElement.clientWidth, scrolls: wrapper.scrollWidth > wrapper.clientWidth, moved: wrapper.scrollLeft > 0, overflow: getComputedStyle(wrapper).overflowX, left: box.left, right: box.right, ancestors };
  });
  expect(layout.page).toBe(0);
  expect(layout).toMatchObject({ scrolls: true, moved: true, overflow: 'auto' });
  expect(layout.left).toBeGreaterThanOrEqual(0);
  expect(layout.right).toBeLessThanOrEqual(390);
  // No ancestor holds content wider than itself: the table's width is not clipped away or scrolled by anything else.
  expect(layout.ancestors.filter(item => item.extra > 0)).toEqual([]);
  await page.screenshot({ path: path.join(evidence, 'tables-390.png') });
});

test('row and column tools add and remove rows and columns, and the file follows', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page);
  const table = editor(page).locator('table').first();
  const tools = page.locator('.writer-table-tools');
  await expect(tools).toHaveCount(0);
  await table.locator('td', { hasText: 'みかん' }).locator('p').click();
  await expect(tools).toBeVisible();
  await expect(tools.locator('button')).toHaveText(['行を追加', '列を追加', '行を削除', '列を削除']);
  // The tools stand above the table and cover none of its cells.
  const [toolsBox, tableBox] = await Promise.all([tools.boundingBox(), editor(page).locator('.tableWrapper').first().boundingBox()]);
  expect(toolsBox!.y + toolsBox!.height).toBeLessThanOrEqual(tableBox!.y);
  expect(toolsBox!.x).toBeCloseTo(tableBox!.x, 0);

  await tools.locator('[data-table-action="addRowAfter"]').click();
  await expect(table.locator('tr')).toHaveCount(4);
  await tools.locator('[data-table-action="addColumnAfter"]').click();
  await expect(table.locator('tr').first().locator('th')).toHaveCount(4);
  await settled(page);
  const grown = (await file()).split('\n').slice(4, 9);
  expect(grown).toHaveLength(5);
  for (const line of grown) expect(line.match(/(?<!\\)\|/g)).toHaveLength(5);
  // The new column gets its own delimiter; the others keep the ones the file wrote.
  expect(grown[1]).toBe('| :-- | --- | :-: | --: |');

  // Both additions go away, and the file is the original again.
  await table.locator('tr').last().locator('td').nth(1).click();
  await tools.locator('[data-table-action="deleteColumn"]').click();
  await table.locator('tr').last().locator('td').first().click();
  await tools.locator('[data-table-action="deleteRow"]').click();
  await expect(table.locator('tr')).toHaveCount(3);
  await settled(page);
  await expect.poll(file).toBe(ARTICLE);

  // Removing the first body row and the middle column.
  await table.locator('td', { hasText: 'りんご' }).locator('p').click();
  await tools.locator('[data-table-action="deleteRow"]').click();
  await table.locator('td', { hasText: '三個' }).locator('p').click();
  await tools.locator('[data-table-action="deleteColumn"]').click();
  await settled(page);
  await expect.poll(file).toBe(ARTICLE.replace('| 左 | 中 | 右 |\n| :-- | :-: | --: |\n| りんご | 二個 | 120円 |\n| みかん | 三個 | 90円 |', '| 左 | 右 |\n| :-- | --: |\n| みかん | 90円 |'));
  await page.screenshot({ path: path.join(evidence, 'tables-tools-1440.png') });
});

test('on a phone the table tools sit above the keyboard bar and stay inside the screen', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  try {
    await open(page);
    await editor(page).locator('td', { hasText: 'みかん' }).locator('p').tap();
    const tools = page.locator('.writer-table-tools.mobile');
    await expect(tools).toBeVisible();
    const box = (await tools.boundingBox())!;
    expect(box.height).toBe(44);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    await tools.locator('[data-table-action="addRowAfter"]').tap();
    await expect(editor(page).locator('table').first().locator('tr')).toHaveCount(4);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    await page.screenshot({ path: path.join(evidence, 'tables-tools-390.png') });
  } finally { await context.close(); }
});

test('a section review proposal in a cell and one in a paragraph are both taken, and the table stays a table', async ({ page }) => {
  answer = prompt => {
    const section = prompt.match(/section_id=(s-[a-f0-9]+)/)![1], sha = prompt.match(/section_sha=([a-f0-9]{64})/)![1];
    const finding = (id: string, quote: string, proposal: string) => ({ finding_id: id, section_id: section, base_revision: sha, anchor: { quote, occurrence: 1 }, category: 'auto', rationale: '言い換えます。', proposal, decision_required: false, source_refs: [] });
    return { findings: [finding('cell', '120円', '百二十円'), finding('para', '本文です。', '本文を書き直しました。')] };
  };
  await page.setViewportSize({ width: 1440, height: 1000 });
  await open(page);
  await expect(async () => { await editor(page).locator('> h1').hover(); await page.getByRole('button', { name: '「表の記事」の節をレビュー' }).click({ timeout: 2000 }); }).toPass({ timeout: 15_000 });
  const card = (id: string) => page.locator(`.review-card[data-finding-id="${id}"]`);
  await card('cell').getByRole('button', { name: '採用', exact: true }).click();
  await expect(editor(page).locator('td', { hasText: '百二十円' })).toHaveCount(1);
  await card('para').getByRole('button', { name: '採用', exact: true }).click();
  await expect(editor(page)).toContainText('本文を書き直しました。');
  await expect.poll(file).toBe(ARTICLE.replace('120円', '百二十円').replace('本文です。', '本文を書き直しました。'));
  await expect(editor(page).locator('table')).toHaveCount(2);
  // An accept reloads the document without the marks (as before this change); the next edit compares again, and the
  // table the review changed is marked while the untouched one is not.
  await editor(page).locator('p').last().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('。');
  await expect(editor(page).locator('.tableWrapper').first()).toHaveAttribute('data-changed', 'true');
  await expect(editor(page).locator('.tableWrapper').nth(1)).not.toHaveAttribute('data-changed', 'true');
  await expect(editor(page)).toHaveAttribute('contenteditable', 'true');
});

test('⌘K on a word in a cell proposes inside that cell, and taking it rewrites only that cell', async ({ page }) => {
  answer = () => ({ quote: 'みかん', replacement: '蜜柑', rationale: '漢字にそろえます。' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page);
  await select(page, 'みかん');
  await page.keyboard.press('Meta+k');
  const dialog = page.getByRole('dialog', { name: '書き直しの依頼' });
  await expect(dialog.locator('q')).toHaveText('みかん');
  await page.getByRole('textbox', { name: '書き直しの指示' }).fill('漢字にして');
  await page.getByRole('button', { name: '送る' }).click();
  await expect.poll(() => prompts.length).toBe(1);
  // The request carries the cell, not the rest of the table or the article.
  expect(prompts[0]).toContain('みかん');
  expect(prompts[0]).not.toContain('長い説明の入った列です');
  await expect(page.locator('.suggestion-item')).toContainText('みかん');
  await page.getByRole('button', { name: '採用', exact: true }).click();
  await expect(editor(page).locator('td', { hasText: '蜜柑' })).toHaveCount(1);
  await settled(page);
  await expect.poll(file).toBe(ARTICLE.replace('| みかん |', '| 蜜柑 |'));
});
