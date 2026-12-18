import { test, expect, type Page } from '@playwright/test';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createEditorServer } from '../../server.mjs';

// Answers to ⌘K that are not rewrites: a proposal to remove the selection, and advice to keep it as it is.
const fixture = path.resolve('test/fixtures/run');
const json = (value: unknown) => JSON.stringify(value);
const QUOTE = 'ネイティブの発音では、「キャット」というよりは「キャッ」と聞こえる場合が多いはず。これが英語の聞き取りの難しいポイントの一つでもあります。';
const ASK = '追加してみたけどこのぶんみゃくにはあんまり関係ないかな';
const MARKDOWN = `# 韻の話\n\n日本語の押韻は母音の響きで揃えるのが基本です。\n\n${QUOTE}\n\n「うみ（u-i）／つき（u-i）」のように母音の響きを揃える形が基本になります。\n`;
const WITHOUT = '# 韻の話\n\n日本語の押韻は母音の響きで揃えるのが基本です。\n\n「うみ（u-i）／つき（u-i）」のように母音の響きを揃える形が基本になります。\n';
const REMOVE_WHY = '前後は日本語の押韻の話なので、英語の聞き取りの一文は流れから外れています。削除をおすすめします。';
const KEEP_WHY = '英語との対比として、日本語の押韻が母音で揃う点を際立たせています。このまま残してよいです。';
const evidence = process.env.BRAGI_EVIDENCE_DIR;

async function setup(markdown = MARKDOWN) {
  const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
  const runs = new Map<string, { status: string; output: string }>();
  const posts: { body: { input: string }; runId: string }[] = [];
  const hermes = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    if (req.method === 'POST' && req.url === '/v1/runs') {
      const runId = `fake-answer-${posts.length + 1}`;
      posts.push({ body: JSON.parse(Buffer.concat(chunks).toString()), runId }); runs.set(runId, { status: 'queued', output: '' });
      res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: runId, status: 'queued' })); return;
    }
    const match = req.url?.match(/^\/v1\/runs\/(fake-answer-\d+)$/);
    if (req.method === 'GET' && match) { const run = runs.get(match[1])!; res.writeHead(200, { 'content-type': 'application/json' }); res.end(json({ run_id: match[1], status: run.status, output: run.output })); return; }
    res.writeHead(404); res.end();
  });
  await new Promise<void>(resolve => hermes.listen(0, '127.0.0.1', () => resolve()));
  process.env.BRAGI_HERMES_API_URL = `http://127.0.0.1:${(hermes.address() as import('node:net').AddressInfo).port}`;
  process.env.BRAGI_HERMES_API_KEY = 'fake';
  const tmp = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), 'wle-inline-answers-'));
  const run = path.join(tmp, 'run'); await cp(fixture, run, { recursive: true });
  const listing = JSON.parse(await readFile(path.join(run, 'editor-targets.json'), 'utf8'));
  listing.targets = [{ id: 'inline-sample', title: 'Inline sample', medium: 'Synthetic', version: 'test', source: '05_final/inline-sample.md' }];
  await writeFile(path.join(run, 'editor-targets.json'), json(listing));
  await writeFile(path.join(run, '05_final/inline-sample.md'), markdown);
  const server = await createEditorServer({ run, port: 0 });
  const origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  let agentOpen = true;
  const stopAgent = () => new Promise<void>(resolve => { if (!agentOpen) return resolve(); agentOpen = false; hermes.closeAllConnections(); hermes.close(() => resolve()); });
  return {
    origin, posts, runs, stopAgent,
    answer(output: unknown) { const item = posts.at(-1)!; runs.get(item.runId)!.status = 'completed'; runs.get(item.runId)!.output = typeof output === 'string' ? output : json(output); },
    async close() {
      await new Promise<void>(resolve => server.close(() => resolve()));
      await stopAgent();
      await rm(tmp, { recursive: true, force: true });
      if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = oldUrl;
      if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = oldKey;
    },
  };
}

