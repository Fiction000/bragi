// 「尋ねる」 beside the text: on a wide window the card stands in the right margin, level with what was asked about, and never
// over the paragraphs around it; where the margin is too narrow it falls back under the text (or to the phone sheet).
import { test, expect, type Page } from '@playwright/test';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';

const fixture = path.resolve('test/fixtures/run');
const shots = process.env.BRAGI_ASK_QA_DIR;
const json = (value: unknown) => JSON.stringify(value);
const listen = (server: http.Server) => new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as import('node:net').AddressInfo).port)));
const ENV_KEYS = ['BRAGI_AGENT', 'BRAGI_HERMES_API_URL', 'BRAGI_HERMES_API_KEY'];

const BODY = '# 第14連\n\n'
  + ['第13連の終わりは静かでした。灯りが一つずつ消えていきました。', '第14連に入ると、部屋の空気そのものが変質したかのように感じられます。目に見えない香炉の香りが濃くなり、毛足の長い床に足音を鳴らす熾天使の気配を感じました。', '天使たちは何も言わず、ただ部屋を横切っていきました。', '最後に、扉が静かに閉まりました。'].join('\n\n') + '\n';
const QUOTE = '毛足の長い床';
const LONG = '## 毛足の長い床？\n\n「毛足の長い床」は原文の tufted floor の訳です。\n\n### 引っかかりそうな点\n\n'
  + [1, 2, 3].map(n => `${n}. **${n}つ目の点**\n\n日本語では「毛足の長い絨毯」とは言いますが、「毛足の長い床」とはあまり言いません。読者によっては、床そのものに毛が生えているように読めて、一瞬つまずくかもしれません。`).join('\n\n')
  + '\n\n' + Array.from({ length: 6 }, (_, n) => `補足${n + 1}: 原文では、柔らかい絨毯の上なのに足音が tinkled（チリンと鳴る）という、少し不思議な取り合わせになっています。`).join('\n\n');

async function setup() {
  const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  const runs = new Map<string, { status: string; output: string }>();
  const agent = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    if (req.method === 'POST' && req.url === '/v1/runs') {
      const id = `fake-${runs.size + 1}`; runs.set(id, { status: 'queued', output: '' });
      res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: id, status: 'queued' })); return;
    }
    const match = req.url?.match(/^\/v1\/runs\/(fake-\d+)$/);
    if (req.method === 'GET' && match && runs.has(match[1])) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(json({ run_id: match[1], ...runs.get(match[1]) })); return; }
    res.writeHead(404); res.end();
  });
  const agentPort = await listen(agent);
  Object.assign(process.env, { BRAGI_AGENT: 'hermes', BRAGI_HERMES_API_URL: `http://127.0.0.1:${agentPort}`, BRAGI_HERMES_API_KEY: 'fake' });
  const tmp = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), 'wle-ask-side-'));
  const run = path.join(tmp, 'run'); await cp(fixture, run, { recursive: true });
  await writeFile(path.join(run, 'editor-targets.json'), json({ targets: [{ id: 'ask-sample', title: 'Ask sample', medium: 'Synthetic', version: 'test', source: '05_final/ask-sample.md' }] }));
  await writeFile(path.join(run, '05_final/ask-sample.md'), BODY);
  const server = await createEditorServer({ run, port: 0 });
  const origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  return {
    url: `${origin}/?__test=1`,
    async answer(output: string) {
      await expect.poll(() => [...runs.values()].some(item => item.status === 'queued')).toBe(true);
      const item = [...runs.values()].filter(run => run.status === 'queued').at(-1)!; item.status = 'completed'; item.output = output;
    },
    async close() {
      await new Promise<void>(resolve => server.close(() => resolve()));
      await new Promise<void>(resolve => agent.close(() => resolve()));
      await rm(tmp, { recursive: true, force: true });
      for (const key of ENV_KEYS) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    },
  };
}

const editor = (page: Page) => page.locator('.ProseMirror:not(.ask-answer-doc)');
const dialog = (page: Page) => page.getByRole('dialog', { name: '尋ねる' });

