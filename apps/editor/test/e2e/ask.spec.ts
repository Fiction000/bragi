// 「尋ねる」 end to end: every way in (selection and image from the toolbar, ⌘⇧K, a section heading, the ⋯ menu), the
// Markdown answer, a follow-up, copy, the hand-off to ⌘K, and the promise underneath all of it: asking never saves,
// never touches the undo history or the change marks, and leaves every file of the draft as it was, read-only and
// finished drafts included. The races: close, switch, edit, ⌘K and a second question while an answer is on its way.
import { test, expect, type Browser, type BrowserContextOptions, type Page } from '@playwright/test';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createEditorServer } from '../../server.mjs';

const fixture = path.resolve('test/fixtures/run');
const evidence = process.env.BRAGI_EVIDENCE_DIR || path.join('test-results', 'evidence', 'ask');
const json = (value: unknown) => JSON.stringify(value);
const listen = (server: http.Server) => new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as import('node:net').AddressInfo).port)));
const ENV_KEYS = ['BRAGI_AGENT', 'BRAGI_HERMES_API_URL', 'BRAGI_HERMES_API_KEY', 'BRAGI_ANTHROPIC_API_KEY', 'BRAGI_ANTHROPIC_BASE_URL', 'BRAGI_AGENT_MODEL'];
// A 320×180 picture (sky over a river bank).
const PNG = (() => {
  const [width, height] = [320, 180];
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const at = y * (width * 3 + 1) + 1 + x * 3, bank = y > 110 - x / 8;
    rows.set(bank ? [74 + y / 6, 92 + y / 8, 70] : [180 - y / 2, 196 - y / 3, 222], at);
  }
  const chunk = (type: string, data: Buffer) => { const body = Buffer.concat([Buffer.from(type), data]); const out = Buffer.alloc(body.length + 8); out.writeUInt32BE(data.length); body.copy(out, 4); out.writeUInt32BE(zlib.crc32(body), body.length + 4); return out; };
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
})();

const BODY = '# 川沿い\n\n夕方、川沿いを歩きました。水面に空が残っていました。\n\n![川の写真](images/a.png)\n\n## 橋の下\n\n風が冷たくなりました。襟を立てて通り抜けました。\n';
// Saved once before the page opens, so the draft has a change mark, notes and suggestions files to keep as they are.
const EDITED = BODY.replace('襟を立てて通り抜けました。', '襟を立てて足早に通り抜けました。');
// Read-only: a reference defined twice cannot be written back (the second one is dropped on reading).
const READONLY = '# 読むだけ\n\n夕方、川沿いを歩きました。水面に空が残っていました。\n\n[参考]: https://example.com/a\n[参考]: https://example.com/b\n';
const ANSWER = '## 読みどころ\n\n本文の「水面に空が残っていました」が情景を支えています。\n\n- 色がある\n- 時間がわかる\n\n> 確かめられないこと: 季節\n\n<script>window.__asked = true</script>';
const FOLLOW = '結びは「通り抜けました」で、足取りが残ります。';

type Run = { status: string; output: string; input: string; session: string };
async function setup({ markdown = BODY, second = false, seed = true }: { markdown?: string; second?: boolean; seed?: boolean } = {}) {
  const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  const runs = new Map<string, Run>();
  const refuse = { next: false };
  const agent = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    // The agent cannot be reached: the connection drops before any answer.
    if (req.method === 'POST' && req.url === '/v1/runs' && refuse.next) { refuse.next = false; req.socket.destroy(); return; }
    if (req.method === 'POST' && req.url === '/v1/runs') {
      const runId = `fake-ask-${runs.size + 1}`;
      runs.set(runId, { status: 'queued', output: '', input: JSON.parse(Buffer.concat(chunks).toString()).input, session: String(req.headers['x-hermes-session-key'] ?? '') });
      res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: runId, status: 'queued' })); return;
    }
    const match = req.url?.match(/^\/v1\/runs\/(fake-ask-\d+)$/);
    if (req.method === 'GET' && match && runs.has(match[1])) { const run = runs.get(match[1])!; res.writeHead(200, { 'content-type': 'application/json' }); res.end(json({ run_id: match[1], status: run.status, output: run.output })); return; }
    res.writeHead(404); res.end();
  });
  const agentPort = await listen(agent);
  Object.assign(process.env, { BRAGI_AGENT: 'hermes', BRAGI_HERMES_API_URL: `http://127.0.0.1:${agentPort}`, BRAGI_HERMES_API_KEY: 'fake' });
  const tmp = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), 'wle-ask-e2e-'));
  const run = path.join(tmp, 'run'); await cp(fixture, run, { recursive: true });
  await mkdir(path.join(run, '05_final/images'), { recursive: true });
  await writeFile(path.join(run, '05_final/images/a.png'), PNG);
  const targets = [{ id: 'ask-sample', title: 'Ask sample', medium: 'Synthetic', version: 'test', source: '05_final/ask-sample.md' }];
  if (second) { targets.push({ id: 'other-sample', title: 'Other sample', medium: 'Synthetic', version: 'test', source: '05_final/other-sample.md' }); await writeFile(path.join(run, '05_final/other-sample.md'), '# 別の原稿\n\n別の原稿の本文です。\n'); }
  await writeFile(path.join(run, 'editor-targets.json'), json({ targets }));
  await writeFile(path.join(run, '05_final/ask-sample.md'), markdown);
  const server = await createEditorServer({ run, port: 0 });
  const origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  const draft = async () => (await (await fetch(`${origin}/api/drafts/ask-sample`)).json()) as { revision: string; state: { markdown: string } };
  if (seed) {
    const { revision } = await draft();
    const put = await fetch(`${origin}/api/drafts/ask-sample`, { method: 'PUT', headers: { 'content-type': 'application/json', origin }, body: json({ state: { markdown: markdown === BODY ? EDITED : markdown, notes: [] }, baseRevision: revision }) });
    expect(put.status).toBe(200);
  }
  const editorDir = path.join(run, '05_final/editor/ask-sample');
  const asks = () => [...runs.entries()].filter(([, item]) => item.input.startsWith("Answer the writer's question"));
  return {
    origin, url: `${origin}/?__test=1`, runs, run, draft, asks, refuse,
    async files() { const out: Record<string, string> = {}; for (const name of ['nat-final.md', 'nat-notes.json', 'suggestions.json', 'finished.json']) out[name] = await readFile(path.join(editorDir, name), 'utf8').catch(() => 'absent'); return out; },
    // Answers one run (by default the newest still waiting).
    async answer(output: string, which?: string) {
      await expect.poll(() => [...runs.values()].some(item => item.status === 'queued')).toBe(true);
      const id = which ?? [...runs.entries()].filter(([, item]) => item.status === 'queued').at(-1)![0];
      const item = runs.get(id)!; item.status = 'completed'; item.output = output;
    },
    async close() {
      await new Promise<void>(resolve => server.close(() => resolve()));
      await new Promise<void>(resolve => agent.close(() => resolve()));
      await rm(tmp, { recursive: true, force: true });
      for (const key of ENV_KEYS) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    },
  };
}
type App = Awaited<ReturnType<typeof setup>>;