async function select(page: Page, from: string, to = from) {
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await page.evaluate(([start, end]) => {
    const root = document.querySelector('.ProseMirror') as HTMLElement;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let a: [Node, number] | null = null, b: [Node, number] | null = null, node: Node | null;
    while ((node = walker.nextNode())) {
      const text = node.textContent!;
      if (!a && text.includes(start)) a = [node, text.indexOf(start)];
      if (!b && text.includes(end)) b = [node, text.indexOf(end) + end.length];
    }
    if (!a || !b) throw new Error('Text not found');
    const range = document.createRange(); range.setStart(a[0], a[1]); range.setEnd(b[0], b[1]);
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range); root.focus();
  }, [from, to]);
}

async function ask(page: Page, request: string) {
  await page.getByRole('textbox', { name: '書き直しの指示' }).fill(request);
  await page.getByRole('button', { name: '送る' }).click();
}

const savedMarkdown = async (page: Page, origin: string) => (await (await page.request.get(`${origin}/api/drafts/inline-sample`)).json()).state.markdown as string;
const dialogOf = (page: Page) => page.getByRole('dialog', { name: '書き直しの依頼' });

function watchErrors(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  return errors;
}

async function shoot(page: Page, name: string) {
  if (!evidence) return;
  await mkdir(evidence, { recursive: true });
  await page.screenshot({ path: path.join(evidence, name) });
}

async function cardFits(page: Page) {
  const box = await page.evaluate(() => { const card = document.querySelector('.inline-request')!.getBoundingClientRect(); return { left: card.left, right: card.right, scroll: document.documentElement.scrollWidth, width: window.innerWidth }; });
  expect(box.left).toBeGreaterThanOrEqual(0);
  expect(box.right).toBeLessThanOrEqual(box.width);
  expect(box.scroll).toBeLessThanOrEqual(box.width);
}

for (const scheme of ['dark', 'light'] as const) {
  test(`a removal answer (${scheme}) shows the struck selection and the reason, removes the paragraph on 削除を採る, and ⌘Z restores it`, async ({ page }) => {
    const app = await setup();
    const errors = watchErrors(page);
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(`${app.origin}/`);
      await select(page, QUOTE);
      await page.keyboard.press('Meta+k');
      await ask(page, ASK);
      await expect.poll(() => app.posts.length).toBe(1);
      expect(app.posts[0].body.input).toContain('set "replacement" to ""');
      app.answer('```json\n' + json({ quote: QUOTE, replacement: '', rationale: REMOVE_WHY }) + '\n```');
      const dialog = dialogOf(page);
      await expect(dialog.getByTestId('inline-answer-label')).toHaveText('削除の提案');
      await expect(dialog.getByTestId('inline-diff-row').locator('del')).toHaveText(QUOTE);
      await expect(dialog.getByTestId('inline-diff-row').locator('ins')).toHaveCount(0);
      await expect(dialog.getByTestId('inline-rationale')).toHaveText(REMOVE_WHY);
      await expect(dialog.locator('.inline-request-error')).toHaveCount(0);
      expect(await dialog.getByTestId('inline-diff-row').locator('del').evaluate(el => getComputedStyle(el).textDecorationLine)).toBe('line-through');
      await cardFits(page);
      await shoot(page, `cmdk-delete-${scheme}-1440.png`);
      await dialog.getByRole('button', { name: '削除を採用' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(page.locator('.ProseMirror')).not.toContainText('ネイティブ');
      expect(await page.locator('.ProseMirror p').evaluateAll(ps => ps.filter(p => !p.textContent!.trim()).length)).toBe(0);
      await expect.poll(() => savedMarkdown(page, app.origin), { timeout: 8000 }).toBe(WITHOUT);
      await page.keyboard.press('Meta+z');
      await expect(page.locator('.ProseMirror')).toContainText(QUOTE);
      await expect.poll(() => savedMarkdown(page, app.origin), { timeout: 8000 }).toBe(MARKDOWN);
      expect(errors).toEqual([]);
    } finally { await app.close(); }
  });
}

test('keep-as-is advice shows the answer without a diff or 採る, 頼み直す asks again, and 閉じる leaves the text alone', async ({ page }) => {
  const app = await setup();
  const errors = watchErrors(page);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto(`${app.origin}/`);
    await select(page, QUOTE);
    await page.keyboard.press('Meta+k');
    await ask(page, ASK);
    await expect.poll(() => app.posts.length).toBe(1);
    app.answer({ quote: QUOTE, replacement: QUOTE, rationale: KEEP_WHY });
    const dialog = dialogOf(page);
    await expect(dialog.getByTestId('inline-answer-label')).toHaveText('そのまま残す提案');
    await expect(dialog.getByTestId('inline-rationale')).toHaveText(KEEP_WHY);
    await expect(dialog.locator('.inline-diff')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: '採用' })).toHaveCount(0);
    await expect(dialog.locator('.inline-request-error')).toHaveCount(0);
    await expect(page.locator('.suggestion-item')).toHaveCount(0);
    await cardFits(page);
    await shoot(page, 'cmdk-advice-dark-1440.png');
    await dialog.getByRole('button', { name: 'もう一度依頼' }).click();
    await expect(page.getByRole('textbox', { name: '書き直しの指示' })).toHaveValue(ASK);
    await ask(page, 'じゃあ短くして');
    await expect.poll(() => app.posts.length).toBe(2);
    app.answer({ quote: QUOTE, replacement: QUOTE, rationale: KEEP_WHY });
    await expect(dialog.getByTestId('inline-rationale')).toHaveText(KEEP_WHY);
    await dialog.locator('.inline-actions').getByRole('button', { name: '閉じる' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.inline-target')).toHaveCount(0);
    expect(await savedMarkdown(page, app.origin)).toBe(MARKDOWN);
    expect(errors).toEqual([]);
  } finally { await app.close(); }
});