async function askAbout(page: Page, app: Awaited<ReturnType<typeof setup>>, phone: boolean) {
  await page.goto(app.url);
  await expect(editor(page)).toBeVisible();
  await expect(page.locator('[data-save-state]')).toHaveAttribute('data-save-state', 'clean');
  await page.evaluate(text => {
    const root = document.querySelector('.ProseMirror:not(.ask-answer-doc)') as HTMLElement;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const at = node.textContent!.indexOf(text);
      if (at < 0) continue;
      root.focus();
      const range = document.createRange(); range.setStart(node, at); range.setEnd(node, at + text.length);
      const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range); return;
    }
  }, QUOTE);
  const toolbar = page.getByRole('toolbar', { name: phone ? '編集' : '書式' }).getByRole('button', { name: '尋ねる' });
  if (phone) await toolbar.tap(); else await toolbar.click();
  await expect(dialog(page)).toBeVisible();
  await dialog(page).locator('.ask-input input').fill('毛足の長い床って何？');
  await dialog(page).locator('.ask-input input').press('Enter');
  await app.answer(json({ answer: LONG }));
  await expect(dialog(page).getByTestId('ask-answer')).toBeVisible();
}

const rects = (page: Page) => page.evaluate(() => {
  const box = (el: Element | null) => { const r = el?.getBoundingClientRect(); return r ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom } : null; };
  const paragraphs = [...document.querySelectorAll('.ProseMirror:not(.ask-answer-doc) > p')].map(box);
  const card = document.querySelector('.ask-card') as HTMLElement;
  return { vw: window.innerWidth, vh: window.innerHeight, scrollW: document.documentElement.scrollWidth, card: box(card), target: box(document.querySelector('.ProseMirror .ask-target')), column: box(document.querySelector('.ProseMirror:not(.ask-answer-doc)')), paragraphs, scrollable: card.scrollHeight > card.clientHeight + 1 && getComputedStyle(card).overflowY !== 'visible', cardLayout: card.className };
});

const cases = [
  { name: '1440x900-dark', width: 1440, height: 900, scheme: 'dark', side: true },
  { name: '1440x900-light', width: 1440, height: 900, scheme: 'light', side: true },
  { name: '1280x800-dark', width: 1280, height: 800, scheme: 'dark', side: true },
  { name: '1024x768-dark', width: 1024, height: 768, scheme: 'dark', side: false },
  { name: '390x844-dark', width: 390, height: 844, scheme: 'dark', side: false, phone: true },
] as const;

for (const item of cases) {
  test(`${item.name}: the card ${item.side ? 'stands beside the text' : 'stays inside the window'}`, async ({ browser }) => {
    const app = await setup();
    const phone = 'phone' in item;
    const context = await browser.newContext({ viewport: { width: item.width, height: item.height }, colorScheme: item.scheme, locale: 'ja-JP', ...(phone ? { hasTouch: true, isMobile: true } : {}) });
    const page = await context.newPage();
    try {
      await askAbout(page, app, phone);
      const geometry = await rects(page);
      if (shots) { await mkdir(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, `${item.name}.png`) }); }
      const card = geometry.card!;
      // Nothing leaves the window sideways, whichever layout the card is in.
      expect(geometry.scrollW).toBeLessThanOrEqual(geometry.vw);
      expect(card.left).toBeGreaterThanOrEqual(-0.5);
      expect(card.right).toBeLessThanOrEqual(geometry.vw + 0.5);
      if (item.side) {
        expect(geometry.cardLayout).toContain('is-side');
        // Nothing in the card is squeezed out by its height cap (the quoted text still shows).
        await expect(dialog(page).getByTestId('ask-quote')).toBeVisible();
        expect((await dialog(page).getByTestId('ask-quote').boundingBox())!.height).toBeGreaterThan(10);
        // Right of the whole text column, so no paragraph (the asked-about one or its neighbours) is covered.
        expect(card.left).toBeGreaterThanOrEqual(geometry.column!.right);
        for (const paragraph of geometry.paragraphs) expect(card.left).toBeGreaterThanOrEqual(paragraph!.right);
        // Level with the line that was asked about.
        expect(card.top).toBeLessThanOrEqual(geometry.target!.top + 0.5);
        expect(card.bottom).toBeGreaterThan(geometry.target!.top);
        // A long answer scrolls inside the card, which stays inside the window.
        expect(card.bottom).toBeLessThanOrEqual(geometry.vh + 0.5);
        expect(geometry.scrollable).toBe(true);
        // The header (and its ×) stays put while the answer scrolls.
        const close = dialog(page).locator('.ask-close');
        await dialog(page).evaluate(element => { element.scrollTop = element.scrollHeight; });
        const closeBox = (await close.boundingBox())!, cardBox = (await dialog(page).boundingBox())!;
        expect(closeBox.y).toBeGreaterThanOrEqual(cardBox.y - 0.5);
        expect(closeBox.y + closeBox.height).toBeLessThanOrEqual(cardBox.y + cardBox.height);
        await expect(close).toBeInViewport();
        // Scrolling the page on: the card goes by with its text, then is held in the window rather than left behind.
        await dialog(page).evaluate(element => { element.scrollTop = 0; });
        await page.evaluate(() => { document.body.style.minHeight = '3000px'; window.scrollTo(0, 400); });
        await expect.poll(async () => { const box = (await dialog(page).boundingBox())!; return box.y >= 0 && box.y + box.height <= geometry.vh + 0.5; }).toBe(true);
        await expect(close).toBeInViewport();
      } else {
        expect(geometry.cardLayout).not.toContain('is-side');
        if (!phone) expect(card.top).toBeGreaterThanOrEqual(geometry.target!.bottom);
      }
    } finally { await context.close(); await app.close(); }
  });
}