const askDialog = (page: Page) => page.getByRole('dialog', { name: '質問' });
const mainEditor = (page: Page) => page.locator('.ProseMirror:not(.ask-answer-doc)');
const focusOwner = (page: Page) => page.evaluate(() => {
  const active = document.activeElement;
  if (!active || active === document.body) return 'body';
  if (active.closest('.ask-card')) return active.tagName === 'INPUT' ? 'ask-input' : 'ask-card';
  if (active.closest('.inline-request')) return active.tagName === 'INPUT' ? 'inline-input' : 'inline-card';
  if (active.closest('.ProseMirror')) return 'editor';
  return active.tagName.toLowerCase();
});

async function selectText(page: Page, exact: string, focus = true) {
  await expect(mainEditor(page)).toBeVisible();
  await page.evaluate(([text, focusIt]) => {
    const root = document.querySelector('.ProseMirror:not(.ask-answer-doc)') as HTMLElement;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const at = node.textContent!.indexOf(text as string);
      if (at < 0) continue;
      if (focusIt) root.focus();
      const range = document.createRange(); range.setStart(node, at); range.setEnd(node, at + (text as string).length);
      const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range); return;
    }
    throw new Error(`Text not found: ${text}`);
  }, [exact, focus] as const);
}

async function caretAfter(page: Page, exact: string) {
  await page.evaluate(text => {
    const root = document.querySelector('.ProseMirror:not(.ask-answer-doc)') as HTMLElement;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const at = node.textContent!.indexOf(text);
      if (at < 0) continue;
      root.focus();
      const range = document.createRange(); range.setStart(node, at + text.length); range.collapse(true);
      const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range); return;
    }
    throw new Error(`Text not found: ${text}`);
  }, exact);
}

// Everything a question must leave alone, read from the page and from disk.
async function invariants(page: Page, app: App) {
  return {
    save: await page.locator('[data-save-state]').getAttribute('data-save-state'),
    undo: await page.evaluate(() => (window as Window & { __bragiUndoDepth?: () => number }).__bragiUndoDepth?.() ?? -1),
    changed: await mainEditor(page).locator('[data-changed="true"]').count(),
    revision: (await app.draft()).revision,
    files: await app.files(),
  };
}