test('a multi-paragraph answer that removes one paragraph applies in one step and one ⌘Z brings it back', async ({ page }) => {
  const app = await setup();
  try {
    await page.goto(`${app.origin}/`);
    await select(page, '日本語の押韻は', 'ポイントの一つでもあります。');
    await page.keyboard.press('Meta+k');
    await expect(dialogOf(page)).toContainText('2 段落にまたがる依頼');
    await ask(page, ASK);
    await expect.poll(() => app.posts.length).toBe(1);
    app.answer({ spans: ['日本語の押韻は母音の響きで揃えるのが基本です。', ''], rationale: REMOVE_WHY });
    const dialog = dialogOf(page);
    await expect(dialog.getByTestId('inline-rationale')).toHaveText(REMOVE_WHY);
    await dialog.getByRole('button', { name: '採用' }).click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(() => savedMarkdown(page, app.origin), { timeout: 8000 }).toBe(WITHOUT);
    await page.keyboard.press('Meta+z');
    await expect.poll(() => savedMarkdown(page, app.origin), { timeout: 8000 }).toBe(MARKDOWN);
  } finally { await app.close(); }
});

test('the removal card fits a 390px screen', async ({ page }) => {
  const app = await setup();
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${app.origin}/`);
    await select(page, QUOTE);
    await page.keyboard.press('Meta+k');
    await ask(page, ASK);
    await expect.poll(() => app.posts.length).toBe(1);
    app.answer({ quote: QUOTE, replacement: '', rationale: REMOVE_WHY });
    await expect(dialogOf(page).getByTestId('inline-rationale')).toHaveText(REMOVE_WHY);
    await cardFits(page);
    await shoot(page, 'cmdk-delete-390.png');
  } finally { await app.close(); }
});

test('an agent that cannot be reached reads as a calm hint instead of a raw fetch error', async ({ page }) => {
  const app = await setup();
  try {
    await page.goto(`${app.origin}/`);
    await app.stopAgent();
    await select(page, QUOTE);
    await page.keyboard.press('Meta+k');
    await ask(page, ASK);
    const error = dialogOf(page).locator('.inline-request-error');
    await expect(error).toHaveText('エージェントに接続できませんでした。設定で接続先を確認してもう一度試してください。');
    await expect(error).not.toContainText('fetch failed');
  } finally { await app.close(); }
});
