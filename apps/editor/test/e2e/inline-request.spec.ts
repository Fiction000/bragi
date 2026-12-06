import { test, expect } from '@playwright/test';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createEditorServer } from '../../server.mjs';

const fixture = path.resolve('test/fixtures/run');
const json = value => JSON.stringify(value);
const freePort = server => new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as import('node:net').AddressInfo).port)));

async function setup(markdown = '# Sample\n\nBefore phrase after.\n\nSecond paragraph.\n') {
  const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
  const runs = new Map<string, { status: string; output: string }>();
  const posts: { body: { input: string }; runId: string }[] = [];
  const hermes = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    if (req.method === 'POST' && req.url === '/v1/runs') {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const runId = `fake-inline-${posts.length + 1}`;
      posts.push({ body, runId }); runs.set(runId, { status: 'queued', output: '' });
      res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: runId, status: 'queued' })); return;
    }
    const match = req.url?.match(/^\/v1\/runs\/(fake-inline-\d+)$/);
    if (req.method === 'GET' && match) {
      const run = runs.get(match[1])!;
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(json({ run_id: match[1], status: run.status, output: run.output })); return;
    }
    res.writeHead(404); res.end();
  });
  const hermesPort = await freePort(hermes);
  process.env.BRAGI_HERMES_API_URL = `http://127.0.0.1:${hermesPort}`;
  process.env.BRAGI_HERMES_API_KEY = 'fake';
  const tmp = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), 'wle-inline-e2e-'));
  const run = path.join(tmp, 'run'); await cp(fixture, run, { recursive: true });
  const listing = JSON.parse(await readFile(path.join(run, 'editor-targets.json'), 'utf8'));
  listing.targets = [{ id: 'inline-sample', title: 'Inline sample', medium: 'Synthetic', version: 'test', source: '05_final/inline-sample.md' }];
  await writeFile(path.join(run, 'editor-targets.json'), json(listing));
  const original = markdown;
  await writeFile(path.join(run, '05_final/inline-sample.md'), original);
  const server = await createEditorServer({ run, port: 0 });
  const origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  return { origin, original, posts, runs, async close() {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await new Promise<void>(resolve => hermes.close(() => resolve()));
    await rm(tmp, { recursive: true, force: true });
    if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = oldUrl;
    if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = oldKey;
  } };
}

async function selectText(page, exact: string) {
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await page.evaluate(text => {
    const root = document.querySelector('.ProseMirror');
    if (!root) throw new Error('Editor is not mounted');
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const at = node.textContent!.indexOf(text);
      if (at < 0) continue;
      const range = document.createRange(); range.setStart(node, at); range.setEnd(node, at + text.length);
      const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range); (root as HTMLElement).focus(); return;
    }
    throw new Error(`Text not found: ${text}`);
  }, exact);
}

async function openInlineRequestImmediatelyAfterSelection(page, exact: string) {
  await page.locator('.ProseMirror').evaluate((root, text) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const at = node.textContent!.indexOf(text);
      if (at < 0) continue;
      const range = document.createRange(); range.setStart(node, at); range.setEnd(node, at + text.length);
      const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
      (root as HTMLElement).focus();
      root.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true }));
      return;
    }
    throw new Error(`Text not found: ${text}`);
  }, exact);
}

async function placeCursorAfterText(page, exact: string) {
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await page.evaluate(text => {
    const root = document.querySelector('.ProseMirror');
    if (!root) throw new Error('Editor is not mounted');
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const at = node.textContent!.indexOf(text);
      if (at < 0) continue;
      const range = document.createRange(); range.setStart(node, at + text.length); range.collapse(true);
      const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range); (root as HTMLElement).focus(); return;
    }
    throw new Error(`Text not found: ${text}`);
  }, exact);
}

async function sendRequest(page, exact = 'phrase') {
  await selectText(page, exact);
  await page.keyboard.press('Meta+k');
  const dialog = page.getByRole('dialog', { name: 'インライン依頼' });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('q')).toHaveText(exact);
  await page.getByRole('textbox', { name: '依頼' }).fill('Use a shorter word.');
  await page.getByRole('button', { name: '送る' }).click();
}