test('1440x900: asking again from the pinned state about another paragraph puts the card where that paragraph is, not where the last one left it', async ({ browser }) => {
  const app = await setup();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'ja-JP' });
  const page = await context.newPage();
  try {
    await askAbout(page, app, false);
    await page.evaluate(() => { document.body.style.minHeight = '3000px'; window.scrollTo(0, 400); });
    // Pinned: the text went by, the card stayed in the window (so it carries a transform).
    await expect.poll(() => dialog(page).evaluate(element => element.style.transform)).toMatch(/translateY/);
    // Ask about a different paragraph while the card is open and pinned: the card stays mounted, only its place changes.
    await page.evaluate(text => {
      const root = document.querySelector('.ProseMirror:not(.ask-answer-doc)') as HTMLElement;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const at = node.textContent!.indexOf(text);
        if (at < 0) continue;
        root.focus();
        const range = document.createRange(); range.setStart(node, at); range.setEnd(node, at + text.length);
        const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range); return;
      }
    }, '最後に');
    await dialog(page).evaluate(element => { (element as HTMLElement & { __same?: boolean }).__same = true; });
    await page.keyboard.press('Meta+Shift+k');
    await expect(dialog(page).getByTestId('ask-quote')).toHaveText('最後に');
    expect(await dialog(page).evaluate(element => (element as HTMLElement & { __same?: boolean }).__same === true), 'same card element').toBe(true);
    await expect(dialog(page)).toHaveClass(/is-side/);
    await expect.poll(async () => {
      const card = (await dialog(page).boundingBox())!, target = (await page.locator('.ProseMirror .ask-target').boundingBox())!;
      const header = await page.evaluate(() => document.querySelector('.top')!.getBoundingClientRect().bottom);
      // Level with the new paragraph, or held just under the masthead if that is lower than the paragraph.
      return Math.abs(card.y - Math.max(target.y, header + 16)) <= 1;
    }).toBe(true);
  } finally { await context.close(); await app.close(); }
});

test('1440x900 shrunk to 1210 and then 1100 with the card open: it follows the window, never leaves it, never covers the text', async ({ browser }) => {
  const app = await setup();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'ja-JP' });
  const page = await context.newPage();
  try {
    await askAbout(page, app, false);
    await expect(dialog(page)).toHaveClass(/is-side/);
    for (const width of [1210, 1100]) {
      await page.setViewportSize({ width, height: 900 });
      await expect.poll(async () => {
        const g = await rects(page);
        const card = g.card!;
        const inside = g.scrollW <= width && card.right <= width + 0.5 && card.left >= -0.5;
        // Beside the text (clear of every paragraph) or, where the margin is too narrow, under it.
        const clear = g.cardLayout.includes('is-side') ? g.paragraphs.every(p => card.left >= p!.right) : card.top >= g.target!.bottom;
        return inside && clear;
      }, { message: `${width}px` }).toBe(true);
    }
    await expect(dialog(page)).not.toHaveClass(/is-side/);
  } finally { await context.close(); await app.close(); }
});