function watch(page: Page) {
  const puts: string[] = [], errors: string[] = [], askPolls: string[] = [];
  page.on('request', request => {
    if (request.method() === 'PUT' && /\/api\/drafts\//.test(request.url())) puts.push(request.url());
    if (request.method() === 'GET' && /\/api\/asks\/[a-f0-9]{32}/.test(request.url())) askPolls.push(request.url());
  });
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('pageerror', error => errors.push(error.message));
  return { puts, errors, askPolls };
}

async function open(page: Page, app: App) {
  await page.goto(app.url);
  await expect(mainEditor(page)).toBeVisible();
  await expect.poll(() => page.evaluate(() => typeof (window as Window & { __bragiUndoDepth?: unknown }).__bragiUndoDepth)).toBe('function');
  await expect(page.locator('[data-save-state]')).toHaveAttribute('data-save-state', 'clean');
}

async function askAndWait(page: Page, question: string) {
  const dialog = askDialog(page);
  await dialog.locator('.ask-input input').fill(question);
  await dialog.locator('.ask-input input').press('Enter');
  await expect(dialog.getByRole('status').filter({ hasText: '回答を作成中…' })).toBeVisible();
}

const flatCard = async (page: Page) => askDialog(page).evaluate(element => {
  const style = getComputedStyle(element), before = getComputedStyle(element, '::before'), after = getComputedStyle(element, '::after');
  return { shadow: style.boxShadow, radius: style.borderTopLeftRadius, top: style.borderTopWidth, left: style.borderLeftWidth, topColor: style.borderTopColor, leftColor: style.borderLeftColor, before: before.content, after: after.content };
});

test.beforeEach(async ({ context }) => { await context.grantPermissions(['clipboard-read', 'clipboard-write']); });

test('selection → answer → follow-up → copy → close: Markdown answer, floating card, and nothing about the draft changes', async ({ page }) => {
  const app = await setup();
  const seen = watch(page);
  try {
    await page.setViewportSize({ width: 1440, height: 960 });
    await open(page, app);
    // A real edit first, so the undo history is not empty; the question must leave it where it is.
    await caretAfter(page, '水面に空が残っていました。');
    await page.keyboard.type('あ');
    await expect(page.locator('[data-save-state]')).toHaveAttribute('data-save-state', 'saved');
    const before = await invariants(page, app);
    expect(before.undo).toBeGreaterThan(0);
    expect(before.changed).toBeGreaterThan(0);
    expect(before.files['nat-notes.json']).not.toBe('absent');
    expect(before.files['suggestions.json']).not.toBe('absent');
    seen.puts.length = 0;

    await selectText(page, '水面に空が残っていました');
    const tools = page.getByRole('toolbar', { name: '書式' });
    await expect(tools.locator('button')).toContainText(['書き直す', '質問']);
    await tools.getByRole('button', { name: '質問' }).click();
    const dialog = askDialog(page);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('ask-scope')).toHaveText('選んだ文');
    await expect(dialog.getByTestId('ask-no-edit')).toHaveText('本文は変わりません');
    await expect(dialog.getByTestId('ask-quote')).toHaveText('水面に空が残っていました');
    await expect(mainEditor(page).locator('.ask-target')).toHaveText('水面に空が残っていました');
    await expect.poll(() => focusOwner(page)).toBe('ask-input');
    const shadow = await page.evaluate(() => { const probe = document.body.appendChild(document.createElement('div')); probe.style.boxShadow = 'var(--shadow-md)'; const value = getComputedStyle(probe).boxShadow; probe.remove(); return value; });
    expect(shadow).not.toBe('none');
    expect(await flatCard(page)).toEqual({ shadow, radius: '2px', top: '1px', left: '1px', topColor: expect.any(String), leftColor: expect.any(String), before: 'none', after: 'none' });
    const flat = await flatCard(page);
    expect(flat.topColor).toBe(flat.leftColor);
    // Beside the text, in the right margin, level with the selection (ask-side.spec.ts measures it).
    const box = (await dialog.boundingBox())!, column = (await mainEditor(page).boundingBox())!;
    await expect(dialog).toHaveClass(/is-side/);
    expect(box.x).toBeGreaterThanOrEqual(column.x + column.width);
    await expect(dialog.locator('.ask-close svg')).toHaveCount(1);

    await askAndWait(page, 'この段落の主張は伝わる？');
    await expect(dialog.getByTestId('ask-elapsed')).toHaveText(/^\d+ 秒$/);
    await expect.poll(() => app.asks().length).toBe(1);
    expect(app.asks()[0][1].input).toContain('<target>\n水面に空が残っていました\n</target>');
    await app.answer(json({ answer: ANSWER }));
    const answer = dialog.getByTestId('ask-answer').first();
    await expect(answer.locator('h2')).toHaveText('読みどころ');
    await expect(answer.locator('li')).toHaveText(['色がある', '時間がわかる']);
    await expect(answer.locator('blockquote')).toContainText('確かめられないこと');
    await expect(dialog.locator('script')).toHaveCount(0);
    expect(await page.evaluate(() => (window as Window & { __asked?: boolean }).__asked)).toBeUndefined();
    await expect(answer.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'false');
    await expect.poll(() => focusOwner(page)).toBe('ask-input');

    await dialog.getByRole('textbox', { name: '続けて質問' }).fill('結びはどう？');
    await dialog.getByRole('textbox', { name: '続けて質問' }).press('Enter');
    await expect.poll(() => app.asks().length).toBe(2);
    expect(app.asks()[1][1].session).toBe(app.asks()[0][1].session);
    await app.answer(FOLLOW);
    await expect(dialog.locator('.ask-turn')).toHaveCount(2);
    await expect(dialog.getByTestId('ask-answer').nth(1)).toHaveText(FOLLOW);
    await dialog.getByRole('button', { name: 'コピー' }).click();
    await expect(dialog.getByRole('status').filter({ hasText: 'コピーしました' })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(FOLLOW);
    await dialog.locator('.ask-actions').getByRole('button', { name: '閉じる' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(mainEditor(page).locator('.ask-target')).toHaveCount(0);
    await expect.poll(() => focusOwner(page)).toBe('editor');

    await page.waitForTimeout(1200); // longer than the 800ms save delay: a save the question had scheduled would have run
    expect(seen.puts).toEqual([]);
    expect(await invariants(page, app)).toEqual(before);
    expect(seen.errors).toEqual([]);
  } finally { await app.close(); }
});

for (const kind of ['read-only', 'finished'] as const) {
  test(`a ${kind} draft can still be asked about, and stays exactly as it was`, async ({ page }) => {
    const app = await setup({ markdown: kind === 'read-only' ? READONLY : BODY });
    const seen = watch(page);
    try {
      if (kind === 'finished') {
        const { revision } = await app.draft();
        expect((await fetch(`${app.origin}/api/drafts/ask-sample/finish`, { method: 'POST', headers: { 'content-type': 'application/json', origin: app.origin }, body: json({ baseRevision: revision }) })).status).toBe(200);
      }
      await page.setViewportSize({ width: 1440, height: 960 });
      await page.goto(app.url);
      await expect.poll(() => page.evaluate(() => typeof (window as Window & { __bragiUndoDepth?: unknown }).__bragiUndoDepth)).toBe('function');
      if (kind === 'read-only') {
        await expect(page.locator('.unsupported'), 'the fixture must open read-only').toBeVisible();
        await expect(mainEditor(page)).toHaveAttribute('contenteditable', 'false');
      } else await expect(page.locator('.completion')).toBeVisible();
      const before = await invariants(page, app);
      if (kind === 'read-only') {
        // The text is selected on the page (the editor never takes focus): ⌘⇧K asks about it.
        await selectText(page, '水面に空が残っていました', false);
        await page.keyboard.press('Meta+Shift+k');
        await expect(askDialog(page).getByTestId('ask-scope')).toHaveText('選んだ文');
        await expect(askDialog(page).getByTestId('ask-quote')).toHaveText('水面に空が残っていました');
        await expect(askDialog(page).getByRole('button', { name: '書き直しを依頼' })).toBeDisabled();
      } else {
        await page.getByRole('button', { name: '編集メニュー' }).click();
        await page.getByRole('menuitem', { name: 'この原稿について質問' }).click();
        await expect(askDialog(page).getByTestId('ask-scope')).toHaveText('原稿全体');
        await expect(page.locator('.completion-column .ask-card.is-static')).toBeVisible();
        await expect(page.locator('.completion-column .ask-card.is-static')).toHaveCSS('box-shadow', 'none');
      }
      await askAndWait(page, 'この文の事実は確かめられる？');
      await app.answer(json({ answer: '本文だけでは確かめられません。' }));
      await expect(askDialog(page).getByTestId('ask-answer')).toHaveText('本文だけでは確かめられません。');
      if (kind === 'read-only') {
        await page.keyboard.press('Escape');
        await expect(askDialog(page)).toHaveCount(0);
        await page.getByRole('button', { name: '編集メニュー' }).click();
        await page.getByRole('menuitem', { name: 'この原稿について質問' }).click();
        await askAndWait(page, '全体の流れは？');
        await app.answer(json({ answer: '流れは自然です。' }));
        await expect(askDialog(page).getByTestId('ask-answer')).toHaveText('流れは自然です。');
      }
      await askDialog(page).getByRole('button', { name: '閉じる' }).first().click();
      await expect(askDialog(page)).toHaveCount(0);
      await page.waitForTimeout(1200);
      expect(seen.puts).toEqual([]);
      expect(await invariants(page, app)).toEqual(before);
      expect(seen.errors).toEqual([]);
    } finally { await app.close(); }
  });
}

test('ways in: an image from the toolbar, ⌘⇧K on a selection and on a bare caret, a section heading, the ⋯ menu', async ({ page }) => {
  const app = await setup();
  const seen = watch(page);
  try {
    await page.setViewportSize({ width: 1440, height: 960 });
    await open(page, app);
    const before = await invariants(page, app);
    const dialog = askDialog(page);

    // An image: the card shows its thumbnail, stands under the picture, and says honestly that it was not looked at.
    const picture = mainEditor(page).locator('.writer-image img');
    await expect.poll(() => picture.evaluate(img => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0)).toBe(true);
    await picture.click();
    await page.getByRole('toolbar', { name: '書式' }).getByRole('button', { name: '質問' }).click();
    await expect(dialog.getByTestId('ask-scope')).toHaveText('画像');
    await expect(dialog.getByTestId('ask-image-target').locator('img')).toBeVisible();
    const pictureBox = (await picture.boundingBox())!;
    await expect(dialog).toHaveClass(/is-side/);
    expect((await dialog.boundingBox())!.x).toBeGreaterThanOrEqual(pictureBox.x + pictureBox.width);
    await askAndWait(page, 'この写真は本文に合っている？');
    await expect.poll(() => app.asks().length).toBe(1);
    expect(app.asks()[0][1].input).toContain('Image file: images/a.png');
    await app.answer(json({ answer: '説明文から判断すると合っています。' }));
    await expect(dialog.getByTestId('ask-image-unseen')).toHaveText('画像の中身は見ていません');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    // ⌘⇧K: the selection, then (with only a caret) the whole article.
    await selectText(page, '襟を立てて');
    await page.keyboard.press('Meta+Shift+k');
    await expect(dialog.getByTestId('ask-scope')).toHaveText('選んだ文');
    await page.keyboard.press('Escape');
    await caretAfter(page, '風が冷たくなりました。');
    await page.keyboard.press('Meta+Shift+k');
    await expect(dialog.getByTestId('ask-scope')).toHaveText('原稿全体');
    await expect(mainEditor(page).locator('.ask-target')).toHaveCount(0);
    await page.keyboard.press('Escape');

    // A section, from beside its heading.
    await mainEditor(page).locator('h2').hover();
    await page.getByRole('button', { name: '「橋の下」の節について質問' }).click();
    await expect(dialog.getByTestId('ask-scope')).toHaveText('節: 橋の下');
    const heading = (await mainEditor(page).locator('h2').boundingBox())!;
    await expect(dialog).toHaveClass(/is-side/);
    expect((await dialog.boundingBox())!.x).toBeGreaterThanOrEqual(heading.x + heading.width);
    await askAndWait(page, 'この節の役割は？');
    await expect.poll(() => app.asks().length).toBe(2);
    expect(app.asks().at(-1)![1].input).toMatch(/The question is about the section "(## )?橋の下"\./);
    await app.answer(json({ answer: '場面転換です。' }));
    await expect(dialog.getByTestId('ask-answer')).toHaveText('場面転換です。');
    await dialog.getByRole('button', { name: '閉じる' }).first().click();

    // The ⋯ menu: the whole article.
    await page.getByRole('button', { name: '編集メニュー' }).click();
    await page.getByRole('menuitem', { name: 'この原稿について質問' }).click();
    await expect(dialog.getByTestId('ask-scope')).toHaveText('原稿全体');
    await expect(dialog.getByRole('button', { name: '書き直しを依頼' }), 'the whole article cannot become one ⌘K request').toHaveCount(0);
    await page.keyboard.press('Escape');

    await page.waitForTimeout(1200);
    expect(seen.puts).toEqual([]);
    expect(await invariants(page, app)).toEqual(before);
    expect(seen.errors).toEqual([]);
  } finally { await app.close(); }
});

test('「頼むに切り替える」 opens ⌘K on the same text with the question filled in; nothing changes until the writer sends and accepts', async ({ page }) => {
  const app = await setup();
  const seen = watch(page);
  try {
    await page.setViewportSize({ width: 1440, height: 960 });
    await open(page, app);
    const before = await invariants(page, app);
    await selectText(page, '夕方、川沿いを歩きました。');
    await page.keyboard.press('Meta+Shift+k');
    await askAndWait(page, 'もっと短くできる？');
    await app.answer(json({ answer: '「夕方、川沿いを歩いた。」とできます。直すなら「頼む」を使ってください。' }));
    await expect(askDialog(page).getByTestId('ask-answer')).toBeVisible();
    await askDialog(page).getByRole('button', { name: '書き直しを依頼' }).click();
    await expect(askDialog(page)).toHaveCount(0);
    const inline = page.getByRole('dialog', { name: '書き直しの依頼' });
    await expect(inline.getByRole('textbox', { name: '書き直しの指示' })).toHaveValue('もっと短くできる？');
    await expect(inline.locator('.inline-quote')).toHaveText('夕方、川沿いを歩きました。');
    await expect.poll(() => focusOwner(page)).toBe('inline-input');
    const asked = app.runs.size;
    await page.waitForTimeout(1200);
    expect(app.runs.size, 'the hand-off sends nothing by itself').toBe(asked);
    expect(seen.puts).toEqual([]);
    expect(await invariants(page, app)).toEqual(before);

    await inline.getByRole('button', { name: '送る' }).click();
    await expect.poll(() => app.runs.size).toBe(asked + 1);
    await app.answer(json({ quote: '夕方、川沿いを歩きました。', replacement: '夕方、川沿いを歩いた。', rationale: '短くしました。' }));
    const item = page.locator('.suggestion-item').filter({ hasText: '夕方、川沿いを歩いた。' });
    await expect(item).toBeVisible();
    await item.getByRole('button', { name: '採用' }).click();
    await expect(mainEditor(page)).toContainText('夕方、川沿いを歩いた。');
    await expect.poll(async () => (await app.draft()).state.markdown).toContain('夕方、川沿いを歩いた。');
    // Unlike the question, the accepted proposal is a real edit: it is saved.
    await expect.poll(() => seen.puts.length, { message: 'the accepted proposal is saved' }).toBeGreaterThan(0);
  } finally { await app.close(); }
});

// ---- Races ----------------------------------------------------------------------------------------------------------

test('race: closing while the answer is on its way drops it; focus returns to the text and polling stops', async ({ page }) => {
  const app = await setup();
  const seen = watch(page);
  try {
    await open(page, app);
    const before = await invariants(page, app);
    await selectText(page, '水面に空が残っていました');
    await page.keyboard.press('Meta+Shift+k');
    await askAndWait(page, '伝わる？');
    await askDialog(page).getByRole('button', { name: '閉じる' }).first().click();
    await expect(askDialog(page)).toHaveCount(0);
    await expect.poll(() => focusOwner(page)).toBe('editor');
    const polls = seen.askPolls.length;
    await app.answer(json({ answer: '遅れて届いた答え' }));
    await page.waitForTimeout(1600);
    await expect(askDialog(page)).toHaveCount(0);
    await expect(page.getByText('遅れて届いた答え')).toHaveCount(0);
    expect(seen.askPolls.length - polls, 'no poll after closing').toBeLessThanOrEqual(1);
    await expect(mainEditor(page).locator('.ask-target')).toHaveCount(0);
    expect(seen.puts).toEqual([]);
    expect(await invariants(page, app)).toEqual(before);
  } finally { await app.close(); }
});

test('race: closing while the question is still being started stops that run on the server, and the next question keeps its own', async ({ page }) => {
  const app = await setup();
  const deletes: string[] = [];
  page.on('response', response => {
    if (response.request().method() === 'DELETE' && response.status() === 200 && /\/api\/asks\//.test(response.url())) deletes.push(response.url());
  });
  // The server starts the first question, but its answer (the id to cancel) is held until the writer has moved on.
  let firstId = '', release = () => {};
  await page.route(/\/api\/asks$/, async route => {
    if (route.request().method() !== 'POST' || firstId) return route.continue();
    const response = await route.fetch();
    firstId = (await response.json()).id;
    await new Promise<void>(resolve => { release = resolve; });
    await route.fulfill({ response }).catch(() => {});
  });
  try {
    await open(page, app);
    await selectText(page, '水面に空が残っていました');
    await page.keyboard.press('Meta+Shift+k');
    await askDialog(page).locator('.ask-input input').fill('伝わる？');
    await askDialog(page).locator('.ask-input input').press('Enter');
    await expect.poll(() => firstId).not.toBe('');
    await askDialog(page).getByRole('button', { name: '閉じる' }).first().click();
    await expect(askDialog(page)).toHaveCount(0);
    await selectText(page, '水面に空が残っていました');
    await page.keyboard.press('Meta+Shift+k');
    const second = page.waitForResponse(response => /\/api\/asks$/.test(response.url()) && response.request().method() === 'POST');
    await askAndWait(page, 'もう一度');
    const secondId = (await (await second).json()).id;
    release();
    await expect.poll(() => deletes.some(url => url.includes(firstId)), 'the question started before the close is stopped').toBe(true);
    const first = await (await fetch(`${app.origin}/api/asks/${firstId}?target=ask-sample`)).json();
    expect(first.errorCode).toBe('cancelled');
    // The late answer did not take the newer question's place: closing now stops the newer one.
    await expect(askDialog(page).getByRole('status').filter({ hasText: '回答を作成中…' })).toBeVisible();
    await askDialog(page).getByRole('button', { name: '閉じる' }).first().click();
    await expect.poll(() => deletes.some(url => url.includes(secondId)), 'the newer question is the one cancelled').toBe(true);
  } finally { release(); await page.unrouteAll({ behavior: 'ignoreErrors' }); await app.close(); }
});

test('race: switching drafts while waiting closes the card and the late answer never shows in the new draft', async ({ page }) => {
  const app = await setup({ second: true });
  try {
    await open(page, app);
    await selectText(page, '水面に空が残っていました');
    await page.keyboard.press('Meta+Shift+k');
    await askAndWait(page, '伝わる？');
    await page.keyboard.press('Meta+o');
    await page.getByRole('dialog', { name: /原稿を開く/ }).getByText('Other sample').first().click();
    await expect(mainEditor(page)).toContainText('別の原稿の本文です。');
    await expect(askDialog(page)).toHaveCount(0);
    await app.answer(json({ answer: '前の原稿への答え' }));
    await page.waitForTimeout(1600);
    await expect(askDialog(page)).toHaveCount(0);
    await expect(page.getByText('前の原稿への答え')).toHaveCount(0);
    await expect(mainEditor(page).locator('.ask-target')).toHaveCount(0);
  } finally { await app.close(); }
});

test('race: editing the text while waiting keeps the answer, follows the highlight, and keeps focus in the text', async ({ page }) => {
  const app = await setup();
  try {
    await page.setViewportSize({ width: 1440, height: 960 });
    await open(page, app);
    await selectText(page, '水面に空が残っていました');
    await page.keyboard.press('Meta+Shift+k');
    await askAndWait(page, '伝わる？');
    // Typing before the target moves it; the highlight moves with it.
    await caretAfter(page, '夕方、');
    await page.keyboard.type('ふと');
    await expect(mainEditor(page).locator('.ask-target')).toHaveText('水面に空が残っていました');
    await app.answer(json({ answer: 'はい、伝わります。' }));
    await expect(askDialog(page).getByTestId('ask-answer')).toHaveText('はい、伝わります。');
    await expect.poll(() => focusOwner(page), 'the answer does not take the caret away').toBe('editor');
    await expect(askDialog(page).getByTestId('ask-target-changed')).toHaveCount(0);
    // Now the asked-about words themselves change.
    await caretAfter(page, '水面に空');
    await page.keyboard.press('Backspace');
    await expect(askDialog(page).getByTestId('ask-target-changed')).toHaveText('対象の文が変わりました');
    await expect(askDialog(page).getByTestId('ask-answer')).toHaveText('はい、伝わります。');
  } finally { await app.close(); }
});

test('race: opening ⌘K while waiting closes the question; its late answer does not bring the card back', async ({ page }) => {
  const app = await setup();
  try {
    await open(page, app);
    await selectText(page, '水面に空が残っていました');
    await page.keyboard.press('Meta+Shift+k');
    await askAndWait(page, '伝わる？');
    await selectText(page, '夕方、川沿いを歩きました。');
    await page.keyboard.press('Meta+k');
    const inline = page.getByRole('dialog', { name: '書き直しの依頼' });
    await expect(inline).toBeVisible();
    await expect(askDialog(page)).toHaveCount(0);
    await expect(mainEditor(page).locator('.ask-target')).toHaveCount(0);
    await app.answer(json({ answer: '届かないはずの答え' }));
    await page.waitForTimeout(1600);
    await expect(askDialog(page)).toHaveCount(0);
    await expect(inline).toBeVisible();
    await expect.poll(() => focusOwner(page)).toBe('inline-input');
    // And the other way: opening 「尋ねる」 closes ⌘K.
    await page.keyboard.press('Escape');
    await selectText(page, '夕方、川沿いを歩きました。');
    await page.keyboard.press('Meta+k');
    await expect(inline).toBeVisible();
    await mainEditor(page).focus();
    await selectText(page, '風が冷たくなりました。');
    await page.keyboard.press('Meta+Shift+k');
    await expect(askDialog(page)).toBeVisible();
    await expect(inline).toHaveCount(0);
    await expect(mainEditor(page).locator('.inline-target')).toHaveCount(0);
  } finally { await app.close(); }
});

test('race: a second question while the first is on its way; only the second answer is shown', async ({ page }) => {
  const app = await setup();
  try {
    await open(page, app);
    await selectText(page, '水面に空が残っていました');
    await page.keyboard.press('Meta+Shift+k');
    await askAndWait(page, '一つめの質問');
    await expect.poll(() => app.asks().length).toBe(1);
    const firstRun = app.asks()[0][0];
    await mainEditor(page).focus();
    await selectText(page, '風が冷たくなりました。');
    await page.keyboard.press('Meta+Shift+k');
    await expect(askDialog(page).getByTestId('ask-quote')).toHaveText('風が冷たくなりました。');
    await askAndWait(page, '二つめの質問');
    await expect.poll(() => app.asks().length).toBe(2);
    await app.answer(json({ answer: '一つめへの答え' }), firstRun);
    await page.waitForTimeout(1600);
    await expect(page.getByText('一つめへの答え')).toHaveCount(0);
    await expect(askDialog(page).getByRole('status').filter({ hasText: '回答を作成中…' })).toBeVisible();
    await app.answer(json({ answer: '二つめへの答え' }));
    await expect(askDialog(page).getByTestId('ask-answer')).toHaveText('二つめへの答え');
    await expect(askDialog(page).locator('.ask-turn')).toHaveCount(1);
    await expect(askDialog(page).locator('.ask-question')).toContainText('二つめの質問');
    await expect.poll(() => focusOwner(page)).toBe('ask-input');
  } finally { await app.close(); }
});

test('stop and retry: 「やめる」 puts the question back; a failure offers 「もう一度」 and an unreachable agent says so', async ({ page }) => {
  const app = await setup();
  try {
    await open(page, app);
    await caretAfter(page, '風が冷たくなりました。');
    await page.keyboard.press('Meta+Shift+k');
    await askAndWait(page, 'やめる質問');
    await askDialog(page).getByRole('button', { name: '停止' }).click();
    await expect(askDialog(page).locator('.ask-input input')).toHaveValue('やめる質問');
    await expect(askDialog(page).locator('.ask-turn')).toHaveCount(0);
    await app.answer(json({ answer: 'やめたあとの答え' }));
    await askDialog(page).locator('.ask-input input').press('Enter');
    await expect.poll(() => app.runs.size).toBe(2);
    const id = [...app.runs.keys()].at(-1)!;
    const run = app.runs.get(id)!; run.status = 'failed';
    await expect(askDialog(page).getByRole('alert')).toHaveText('回答を受け取れませんでした。');
    await askDialog(page).getByRole('button', { name: 'もう一度' }).click();
    await expect.poll(() => app.runs.size).toBe(3);
    await app.answer('');
    await expect(askDialog(page).getByRole('alert')).toHaveText('回答が空でした。もう一度質問してください。');
    await askDialog(page).getByRole('button', { name: 'もう一度' }).click();
    await app.answer('ふつうの文章の答え');
    await expect(askDialog(page).getByTestId('ask-answer')).toHaveText('ふつうの文章の答え');
    await expect(page.getByText('やめたあとの答え')).toHaveCount(0);
    // The agent cannot be reached: the card says so, and offers to try again.
    app.refuse.next = true;
    await askDialog(page).locator('.ask-input input').fill('届かない質問');
    await askDialog(page).locator('.ask-input input').press('Enter');
    await expect(askDialog(page).getByRole('alert')).toHaveText('エージェントに接続できませんでした。設定で接続先を確認してもう一度試してください。');
    await expect(askDialog(page).getByRole('button', { name: 'もう一度' })).toBeVisible();
  } finally { await app.close(); }
});

test('race: a section question whose lookup is still on its way is dropped by Escape, ⌘K, another question and Finish', async ({ page }) => {
  test.setTimeout(60_000);
  const app = await setup();
  const releases: (() => void)[] = [];
  let hold = false;
  // Hold the section lookup the trigger starts (only that one) until the test lets it go.
  await page.route(/\/api\/reviews\/sections/, async route => {
    if (!hold) { await route.continue().catch(() => {}); return; }
    hold = false;
    await new Promise<void>(resolve => releases.push(resolve));
    await route.continue().catch(() => {});
  });
  const askSection = async () => {
    const before = releases.length;
    const trigger = page.getByRole('button', { name: '「橋の下」の節について質問' });
    // The heading hover listener attaches once /api/reviews/enabled resolves; nudge the pointer so each retry fires mousemove.
    let attempt = 0;
    await expect(async () => {
      await mainEditor(page).locator('h2').hover({ position: { x: 8 + (attempt++ % 2) * 12, y: 8 } });
      await expect(trigger).toBeVisible({ timeout: 500 });
    }).toPass({ timeout: 10_000 });
    hold = true;
    await trigger.click();
    await expect.poll(() => releases.length).toBe(before + 1);
  };
  const letGo = async () => { releases.splice(0).forEach(release => release()); await page.waitForTimeout(800); };
  try {
    await page.setViewportSize({ width: 1440, height: 960 });
    await open(page, app);
    // Escape: the writer changed their mind before the card appeared.
    await askSection();
    await page.keyboard.press('Escape');
    await letGo();
    await expect(askDialog(page), 'Escape drops the pending section question').toHaveCount(0);
    // ⌘K: the request box stays, no question card takes its place.
    await askSection();
    await selectText(page, '夕方、川沿いを歩きました。');
    await page.keyboard.press('Meta+k');
    const inline = page.getByRole('dialog', { name: '書き直しの依頼' });
    await expect(inline).toBeVisible();
    await letGo();
    await expect(askDialog(page), '⌘K drops the pending section question').toHaveCount(0);
    await expect(inline).toBeVisible();
    await page.keyboard.press('Escape');
    // Another question: the newer card keeps its own target.
    await askSection();
    await selectText(page, '風が冷たくなりました。');
    await page.keyboard.press('Meta+Shift+k');
    await expect(askDialog(page).getByTestId('ask-scope')).toHaveText('選んだ文');
    await letGo();
    await expect(askDialog(page).getByTestId('ask-scope'), 'the late section lookup does not replace the newer question').toHaveText('選んだ文');
    await page.keyboard.press('Escape');
    // Finish: the finished screen opens no card by itself.
    await askSection();
    await page.getByRole('button', { name: '編集を完了' }).click();
    await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
    await expect(page.getByRole('heading', { name: '編集が完了しました' })).toBeVisible();
    await letGo();
    await expect(askDialog(page), 'finishing drops the pending section question').toHaveCount(0);
  } finally { releases.splice(0).forEach(release => release()); await page.unrouteAll({ behavior: 'ignoreErrors' }); await app.close(); }
});

test('Escape that ends an IME conversion in the Ask box keeps the card and its thread; a plain Escape closes it', async ({ page }) => {
  const app = await setup();
  try {
    await open(page, app);
    await selectText(page, '水面に空が残っていました');
    await page.keyboard.press('Meta+Shift+k');
    await askAndWait(page, '最初の質問');
    await app.answer(json({ answer: '最初の答え' }));
    const dialog = askDialog(page), input = dialog.locator('.ask-input input');
    await expect(dialog.getByTestId('ask-answer')).toHaveText('最初の答え');
    await input.fill('へんかん');
    for (const ime of [{ isComposing: true, keyCode: 27 }, { isComposing: false, keyCode: 229 }]) {
      await input.evaluate((element, { isComposing, keyCode }) => {
        const event = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true, isComposing });
        Object.defineProperty(event, 'keyCode', { get: () => keyCode });
        element.dispatchEvent(event);
      }, ime);
      await page.waitForTimeout(100);
      await expect(dialog, `IME Escape (${JSON.stringify(ime)}) keeps the card`).toBeVisible();
      await expect(dialog.locator('.ask-turn')).toHaveCount(1);
      await expect(input).toHaveValue('へんかん');
    }
    await input.press('Escape');
    await expect(dialog).toHaveCount(0);
  } finally { await app.close(); }
});

test('⌘⇧K on the finished screen asks about the whole article, never a selection left from before Finish', async ({ page }) => {
  const app = await setup();
  try {
    await page.setViewportSize({ width: 1440, height: 960 });
    await open(page, app);
    await selectText(page, '水面に空が残っていました');
    await page.getByRole('button', { name: '編集を完了' }).click();
    await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
    await expect(page.getByRole('heading', { name: '編集が完了しました' })).toBeVisible();
    await page.keyboard.press('Meta+Shift+k');
    const dialog = askDialog(page);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('ask-scope')).toHaveText('原稿全体');
    await expect(dialog.getByTestId('ask-quote')).toHaveCount(0);
    await expect(dialog.getByTestId('ask-image-target')).toHaveCount(0);
  } finally { await app.close(); }
});

test('race stress: 20 rounds of ask, then close or answer in either order, leave no card, no highlight and no save', async ({ page }) => {
  test.setTimeout(180_000);
  const app = await setup();
  const seen = watch(page);
  try {
    await open(page, app);
    const before = await invariants(page, app);
    for (let round = 0; round < 20; round++) {
      await selectText(page, round % 2 ? '水面に空が残っていました' : '風が冷たくなりました。');
      await page.keyboard.press('Meta+Shift+k');
      await askAndWait(page, `質問 ${round}`);
      const mode = round % 4;
      if (mode === 0) { await page.keyboard.press('Escape'); await app.answer(json({ answer: `遅れた ${round}` })); }
      else if (mode === 1) { await app.answer(json({ answer: `答え ${round}` })); await expect(askDialog(page).getByTestId('ask-answer')).toHaveText(`答え ${round}`); await page.keyboard.press('Escape'); }
      else if (mode === 2) { await askDialog(page).getByRole('button', { name: '停止' }).click(); await app.answer(json({ answer: `止めた ${round}` })); await page.keyboard.press('Escape'); }
      else { await app.answer(json({ answer: `同時 ${round}` })); await page.keyboard.press('Escape'); }
      await expect(askDialog(page)).toHaveCount(0);
      await expect(mainEditor(page).locator('.ask-target')).toHaveCount(0);
    }
    await page.waitForTimeout(1600);
    await expect(askDialog(page)).toHaveCount(0);
    await expect(page.getByText(/^(遅れた|止めた|同時) \d+$/)).toHaveCount(0);
    expect(seen.puts).toEqual([]);
    expect(await invariants(page, app)).toEqual(before);
    expect(seen.errors).toEqual([]);
  } finally { await app.close(); }
});

// ---- Every screen ------------------------------------------------------------------------------------------------

const noOverflow = (page: Page) => page.evaluate(() => {
  const card = document.querySelector('.ask-card')!.getBoundingClientRect();
  return { page: document.documentElement.scrollWidth <= window.innerWidth, card: card.left >= -0.5 && card.right <= window.innerWidth + 0.5, inner: [...document.querySelectorAll('.ask-card *')].every(el => (el as HTMLElement).scrollWidth <= (el as HTMLElement).clientWidth + 1 || getComputedStyle(el).overflowX !== 'visible' || el.closest('table, pre') !== null) };
});

for (const phone of [false, true]) {
  for (const scheme of ['light', 'dark'] as const) {
    test(`${phone ? '390' : '1440'} · ${scheme}: the card fits, reads, and the long answer stays inside`, async ({ browser }) => {
      const app = await setup();
      const options: BrowserContextOptions = phone ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: scheme, locale: 'ja-JP' } : { viewport: { width: 1440, height: 960 }, colorScheme: scheme, locale: 'ja-JP' };
      const context = await (browser as Browser).newContext(options);
      const page = await context.newPage();
      const seen = watch(page);
      try {
        await open(page, app);
        if (phone) {
          await mainEditor(page).locator('p').first().tap();
          await selectText(page, '水面に空が残っていました');
          await page.getByRole('toolbar', { name: '編集' }).getByRole('button', { name: '質問' }).tap();
        } else {
          await selectText(page, '水面に空が残っていました');
          await page.getByRole('toolbar', { name: '書式' }).getByRole('button', { name: '質問' }).click();
        }
        const dialog = askDialog(page);
        await expect(dialog).toBeVisible();
        await expect(dialog).toHaveClass(phone ? /is-sheet/ : /is-side/);
        await askAndWait(page, 'この段落の主張は伝わる？');
        await app.answer(json({ answer: `${ANSWER}\n\n| 観点 | 評価 |\n| --- | --- |\n| 情景 | よい |\n\n\`\`\`\n${'とても長いコードの行'.repeat(20)}\n\`\`\`` }));
        await expect(dialog.getByTestId('ask-answer').locator('h2')).toHaveText('読みどころ');
        await dialog.locator('.ask-input input').fill('結びは？');
        await dialog.locator('.ask-input input').press('Enter');
        await app.answer(FOLLOW);
        await expect(dialog.locator('.ask-turn')).toHaveCount(2);
        expect(await noOverflow(page)).toEqual({ page: true, card: true, inner: true });
        if (phone) {
          const box = (await dialog.boundingBox())!;
          expect(Math.round(box.width)).toBe(390);
          await expect(dialog).not.toHaveCSS('box-shadow', 'none');
          expect(box.y + box.height).toBeLessThanOrEqual(844 + 0.5);
        }
        await mkdir(evidence, { recursive: true });
        await page.screenshot({ path: path.join(evidence, `ask-ja-${phone ? '390' : '1440'}-${scheme}.png`) });
        expect(seen.errors).toEqual([]);
        expect(seen.puts).toEqual([]);
      } finally { await context.close(); await app.close(); }
    });
  }
}