function completeNext(posts: { body: { input: string }; runId: string }[], runs: Map<string, { status: string; output: string }>, replacement: string) {
  const item = posts.at(-1)!;
  runs.get(item.runId)!.status = 'completed';
  runs.get(item.runId)!.output = json({ quote: 'phrase', replacement, rationale: 'Shorter wording.' });
}

function completeReview(posts: { body: { input: string }; runId: string }[], runs: Map<string, { status: string; output: string }>) {
  const item = posts.at(-1)!;
  const sectionId = item.body.input.match(/section_id=(s-[a-f0-9]+)/)?.[1];
  const sectionSha = item.body.input.match(/section_sha=([a-f0-9]{64})/)?.[1];
  if (!sectionId || !sectionSha) throw new Error('Review run is missing its section identity');
  runs.get(item.runId)!.status = 'completed';
  runs.get(item.runId)!.output = json({ findings: [{ finding_id: 'lock-review', section_id: sectionId, base_revision: sectionSha, anchor: { quote: 'phrase', occurrence: 1 }, category: 'auto', rationale: 'A concise replacement.', proposal: 'word', decision_required: false, source_refs: [] }] });
}

test('⌘K keeps a fresh selection after the editor loads', async ({ page }) => {
  const app = await setup();
  try {
    await page.goto(`${app.origin}/`);
    await expect(page.locator('.ProseMirror')).toContainText('Second paragraph.');
    await openInlineRequestImmediatelyAfterSelection(page, 'phrase');
    const dialog = page.getByRole('dialog', { name: 'インライン依頼' });
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('q')).toHaveText('phrase');
  } finally { await app.close(); }
});

test('⌘K request stays inside the paragraph, survives another edit, and accepts into saved markdown', async ({ page }) => {
  const app = await setup();
  const payloads: unknown[] = [];
  try {
    page.on('request', request => { if (request.url().endsWith('/api/edits') && request.method() === 'POST') payloads.push(JSON.parse(request.postData()!)); });
    await page.goto(`${app.origin}/`);
    const editor = page.locator('.ProseMirror');
    await expect(editor).toContainText('Second paragraph.');
    await sendRequest(page);
    await expect.poll(() => app.posts.length).toBe(1);
    expect(Object.keys(payloads[0] as object).sort()).toEqual(['context_after', 'context_before', 'occurrence', 'quote', 'request', 'revision', 'target']);
    expect(JSON.stringify(payloads[0])).not.toContain('Second paragraph');
    await placeCursorAfterText(page, 'Second paragraph.');
    await page.keyboard.insertText(' changed');
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 8000 });
    completeNext(app.posts, app.runs, 'word');
    await expect(page.locator('.suggestion-item')).toContainText('phrase');
    await page.getByRole('button', { name: '採る' }).click();
    await expect(editor).toContainText('Before word after.');
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 8000 });
    const saved = await (await page.request.get(`${app.origin}/api/drafts/inline-sample`)).json();
    expect(saved.state.markdown).toBe('# Sample\n\nBefore word after.\n\nSecond paragraph. changed\n');
    expect(saved.suggestions).toEqual([]);
  } finally { await app.close(); }
});

test('cancelling an in-flight request frees the dialog for another request and ignores the old result', async ({ page }) => {
  const app = await setup();
  try {
    await page.goto(`${app.origin}/`);
    await sendRequest(page);
    await expect.poll(() => app.posts.length).toBe(1);
    await page.keyboard.press('Meta+k');
    await expect(page.getByRole('dialog', { name: 'インライン依頼' })).toContainText('phrase');
    await page.keyboard.press('Escape');
    completeNext(app.posts, app.runs, 'word');
    await page.waitForTimeout(900);
    await expect(page.locator('.suggestion-item')).toHaveCount(0);
    await sendRequest(page);
    await expect.poll(() => app.posts.length).toBe(2);
    completeNext(app.posts, app.runs, 'word');
    await expect(page.locator('.suggestion-item')).toContainText('phrase');
    expect(await page.locator('.suggestion-item').count()).toBe(1);
  } finally { await app.close(); }
});

test('reject removes the proposal without changing markdown', async ({ page }) => {
  const app = await setup();
  try {
    await page.goto(`${app.origin}/`);
    await sendRequest(page);
    await expect.poll(() => app.posts.length).toBe(1);
    completeNext(app.posts, app.runs, 'word');
    await expect(page.locator('.suggestion-item')).toBeVisible();
    await page.getByRole('button', { name: '捨てる' }).click();
    await expect(page.locator('.suggestion-item')).toHaveCount(0);
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 8000 });
    const saved = await (await page.request.get(`${app.origin}/api/drafts/inline-sample`)).json();
    expect(saved.state.markdown).toBe(app.original);
    expect(saved.suggestions).toEqual([]);
  } finally { await app.close(); }
});

test('editing inside the quoted text while the agent runs rejects the result as stale', async ({ page }) => {
  const app = await setup();
  try {
    await page.goto(`${app.origin}/`);
    const editor = page.locator('.ProseMirror');
    await sendRequest(page);
    await expect.poll(() => app.posts.length).toBe(1);
    await editor.locator('p').nth(1).click({ force: true });
    await selectText(page, 'phrase');
    await page.keyboard.insertText('rewritten');
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 8000 });
    completeNext(app.posts, app.runs, 'word');
    await expect(page.getByRole('alert')).toContainText('対象の文が編集された');
    await expect(page.locator('.suggestion-item')).toHaveCount(0);
  } finally { await app.close(); }
});

test('completed results wait for an active IME composition instead of being discarded', async ({ page }) => {
  const app = await setup();
  try {
    await page.goto(`${app.origin}/`);
    await sendRequest(page);
    await expect.poll(() => app.posts.length).toBe(1);
    await page.locator('.ProseMirror').evaluate(element => element.dispatchEvent(new CompositionEvent('compositionstart', { data: '変換中' })));
    completeNext(app.posts, app.runs, 'word');
    await page.waitForTimeout(900);
    await expect(page.locator('.suggestion-item')).toHaveCount(0);
    await page.locator('.ProseMirror').evaluate(element => element.dispatchEvent(new CompositionEvent('compositionend', { data: '変換中' })));
    await expect(page.locator('.suggestion-item')).toContainText('word');
  } finally { await app.close(); }
});

test('a pending inline proposal cannot be accepted or rejected during review apply', async ({ page }) => {
  const app = await setup();
  try {
    await page.goto(`${app.origin}/`);
    await sendRequest(page);
    await expect.poll(() => app.posts.length).toBe(1);
    completeNext(app.posts, app.runs, 'word');
    const inlineItem = page.locator('.suggestion-item').filter({ hasText: 'word' });
    await expect(inlineItem).toBeVisible();
    await page.locator('.ProseMirror > h1').hover();
    await page.locator('.section-review-trigger').click();
    await expect.poll(() => app.posts.length).toBe(2);
    completeReview(app.posts, app.runs);
    await expect(page.locator('.review-card').getByRole('button', { name: '採る' }).first()).toBeVisible();
    let releaseApply!: () => void;
    const applyGate = new Promise<void>(resolve => { releaseApply = resolve; });
    await page.route('**/api/reviews/*/apply?*', async route => { await applyGate; await route.continue(); });
    await page.locator('.review-card').getByRole('button', { name: '採る' }).first().click();
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'false');
    await expect(inlineItem.getByRole('button', { name: '採る' })).toBeDisabled();
    await expect(inlineItem.getByRole('button', { name: '捨てる' })).toBeDisabled();
    releaseApply();
  } finally { await app.close(); }
});

test('finishing is unavailable while an inline request is running', async ({ page }) => {
  const app = await setup();
  try {
    await page.goto(`${app.origin}/`);
    await sendRequest(page);
    await expect.poll(() => app.posts.length).toBe(1);
    await expect(page.getByRole('button', { name: '直し終えた' })).toBeDisabled();
    completeNext(app.posts, app.runs, 'word');
    await expect(page.locator('.suggestion-item').filter({ hasText: 'word' })).toBeVisible();
    await expect(page.getByRole('button', { name: '直し終えた' })).toBeEnabled();
  } finally { await app.close(); }
});

// ---- Multi-paragraph and formatted ⌘K (B-1c) ----

async function selectAcross(page, startText: string, endText: string, endOffset = endText.length) {
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await page.evaluate(([from, to, offset]) => {
    const root = document.querySelector('.ProseMirror') as HTMLElement;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let start: [Node, number] | null = null, end: [Node, number] | null = null, node: Node | null;
    while ((node = walker.nextNode())) {
      const text = node.textContent!;
      if (!start && text.includes(from as string)) start = [node, text.indexOf(from as string)];
      if (!end && text.includes(to as string)) end = [node, text.indexOf(to as string) + (offset as number)];
    }
    if (!start || !end) throw new Error('Text not found');
    const range = document.createRange(); range.setStart(start[0], start[1]); range.setEnd(end[0], end[1]);
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range); root.focus();
  }, [startText, endText, endOffset]);
}

function completeSpans(posts: { body: { input: string }; runId: string }[], runs: Map<string, { status: string; output: string }>, spans: string[]) {
  const item = posts.at(-1)!;
  runs.get(item.runId)!.status = 'completed';
  runs.get(item.runId)!.output = json({ spans, rationale: 'Tighter.' });
}

const TWO_PARAGRAPHS = '# Sample\n\nThe last train is set by counting backwards from the depot.\n\nIn other words, the last train is the one that must stop, not the one that can run.\n\nUntouched closing paragraph.\n';

async function savedMarkdown(page, origin: string) {
  await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 8000 });
  return (await (await page.request.get(`${origin}/api/drafts/inline-sample`)).json()).state.markdown as string;
}

test('selecting across two paragraphs opens ⌘K under the selection, shows per-paragraph diffs, and adopts into saved Markdown', async ({ page }) => {
  const app = await setup(TWO_PARAGRAPHS);
  const payloads: { spans?: string[]; quote?: string }[] = [];
  try {
    page.on('request', request => { if (request.url().endsWith('/api/edits') && request.method() === 'POST') payloads.push(JSON.parse(request.postData()!)); });
    await page.goto(`${app.origin}/`);
    await expect(page.locator('.ProseMirror')).toContainText('Untouched closing paragraph.');
    await selectAcross(page, 'counting backwards', 'the one that must stop');
    await page.keyboard.press('Meta+k');
    const dialog = page.getByRole('dialog', { name: 'インライン依頼' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('2 段落にまたがる依頼');
    const geometry = await page.evaluate(() => {
      const targets = [...document.querySelectorAll('.inline-target')];
      const lastBottom = Math.max(...targets.flatMap(el => [...el.getClientRects()].map(r => r.bottom)));
      const card = document.querySelector('.inline-request')!.getBoundingClientRect();
      const column = document.querySelector('.ProseMirror')!.getBoundingClientRect();
      return { targets: targets.length, gap: card.top - lastBottom, cardLeft: card.left, columnLeft: column.left, width: card.width, background: getComputedStyle(targets[0]).backgroundColor, selectionVar: getComputedStyle(document.documentElement).getPropertyValue('--selection').trim() };
    });
    expect(geometry.targets).toBe(2);
    expect(Math.abs(geometry.gap - 10)).toBeLessThanOrEqual(2);
    expect(Math.abs(geometry.cardLeft - geometry.columnLeft)).toBeLessThanOrEqual(1);
    expect(geometry.width).toBeLessThanOrEqual(640);
    expect(geometry.selectionVar.toLowerCase()).toBe('#e7ddc8');
    expect(geometry.background).toBe('rgb(231, 221, 200)');
    await page.getByRole('textbox', { name: '依頼' }).fill('もっと短く、言い切りで');
    await page.getByRole('button', { name: '送る' }).click();
    await expect.poll(() => app.posts.length).toBe(1);
    expect(Object.keys(payloads[0]).sort()).toEqual(['request', 'revision', 'spans', 'target']);
    expect(payloads[0].spans).toEqual(['counting backwards from the depot.', 'In other words, the last train is the one that must stop']);
    expect(app.posts[0].body.input).not.toContain('Untouched closing paragraph');
    completeSpans(app.posts, app.runs, ['counting backwards.', 'In short, the last train is the one that must stop']);
    const rows = dialog.getByTestId('inline-diff-row');
    await expect(rows).toHaveCount(2);
    await expect(rows.first().locator('del').first()).toBeVisible();
    await expect(rows.nth(1).locator('ins').first()).toBeVisible();
    await expect(dialog).toContainText('もっと短く、言い切りで');
    await expect(dialog.getByRole('button', { name: '採る' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: '見送る' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: '頼み直す' })).toBeVisible();
    await dialog.getByRole('button', { name: '採る' }).click();
    await expect(dialog).toHaveCount(0);
    const expected = '# Sample\n\nThe last train is set by counting backwards.\n\nIn short, the last train is the one that must stop, not the one that can run.\n\nUntouched closing paragraph.\n';
    expect(await savedMarkdown(page, app.origin)).toBe(expected);
    await page.reload();
    await expect(page.locator('.ProseMirror')).toContainText('In short, the last train');
    expect((await (await page.request.get(`${app.origin}/api/drafts/inline-sample`)).json()).state.markdown).toBe(expected);
    await expect(page.locator('.ProseMirror')).not.toContainText('from the depot');
  } finally { await app.close(); }
});

test('a selection with bold and a link is accepted and the saved Markdown keeps its marks and the rest of the paragraph', async ({ page }) => {
  const app = await setup('# Sample\n\nAlpha **bold** and [a link](https://example.com/x) tail end.\n\nOther paragraph with _emphasis_.\n');
  const payloads: { spans?: string[] }[] = [];
  try {
    page.on('request', request => { if (request.url().endsWith('/api/edits') && request.method() === 'POST') payloads.push(JSON.parse(request.postData()!)); });
    await page.goto(`${app.origin}/`);
    await expect(page.locator('.ProseMirror strong')).toHaveText('bold');
    await selectAcross(page, 'bold', ' tail', 5);
    await page.keyboard.press('Meta+k');
    const dialog = page.getByRole('dialog', { name: 'インライン依頼' });
    await expect(dialog).toBeVisible();
    await expect(dialog).not.toContainText('にまたがる');
    await page.getByRole('textbox', { name: '依頼' }).fill('Shorter');
    await page.getByRole('button', { name: '送る' }).click();
    await expect.poll(() => app.posts.length).toBe(1);
    expect(payloads[0].spans).toEqual(['**bold** and [a link](https://example.com/x) tail']);
    completeSpans(app.posts, app.runs, ['**bold** and [the link](https://example.com/x)']);
    await expect(dialog.getByTestId('inline-diff-row')).toHaveCount(1);
    await dialog.getByRole('button', { name: '採る' }).click();
    await expect(page.locator('.ProseMirror a')).toHaveText('the link');
    expect(await savedMarkdown(page, app.origin)).toBe('# Sample\n\nAlpha **bold** and [the link](https://example.com/x) end.\n\nOther paragraph with _emphasis_.\n');
  } finally { await app.close(); }
});

test('頼み直す reopens the prompt with the previous request, and 見送る leaves the text untouched', async ({ page }) => {
  const app = await setup(TWO_PARAGRAPHS);
  try {
    await page.goto(`${app.origin}/`);
    await selectAcross(page, 'counting backwards', 'the one that must stop');
    await page.keyboard.press('Meta+k');
    const dialog = page.getByRole('dialog', { name: 'インライン依頼' });
    await page.getByRole('textbox', { name: '依頼' }).fill('短く');
    await page.getByRole('button', { name: '送る' }).click();
    await expect.poll(() => app.posts.length).toBe(1);
    completeSpans(app.posts, app.runs, ['counting.', 'In short, stop']);
    await dialog.getByRole('button', { name: '頼み直す' }).click();
    await expect(page.getByRole('textbox', { name: '依頼' })).toHaveValue('短く');
    await expect(page.getByRole('textbox', { name: '依頼' })).toBeFocused();
    await expect(page.locator('.inline-target')).toHaveCount(2);
    await page.getByRole('textbox', { name: '依頼' }).fill('短く、言い切りで');
    await page.getByRole('button', { name: '送る' }).click();
    await expect.poll(() => app.posts.length).toBe(2);
    completeSpans(app.posts, app.runs, ['counting!', 'In short, stop!']);
    await expect(dialog.getByTestId('inline-diff-row')).toHaveCount(2);
    await dialog.getByRole('button', { name: '見送る' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.inline-target')).toHaveCount(0);
    expect((await (await page.request.get(`${app.origin}/api/drafts/inline-sample`)).json()).state.markdown).toBe(app.original);
  } finally { await app.close(); }
});

test('a selection that crosses a protected block is refused and the block is left byte for byte', async ({ page }) => {
  const source = 'Before the block.\n\n<details>\n<summary>raw</summary>\n\ninside <b>html</b>\n\n</details>\n\nAfter the block.\n';
  const app = await setup(source);
  let editPosts = 0;
  try {
    page.on('request', request => { if (request.url().endsWith('/api/edits') && request.method() === 'POST') editPosts++; });
    await page.goto(`${app.origin}/`);
    await expect(page.locator('.ProseMirror')).toContainText('After the block.');
    await selectAcross(page, 'the block.', 'After the', 9);
    await page.keyboard.press('Meta+k');
    await expect(page.locator('.inline-request-error')).toContainText('原文のまま');
    expect(editPosts).toBe(0);
    await page.getByRole('button', { name: '閉じる' }).click();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect((await (await page.request.get(`${app.origin}/api/drafts/inline-sample`)).json()).state.markdown).toBe(source);
  } finally { await app.close(); }
});

for (const viewport of [{ width: 1440, height: 900 }, { width: 820, height: 1000 }, { width: 390, height: 844 }]) {
  test(`the multi-paragraph ⌘K card has no horizontal overflow at ${viewport.width}px`, async ({ page }) => {
    const app = await setup(TWO_PARAGRAPHS);
    try {
      await page.setViewportSize(viewport);
      await page.goto(`${app.origin}/`);
      await selectAcross(page, 'counting backwards', 'the one that must stop');
      await page.keyboard.press('Meta+k');
      const dialog = page.getByRole('dialog', { name: 'インライン依頼' });
      await page.getByRole('textbox', { name: '依頼' }).fill('もっと短く、言い切りで');
      await page.getByRole('button', { name: '送る' }).click();
      await expect.poll(() => app.posts.length).toBe(1);
      completeSpans(app.posts, app.runs, ['counting backwards.', 'In short, the last train is the one that must stop']);
      await expect(dialog.getByTestId('inline-diff-row')).toHaveCount(2);
      const metrics = await page.evaluate(() => { const card = document.querySelector('.inline-request')!.getBoundingClientRect(); return { scroll: document.documentElement.scrollWidth, inner: window.innerWidth, left: card.left, right: card.right, width: card.width }; });
      expect(metrics.scroll).toBeLessThanOrEqual(metrics.inner);
      expect(metrics.left).toBeGreaterThanOrEqual(0);
      expect(metrics.right).toBeLessThanOrEqual(metrics.inner);
      expect(metrics.width).toBeLessThanOrEqual(640);
      if (process.env.BRAGI_EVIDENCE_DIR) await page.screenshot({ path: path.join(process.env.BRAGI_EVIDENCE_DIR, `cmdk-multiline-${viewport.width}.png`) });
    } finally { await app.close(); }
  });
}

// ---- Gate round 1 regressions ----

const WITH_BLOCK = 'Alpha one paragraph text.\n\nBeta second paragraph text.\n\n<details>\n<summary>raw</summary>\n\nx\n\n</details>\n\nGamma after the block.\n';

async function runMultiToResult(page, app, spans: string[], reply: string[]) {
  await page.keyboard.press('Meta+k');
  const dialog = page.getByRole('dialog', { name: 'インライン依頼' });
  await expect(dialog).toBeVisible();
  await page.getByRole('textbox', { name: '依頼' }).fill('Shorter');
  await page.getByRole('button', { name: '送る' }).click();
  await expect.poll(() => app.posts.length).toBeGreaterThan(0);
  return dialog;
}

test('opening ⌘K on an unsupported range clears the previous highlight and anchors the notice at the new selection', async ({ page }) => {
  const app = await setup(WITH_BLOCK);
  try {
    await page.goto(`${app.origin}/`);
    await expect(page.locator('.ProseMirror')).toContainText('Gamma after the block.');
    await selectAcross(page, 'one paragraph', 'Beta second');
    const dialog = await runMultiToResult(page, app, [], []);
    completeSpans(app.posts, app.runs, ['one text.', 'Beta.']);
    await expect(dialog.getByTestId('inline-diff-row')).toHaveCount(2);
    await expect(page.locator('.inline-target')).toHaveCount(2);
    await selectAcross(page, 'paragraph text.', 'Gamma', 5);
    await page.keyboard.press('Meta+k');
    await expect(page.locator('.inline-request-error')).toContainText('原文のまま');
    await expect(page.locator('.inline-target')).toHaveCount(0);
    const gap = await page.evaluate(() => {
      const range = window.getSelection()!.getRangeAt(0);
      const bottom = Math.max(...[...range.getClientRects()].map(r => r.bottom));
      return document.querySelector('.inline-request')!.getBoundingClientRect().top - bottom;
    });
    expect(gap).toBeGreaterThanOrEqual(2);
    expect(gap).toBeLessThanOrEqual(14);
  } finally { await app.close(); }
});

for (const when of ['while the agent is running', 'after the result is shown']) {
  test(`a selected paragraph edited ${when} shows the stale notice, clears the highlight and offers no submit`, async ({ page }) => {
    const app = await setup(TWO_PARAGRAPHS);
    try {
      await page.goto(`${app.origin}/`);
      await selectAcross(page, 'counting backwards', 'the one that must stop');
      const dialog = await runMultiToResult(page, app, [], []);
      if (when === 'after the result is shown') {
        completeSpans(app.posts, app.runs, ['counting.', 'In short, stop']);
        await expect(dialog.getByTestId('inline-diff-row')).toHaveCount(2);
      }
      await selectText(page, 'backwards');
      await page.keyboard.insertText('forwards');
      if (when === 'while the agent is running') completeSpans(app.posts, app.runs, ['counting.', 'In short, stop']);
      else await dialog.getByRole('button', { name: '採る' }).click();
      await expect(page.locator('.inline-request-error')).toContainText('対象の文が編集された');
      await expect(page.locator('.inline-target')).toHaveCount(0);
      await expect(dialog.getByRole('button', { name: '送る' })).toHaveCount(0);
      await expect(dialog.getByRole('textbox', { name: '依頼' })).toHaveCount(0);
      await expect(dialog.getByRole('button', { name: '採る' })).toHaveCount(0);
      await expect(page.locator('.ProseMirror')).toContainText('forwards from the depot');
    } finally { await app.close(); }
  });
}

test('Enter does not send while the ⌘K input is composing, including right after compositionend', async ({ page }) => {
  const app = await setup(TWO_PARAGRAPHS);
  try {
    await page.goto(`${app.origin}/`);
    await selectAcross(page, 'counting backwards', 'the one that must stop');
    await page.keyboard.press('Meta+k');
    const input = page.getByRole('textbox', { name: '依頼' });
    await input.fill('短く');
    await input.evaluate(element => element.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })));
    await input.press('Enter');
    await page.waitForTimeout(300);
    expect(app.posts.length).toBe(0);
    // WebKit delivers the committing Enter keydown right after compositionend, with isComposing already false.
    await input.evaluate(element => { element.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })); element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
    await page.waitForTimeout(300);
    expect(app.posts.length).toBe(0);
    await page.waitForTimeout(200);
    await input.press('Enter');
    await expect.poll(() => app.posts.length).toBe(1);
  } finally { await app.close(); }
});
