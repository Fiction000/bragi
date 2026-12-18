import { test, expect } from '@playwright/test';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createEditorServer } from '../../server.mjs';
import { reviewSections } from '../../review.mjs';

const FAKE_KEY = 'e2e-fake-key';

const fixture = path.resolve('test/fixtures/run');
const json = value => JSON.stringify(value);
const listen = server => new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as any).port)));

test('review with agent stays section-scoped, applies valid findings, shows stale proposals, and fits 1440/820px', async ({ page, browser }) => {
  test.setTimeout(45_000);
  const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
  const runs = new Map<string, { input: string; reads: number }>();
  let count = 0;
  const hermes = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk as Buffer);
    if (req.method === 'POST' && req.url === '/v1/runs') {
      const body = JSON.parse(Buffer.concat(chunks).toString()); const id = `e2e-run-${++count}`; runs.set(id, { input: body.input, reads: 0 });
      res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: id, status: 'queued' })); return;
    }
    const match = req.url?.match(/^\/v1\/runs\/(e2e-run-\d+)$/);
    if (req.method === 'GET' && match) {
      const run = runs.get(match[1])!; run.reads++;
      const sectionId = run.input.match(/section_id=(s-[a-f0-9]+)/)![1]; const sectionSha = run.input.match(/section_sha=([a-f0-9]{64})/)![1];
      const quote = run.input.includes('First sentence is unclear.') ? 'First sentence is unclear.' : run.input.includes('First sentence is clearer.') ? 'First sentence is clearer.' : run.input.includes('First sentence changed elsewhere.') ? 'First sentence changed elsewhere.' : 'Second section remains untouched.';
      const output = { findings: [
        { finding_id: 'finding-1', section_id: sectionId, base_revision: sectionSha, anchor: { quote, occurrence: 1 }, category: 'auto', rationale: '一文を短くします。', proposal: quote === 'First sentence is unclear.' ? '**First sentence is clearer.**' : 'Second section stays as written.', decision_required: false, source_refs: [] },
        { finding_id: 'finding-2', section_id: sectionId, base_revision: sectionSha, anchor: { quote, occurrence: 1 }, category: 'decision', rationale: '判断の根拠を確認します。', proposal: 'A verified alternative.', decision_required: true, source_refs: [] },
        { finding_id: 'finding-3', section_id: sectionId, base_revision: sectionSha, anchor: { quote, occurrence: 1 }, category: 'decision', rationale: '別の観点も確認します。', proposal: 'Another verified alternative.', decision_required: true, source_refs: [] },
      ] };
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(json({ run_id: match[1], status: run.reads > 1 ? 'completed' : 'running', ...(run.reads > 1 ? { output: json(output) } : {}) })); return;
    }
    if (req.method === 'GET' && req.url?.includes('/events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(''); return; }
    res.writeHead(404); res.end();
  });
  const hermesPort = await listen(hermes);
  process.env.BRAGI_HERMES_API_URL = `http://127.0.0.1:${hermesPort}`; process.env.BRAGI_HERMES_API_KEY = FAKE_KEY;
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-review-e2e-')); const runDir = path.join(tmp, 'run'); await cp(fixture, runDir, { recursive: true });
  const targetFile = path.join(runDir, 'editor-targets.json');
  const listing = JSON.parse(await readFile(targetFile, 'utf8')); const targetId = 'review-sample';
  listing.targets = [{ id: targetId, title: 'Review sample', medium: 'Synthetic', version: 'test', source: '05_final/review-sample.md' }];
  await writeFile(targetFile, json(listing));
  await writeFile(path.join(runDir, '05_final/review-sample.md'), '# Review sample\n\nFirst sentence is unclear.\n\n## Second\nSecond section remains untouched.\n');
  const server = await createEditorServer({ run: runDir, port: 0 }); const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url: string, init: RequestInit = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  const evidence = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results'); await mkdir(evidence, { recursive: true });
  try {
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto(origin);
    // The one way in is the heading trigger; the old right-column form is gone.
    await expect(page.getByRole('combobox')).toHaveCount(0);
    await expect(page.locator('.ProseMirror > h1')).toBeVisible();
    await page.locator('.ProseMirror > h1').hover();
    await page.locator('.section-review-trigger').click();
    await expect(page.getByTestId('review-waiting')).toBeVisible();
    await expect(page.getByText('この節をレビューしています')).toBeVisible();
    await expect(page.getByText('一文を短くします。')).toBeVisible();
    const card = (id: string) => page.locator(`.review-card[data-finding-id="${id}"]`);
    await expect(card('finding-1').locator('.review-card-number')).toHaveText('①');
    await expect(page.locator('button.review-pill').nth(0)).toContainText('②');
    await expect(page.locator('button.review-pill').nth(1)).toContainText('③');
    const badges = page.locator('.review-anchor-badge');
    await expect(badges).toHaveCount(3);
    await expect(badges.nth(0)).toHaveText('①');
    await expect(badges.nth(1)).toHaveText('②');
    await expect(badges.nth(2)).toHaveText('③');
    await expect(card('finding-1').locator('.review-diff')).toContainText('First sentence is');
    await expect(card('finding-1').locator('.review-diff del')).not.toHaveCount(0);
    await expect(card('finding-1').locator('.review-diff ins')).not.toHaveCount(0);
    await expect(page.locator('.review-target')).toHaveText('First sentence is unclear.');
    // Clicking a folded proposal (or its number in the text) opens it as the card.
    await page.locator('button.review-pill').nth(0).click();
    await expect(card('finding-2')).toHaveClass(/focused/);
    await expect(card('finding-1')).toHaveCount(0);
    await badges.nth(0).click();
    await expect(card('finding-1')).toHaveClass(/focused/);
    // Talking is still there: it opens under the card, and the decision answer is per finding.
    await page.locator('button.review-pill').nth(0).click();
    await page.getByRole('button', { name: '相談する' }).click();
    await page.locator('#review-message').fill('Please verify the alternatives.');
    await page.getByRole('button', { name: '送る', exact: true }).click();
    await expect(page.locator('.review-answer textarea')).toHaveCount(1);
    await page.locator('.review-answer textarea').fill('First answer');
    await card('finding-2').getByRole('button', { name: '使わない' }).click();
    await expect(page.locator('[data-done-action="discarded"]')).toContainText('使いませんでした');
    await expect(page.locator('.review-anchor-widget[aria-label="指摘 2"]')).toBeVisible();
    // Skipping ② moves on to ③ and a click on the first pill brings ① back.
    await expect(card('finding-3')).toBeVisible();
    await expect(card('finding-3')).toHaveClass(/focused|review-card/);
    await page.locator('button.review-pill').first().click();
    await expect(card('finding-1')).toBeVisible();
    const overflowAt = () => page.evaluate(() => [...document.querySelectorAll('.review-layout,.editor-shell,.notes-layer,.ProseMirror,.review-card,.review-cluster')].filter(element => { const rect = element.getBoundingClientRect(); return rect.left < -1 || rect.right > innerWidth + 1; }).map(element => ({ className: (element as HTMLElement).className, left: element.getBoundingClientRect().left, right: element.getBoundingClientRect().right })));
    await page.screenshot({ path: path.join(evidence, 'review-agent-1440-active.png'), fullPage: true });
    expect(await overflowAt()).toEqual([]);
    expect((await page.evaluate(() => document.documentElement.scrollWidth))).toBeLessThanOrEqual(1440);
    // 820: the same card opens under the paragraph, inside the column.
    await page.setViewportSize({ width: 820, height: 1180 });
    await expect(card('finding-1')).toBeVisible();
    const measureUnder = () => page.evaluate(() => { const paragraph = document.querySelector('.ProseMirror > p')!.getBoundingClientRect(), cardBox = document.querySelector('.review-card')!.getBoundingClientRect(); return { paragraphBottom: paragraph.bottom, cardTop: cardBox.top, cardLeft: cardBox.left, paragraphLeft: paragraph.left, width: document.documentElement.scrollWidth, viewport: innerWidth }; });
    await expect.poll(async () => { const m = await measureUnder(); return m.cardTop >= m.paragraphBottom - 1; }).toBe(true);
    const underneath = await measureUnder();
    expect(underneath.cardTop).toBeGreaterThanOrEqual(underneath.paragraphBottom - 1);
    expect(Math.abs(underneath.cardLeft - underneath.paragraphLeft)).toBeLessThan(2);
    expect(underneath.width).toBeLessThanOrEqual(underneath.viewport);
    expect(await overflowAt()).toEqual([]);
    await page.screenshot({ path: path.join(evidence, 'review-agent-820-active.png'), fullPage: false });
    // 390 on a phone: no hover, so a tap in the heading brings the trigger; the same card opens under the paragraph.
    const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const mobilePage = await mobileContext.newPage();
    const mobileUrl = new URL(page.url()); mobileUrl.searchParams.set('__test', '1'); await mobilePage.goto(mobileUrl.toString());
    await expect(mobilePage.locator('.ProseMirror > h1')).toBeVisible();
    // The review made on the desktop is restored with its count; tapping the pill brings its card forward.
    await mobilePage.locator('.section-review-trigger[data-section-trigger="count"]').click();
    const mobileCard = (id: string) => mobilePage.locator(`.review-card[data-finding-id="${id}"]`);
    await expect(mobileCard('finding-1')).toBeVisible({ timeout: 15_000 });
    await expect(mobilePage.locator('.section-review-trigger[data-section-trigger="count"]')).toHaveText('2');
    const mobileMetrics = await mobilePage.evaluate(() => ({ width: document.documentElement.scrollWidth, viewport: innerWidth, targets: [...document.querySelectorAll('.review-card button:not([role="switch"]),.review-card input,button.review-pill')].filter(el => el.getClientRects().length > 0).map(el => { const rect = el.getBoundingClientRect(); return [rect.width, rect.height] as [number, number]; }) }));
    expect(mobileMetrics.width).toBeLessThanOrEqual(mobileMetrics.viewport);
    expect(mobileMetrics.targets.every(([width, height]) => width >= 44 && height >= 44)).toBeTruthy();
    await mobilePage.screenshot({ path: path.join(evidence, 'review-agent-390-after.png'), fullPage: false });
    await mobilePage.locator('button.review-pill').first().click();
    await expect(mobileCard('finding-3')).toBeVisible();
    const scrollBeforeSkip = await mobilePage.evaluate(() => window.scrollY);
    await mobileCard('finding-3').getByRole('button', { name: '使わない' }).click();
    await expect(mobileCard('finding-3')).toHaveCount(0);
    await expect.poll(async () => Math.abs(await mobilePage.evaluate(() => window.scrollY) - scrollBeforeSkip)).toBeLessThan(200);
    // An inline suggestion and a section review can be open together; the suggestion list still opens from the menu.
    await mobilePage.waitForFunction(() => typeof (window as Window & { __bragiInjectSuggestion?: unknown }).__bragiInjectSuggestion === 'function');
    const suggestionAdded = await mobilePage.evaluate(() => { const quote = 'First sentence is unclear.'; return { quote, added: (window as Window & { __bragiInjectSuggestion?: (quote: string, replacement: string) => boolean }).__bragiInjectSuggestion?.(quote, 'A mobile review test proposal.') ?? false }; });
    expect(suggestionAdded.added).toBeTruthy();
    await mobilePage.getByRole('button', { name: '編集メニュー' }).click();
    await mobilePage.getByRole('menuitem', { name: '提案 1 件', exact: true }).click();
    await expect(mobilePage.locator('.suggestion-list')).toBeVisible();
    await mobilePage.getByRole('button', { name: '提案を開く' }).click();
    await expect(mobilePage.locator('.suggestion-list.is-open')).toBeVisible();
    await mobilePage.keyboard.press('Escape');
    // The ⋯ menu still starts a review of the section the caret is in.
    await mobilePage.getByRole('button', { name: '編集メニュー' }).click();
    await expect(mobilePage.getByRole('menuitem', { name: 'この節をレビュー' })).toBeVisible();
    await mobileContext.close();
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.locator('.ProseMirror > p').first().click();
    await page.locator('.ProseMirror > p').first().evaluate(element => {
      const range = document.createRange(); range.selectNodeContents(element);
      const selection = window.getSelection(); selection?.removeAllRanges(); selection?.addRange(range);
    });
    const writerToolbar = page.getByRole('toolbar', { name: '書式' });
    await expect(writerToolbar).toBeVisible();
    let releaseApply!: () => void;
    const applyGate = new Promise<void>(resolve => { releaseApply = resolve; });
    await page.route('**/api/reviews/*/apply?*', async route => { await applyGate; await route.continue(); });
    await card('finding-1').getByRole('button', { name: '採用', exact: true }).click();
    await expect(card('finding-1').getByRole('button', { name: '採用', exact: true })).toBeDisabled();
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'false');
    await expect(writerToolbar).toHaveCount(0);
    releaseApply();
    await expect(page.locator('.ProseMirror')).toContainText('First sentence is clearer.');
    await expect(page.locator('.review-target')).toHaveCount(0);
    const markdownApplied = await (await api(`/api/drafts/${targetId}`)).json();
    expect(markdownApplied.state.markdown).toBe('# Review sample\n\n**First sentence is clearer.**\n\n## Second\nSecond section remains untouched.\n');
    await page.unroute('**/api/reviews/*/apply?*');

    // Another section: its own trigger starts its own review; the proposal there is applied.
    await page.locator('.ProseMirror > h2').hover();
    await page.locator('.section-review-trigger').click();
    await expect(page.locator('.review-card .review-diff ins').first()).toHaveText('Second section stays as written.');
    let draft = await (await api(`/api/drafts/${targetId}`)).json();
    const firstSection = reviewSections(draft.state.markdown)[0];
    const differentSectionEdit = draft.state.markdown.replace('First sentence is clearer.', 'First sentence changed elsewhere.');
    await api(`/api/drafts/${targetId}`, { method: 'PUT', body: json({ baseRevision: draft.revision, state: { ...draft.state, markdown: differentSectionEdit } }) });
    const applyOtherSection = page.waitForResponse(response => response.url().includes('/apply') && response.request().method() === 'POST');
    await page.locator('.review-card').getByRole('button', { name: '採用', exact: true }).first().click();
    expect((await applyOtherSection).status()).toBe(200);
    await expect(page.locator('.ProseMirror')).toContainText('Second section stays as written.');
    await expect(page.locator('.review-target')).toHaveCount(0);
    draft = await (await api(`/api/drafts/${targetId}`)).json();
    expect(draft.state.markdown).toContain('Second section stays as written.');
    expect(firstSection.content).toContain('First sentence is clearer.');

    await page.reload();
    await expect(page.locator('.ProseMirror > h1')).toBeVisible();
    await expect(page.getByRole('button', { name: '最新版で再レビュー' })).toBeVisible();
    await page.getByRole('button', { name: '最新版で再レビュー' }).click();
    await expect(page.locator('.review-target')).toHaveText('First sentence changed elsewhere.', { timeout: 12_000 });
    draft = await (await api(`/api/drafts/${targetId}`)).json();
    const changed = draft.state.markdown.replace('First sentence changed elsewhere.', 'First sentence changed again.');
    await api(`/api/drafts/${targetId}`, { method: 'PUT', body: json({ baseRevision: draft.revision, state: { ...draft.state, markdown: changed } }) });
    await page.reload();
    await expect(page.getByText('節が更新されています').first()).toBeVisible();
    await expect(page.locator('#review-message')).toHaveCount(0);
    await expect(page.locator('.review-anchor-widget')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '最新版で再レビュー' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'すべて使わない' })).toBeVisible();
    await page.screenshot({ path: path.join(evidence, 'review-agent-1440-stale.png'), fullPage: true });
    const desktop = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, viewport: innerWidth })); expect(desktop.width).toBeLessThanOrEqual(desktop.viewport);
    expect(await overflowAt()).toEqual([]);
    await page.setViewportSize({ width: 820, height: 1180 });
    const compact = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, viewport: innerWidth }));
    expect(compact.width).toBeLessThanOrEqual(compact.viewport);
    expect(await overflowAt()).toEqual([]);
    await page.screenshot({ path: path.join(evidence, 'review-agent-820.png'), fullPage: false });
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve())); await new Promise<void>(resolve => hermes.close(() => resolve())); await rm(tmp, { recursive: true, force: true });
    if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = oldUrl;
    if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = oldKey;
  }
});

test('review preview follows edits outside the quote and disappears when the quote changes', async ({ page }) => {
  const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
  const runs = new Map<string, string>();
  const hermes = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk as Buffer);
    if (req.method === 'POST' && req.url === '/v1/runs') {
      const id = 'preview-run'; runs.set(id, JSON.parse(Buffer.concat(chunks).toString()).input);
      res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: id, status: 'queued' })); return;
    }
    if (req.method === 'GET' && req.url === '/v1/runs/preview-run') {
      const input = runs.get('preview-run')!;
      const sectionId = input.match(/section_id=(s-[a-f0-9]+)/)![1]; const sectionSha = input.match(/section_sha=([a-f0-9]{64})/)![1];
      const output = { findings: [{ finding_id: 'preview-finding', section_id: sectionId, base_revision: sectionSha, anchor: { quote: 'Anchor sentence.', occurrence: 1 }, category: 'auto', rationale: 'Clarify the sentence.', proposal: 'Replacement sentence.', decision_required: false, source_refs: [] }] };
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(json({ run_id: 'preview-run', status: 'completed', output: json(output) })); return;
    }
    if (req.method === 'GET' && req.url?.includes('/events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(''); return; }
    res.writeHead(404); res.end();
  });
  const hermesPort = await listen(hermes);
  process.env.BRAGI_HERMES_API_URL = `http://127.0.0.1:${hermesPort}`; process.env.BRAGI_HERMES_API_KEY = FAKE_KEY;
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-review-preview-')); const runDir = path.join(tmp, 'run'); await cp(fixture, runDir, { recursive: true });
  const targetFile = path.join(runDir, 'editor-targets.json');
  const listing = JSON.parse(await readFile(targetFile, 'utf8'));
  listing.targets = [{ id: 'preview-edit', title: 'Preview edit', medium: 'Synthetic', version: 'test', source: '05_final/preview-edit.md' }];
  await writeFile(targetFile, json(listing));
  await writeFile(path.join(runDir, '05_final/preview-edit.md'), 'Anchor sentence.\n\nOther context.\n');
  const server = await createEditorServer({ run: runDir, port: 0 }); const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    await page.goto(origin);
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
    await page.locator('.ProseMirror > p').first().hover();
    await page.locator('.section-review-trigger').click();
    const preview = page.locator('.review-target');
    await expect(preview).toHaveCount(1);
    const editor = page.locator('.ProseMirror');
    await editor.locator('p').filter({ hasText: 'Other context.' }).click();
    await page.keyboard.press('End');
    await page.keyboard.type('X');
    await expect(preview).toHaveCount(1);
    await page.locator('.review-target').click();
    await page.keyboard.press('End');
    await page.keyboard.type('X');
    await expect(preview).toHaveCount(0);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve())); await new Promise<void>(resolve => hermes.close(() => resolve())); await rm(tmp, { recursive: true, force: true });
    if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = oldUrl;
    if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = oldKey;
  }
});

test('a delayed apply response cannot replace the newly selected draft', async ({ page }) => {
  const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
  const runs = new Map<string, string>();
  let count = 0;
  const hermes = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk as Buffer);
    if (req.method === 'POST' && req.url === '/v1/runs') {
      const id = `switch-run-${++count}`; runs.set(id, JSON.parse(Buffer.concat(chunks).toString()).input);
      res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: id, status: 'queued' })); return;
    }
    const match = req.url?.match(/^\/v1\/runs\/(switch-run-\d+)$/);
    if (req.method === 'GET' && match) {
      const input = runs.get(match[1])!;
      const sectionId = input.match(/section_id=(s-[a-f0-9]+)/)![1]; const sectionSha = input.match(/section_sha=([a-f0-9]{64})/)![1];
      const output = { findings: [{ finding_id: 'finding-1', section_id: sectionId, base_revision: sectionSha, anchor: { quote: 'Opening text.', occurrence: 1 }, category: 'auto', rationale: 'Clarify the sentence.', proposal: 'Applied wording.', decision_required: false, source_refs: [] }] };
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(json({ run_id: match[1], status: 'completed', output: json(output) })); return;
    }
    res.writeHead(404); res.end();
  });
  const hermesPort = await listen(hermes);
  process.env.BRAGI_HERMES_API_URL = `http://127.0.0.1:${hermesPort}`; process.env.BRAGI_HERMES_API_KEY = FAKE_KEY;
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-review-switch-')); const runDir = path.join(tmp, 'run'); await cp(fixture, runDir, { recursive: true });
  const targetFile = path.join(runDir, 'editor-targets.json');
  const listing = JSON.parse(await readFile(targetFile, 'utf8'));
  listing.targets = [
    { id: 'first', title: 'First', medium: 'Synthetic', version: 'test', source: '05_final/first.md' },
    { id: 'second', title: 'Second', medium: 'Synthetic', version: 'test', source: '05_final/second.md' },
  ];
  await writeFile(targetFile, json(listing));
  await writeFile(path.join(runDir, '05_final/first.md'), 'Opening text.\n\nOther context.\n');
  await writeFile(path.join(runDir, '05_final/second.md'), 'Second draft remains.\n\n[ref]: https://example.com/a\n[ref]: https://example.com/b\n');
  const server = await createEditorServer({ run: runDir, port: 0 }); const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    await page.goto(origin);
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
    await page.locator('.ProseMirror > p').first().hover();
    await page.locator('.section-review-trigger').click();
    await expect(page.getByText('Clarify the sentence.')).toBeVisible();
    const preview = page.locator('.review-target');
    await expect(preview).toHaveCount(1);
    let releaseApply!: () => void;
    let resolveApplyReceived!: () => void;
    const applyGate = new Promise<void>(resolve => { releaseApply = resolve; });
    const applyReceived = new Promise<void>(resolve => { resolveApplyReceived = resolve; });
    await page.route('**/api/reviews/*/apply?*', async route => { const response = await route.fetch(); resolveApplyReceived(); await applyGate; await route.fulfill({ response }); });
    await page.getByRole('button', { name: '採用', exact: true }).click();
    await applyReceived;
    await page.getByRole('button', { name: 'First ／ Synthetic test' }).click();
    await page.getByRole('button', { name: 'Second Synthetic test' }).click();
    await expect(page.locator('.ProseMirror')).toContainText('Second draft remains.');
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'false');
    const appliedResponse = page.waitForResponse(response => response.url().includes('/apply') && response.status() === 200);
    releaseApply();
    await appliedResponse;
    await expect(page.locator('.ProseMirror')).toContainText('Second draft remains.');
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'false');
    const secondDraft = await (await page.request.get(`${origin}/api/drafts/second`)).json();
    expect(secondDraft.state.markdown).toBe('Second draft remains.\n\n[ref]: https://example.com/a\n[ref]: https://example.com/b\n');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve())); await new Promise<void>(resolve => hermes.close(() => resolve())); await rm(tmp, { recursive: true, force: true });
    if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = oldUrl;
    if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = oldKey;
  }
});

test('節レビュー starts from the heading: hover or caret shows the trigger in the left margin; phones hide the empty bar', async ({ page }) => {
  test.setTimeout(45_000);
  const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
  const inputs: string[] = []; const reads = new Map<string, number>();
  const hermes = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk as Buffer);
    if (req.method === 'POST' && req.url === '/v1/runs') { inputs.push(JSON.parse(Buffer.concat(chunks).toString()).input); const id = `e2e-run-${inputs.length}`; res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: id, status: 'queued' })); return; }
    const match = req.url?.match(/^\/v1\/runs\/e2e-run-(\d+)$/);
    if (req.method === 'GET' && match) {
      const input = inputs[Number(match[1]) - 1]; const n = (reads.get(match[1]) ?? 0) + 1; reads.set(match[1], n);
      const sectionId = input.match(/section_id=(s-[a-f0-9]+)/)![1]; const sectionSha = input.match(/section_sha=([a-f0-9]{64})/)![1];
      const output = { findings: [{ finding_id: 'h-1', section_id: sectionId, base_revision: sectionSha, anchor: { quote: 'Second section remains untouched.', occurrence: 1 }, category: 'auto', rationale: '見出しから始めた指摘。', proposal: 'Second section reads better.', decision_required: false, source_refs: [] }] };
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(json({ run_id: `e2e-run-${match[1]}`, status: n > 1 ? 'completed' : 'running', ...(n > 1 ? { output: json(output) } : {}) })); return;
    }
    if (req.method === 'GET' && req.url?.includes('/events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(''); return; }
    res.writeHead(404); res.end();
  });
  const hermesPort = await listen(hermes);
  process.env.BRAGI_HERMES_API_URL = `http://127.0.0.1:${hermesPort}`; process.env.BRAGI_HERMES_API_KEY = FAKE_KEY;
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-review-heading-')); const runDir = path.join(tmp, 'run'); await cp(fixture, runDir, { recursive: true });
  const targetFile = path.join(runDir, 'editor-targets.json');
  const listing = JSON.parse(await readFile(targetFile, 'utf8'));
  listing.targets = [{ id: 'review-sample', title: 'Review sample', medium: 'Synthetic', version: 'test', source: '05_final/review-sample.md' }];
  await writeFile(targetFile, json(listing));
  await writeFile(path.join(runDir, '05_final/review-sample.md'), '# Review sample\n\nFirst sentence is unclear.\n\n## Second\n\nSecond section remains untouched.\n');
  const server = await createEditorServer({ run: runDir, port: 0 }); const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    await page.setViewportSize({ width: 1440, height: 900 }); await page.goto(origin);
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
    await expect(page.getByRole('combobox')).toHaveCount(0);
    const trigger = page.locator('.section-review-trigger');
    await expect(trigger).toHaveCount(0);
    // Hover the second heading: the trigger appears in the left margin, level with it.
    const second = page.locator('.ProseMirror > h2');
    await second.hover();
    await expect(trigger).toBeVisible();
    await expect(trigger).toHaveAccessibleName('「Second」の節をレビュー');
    const [t, h, shell] = await Promise.all([trigger.boundingBox(), second.boundingBox(), page.locator('.editor-shell').boundingBox()]);
    expect(t!.x + t!.width).toBeLessThanOrEqual(shell!.x);
    expect(t!.x).toBeGreaterThanOrEqual(0);
    expect(Math.abs((t!.y + t!.height / 2) - (h!.y + h!.height / 2))).toBeLessThan(h!.height / 2 + 1);
    // Moving off the heading row hides it again.
    await page.locator('.ProseMirror > p').first().hover();
    await expect(trigger).toHaveCount(0);
    // The pointer can travel from the heading across the margin to the trigger without losing it.
    await second.hover();
    const hb = (await second.boundingBox())!; const tb = (await trigger.boundingBox())!;
    await page.mouse.move(hb.x + 10, hb.y + hb.height / 2);
    await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2, { steps: 12 });
    await expect(trigger).toBeVisible();
    // Clicking it starts the review in that section, and the card appears by that section.
    await page.mouse.down(); await page.mouse.up();
    await expect(page.getByText('見出しから始めた指摘。')).toBeVisible();
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toContain('Second section remains untouched.');
    // Once there are proposals the same place shows an accent pill with the count; using it does not start another review.
    await page.locator('.ProseMirror > h2').click();
    const count = page.locator('.section-review-trigger[data-section-trigger="count"]');
    await expect(count).toBeVisible();
    await expect(count).toHaveText('1');
    await count.click();
    await expect(page.getByText('見出しから始めた指摘。')).toBeVisible();
    expect(inputs).toHaveLength(1);
    // While /session is still out for the selected section, the trigger waits for its answer instead of starting a second review.
    await page.route('**/api/reviews/session*', async route => { await new Promise(resolve => setTimeout(resolve, 2500)); await route.continue(); });
    await page.reload();
    const starts: string[] = [];
    page.on('request', request => { if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/reviews/start') starts.push(request.url()); });
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
    await page.locator('.ProseMirror > h2').hover();
    await expect(trigger).toBeVisible();
    await trigger.click();
    // The trigger stays put under a still pointer when the panel's state changes underneath (lookup answer, polls).
    await page.locator('.ProseMirror > h2').hover();
    await expect(page.getByText('見出しから始めた指摘。')).toBeVisible({ timeout: 8000 });
    await page.waitForTimeout(800);
    expect(starts).toHaveLength(0);
    expect(inputs).toHaveLength(1);
    // A start left pending by a heading click is dropped when another heading is chosen before /session answers:
    // click the first heading (no review yet), then the second at once — nothing is started.
    const startTrigger = page.locator('.section-review-trigger[data-section-trigger="start"]');
    await page.locator('.ProseMirror > h1').hover(); await startTrigger.click();
    await page.locator('.ProseMirror > h2').hover(); await startTrigger.click();
    await page.waitForTimeout(3500);
    expect(starts).toHaveLength(0);
    expect(inputs).toHaveLength(1);
    await page.unroute('**/api/reviews/session*');
    // Narrower desktop: no room on the left, so it sits on the heading's own line (Wave 2, F31), or just above it when that
    // line is full, and stays on screen; never below, over the paragraph.
    await page.setViewportSize({ width: 1100, height: 900 });
    await page.locator('.ProseMirror > h1').hover();
    await expect(startTrigger).toBeVisible();
    const [t2, h2] = await Promise.all([startTrigger.boundingBox(), page.locator('.ProseMirror > h1').boundingBox()]);
    expect(t2!.x).toBeGreaterThanOrEqual(0);
    expect(t2!.x + t2!.width).toBeLessThanOrEqual(1100);
    expect(t2!.y + t2!.height).toBeLessThanOrEqual(h2!.y + h2!.height + 1);
    // Phones: a tap in the heading brings the trigger, fully on screen under the header; nothing scrolls sideways.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(origin);
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
    await page.locator('.ProseMirror > h1').click();
    await expect(startTrigger).toBeVisible();
    const phone = await startTrigger.boundingBox();
    expect(phone!.x).toBeGreaterThanOrEqual(0); expect(phone!.x + phone!.width).toBeLessThanOrEqual(390); expect(phone!.y).toBeGreaterThanOrEqual(56);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  } finally {
    await new Promise(resolve => server.close(resolve)); await new Promise(resolve => hermes.close(resolve));
    process.env.BRAGI_HERMES_API_URL = oldUrl; process.env.BRAGI_HERMES_API_KEY = oldKey;
    if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY;
    await rm(tmp, { recursive: true, force: true });
  }
});

test('D-18 phones: after the last finding of a section is handled, a short note says so', async ({ browser }) => {
  test.setTimeout(45_000);
  const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
  const runs = new Map<string, { input: string; reads: number }>(); let count = 0;
  const hermes = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk as Buffer);
    if (req.method === 'POST' && req.url === '/v1/runs') { const body = JSON.parse(Buffer.concat(chunks).toString()); const id = `e2e-run-${++count}`; runs.set(id, { input: body.input, reads: 0 }); res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: id, status: 'queued' })); return; }
    const match = req.url?.match(/^\/v1\/runs\/(e2e-run-\d+)$/);
    if (req.method === 'GET' && match) {
      const run = runs.get(match[1])!; run.reads++;
      const sectionId = run.input.match(/section_id=(s-[a-f0-9]+)/)![1]; const sectionSha = run.input.match(/section_sha=([a-f0-9]{64})/)![1];
      const finding = (n: number) => ({ finding_id: `finding-${n}`, section_id: sectionId, base_revision: sectionSha, anchor: { quote: 'First sentence is unclear.', occurrence: 1 }, category: 'decision', rationale: `観点 ${n}`, proposal: `Alternative ${n}.`, decision_required: true, source_refs: [] });
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(json({ run_id: match[1], status: run.reads > 1 ? 'completed' : 'running', ...(run.reads > 1 ? { output: json({ findings: [finding(1), finding(2)] }) } : {}) })); return;
    }
    if (req.method === 'GET' && req.url?.includes('/events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(''); return; }
    res.writeHead(404); res.end();
  });
  const hermesPort = await listen(hermes);
  process.env.BRAGI_HERMES_API_URL = `http://127.0.0.1:${hermesPort}`; process.env.BRAGI_HERMES_API_KEY = FAKE_KEY;
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-review-d18-')); const runDir = path.join(tmp, 'run'); await cp(fixture, runDir, { recursive: true });
  const targetFile = path.join(runDir, 'editor-targets.json'); const listing = JSON.parse(await readFile(targetFile, 'utf8'));
  listing.targets = [{ id: 'review-sample', title: 'Review sample', medium: 'Synthetic', version: 'test', source: '05_final/review-sample.md' }];
  await writeFile(targetFile, json(listing));
  await writeFile(path.join(runDir, '05_final/review-sample.md'), '# Review sample\n\nFirst sentence is unclear.\n\n## Second\nSecond section remains untouched.\n');
  const server = await createEditorServer({ run: runDir, port: 0 }); const origin = `http://127.0.0.1:${server.address().port}`;
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  try {
    await page.goto(origin + '/?__test=1');
    await expect(page.locator('.ProseMirror > h1')).toBeVisible();
    await expect(async () => { await page.locator('.ProseMirror > h1').click(); await page.locator('.section-review-trigger').click({ timeout: 2000 }); }).toPass({ timeout: 15_000 });
    await expect(page.locator('[data-finding-id="finding-1"]')).toBeVisible({ timeout: 15000 });
    await expect(page.locator('button.review-pill')).toHaveCount(1);
    await page.locator('[data-finding-id="finding-1"]').getByRole('button', { name: '使わない' }).click();
    await expect(page.locator('[data-finding-id="finding-2"]')).toBeVisible();
    await expect(page.locator('.review-handled-notice')).toHaveCount(0);
    await page.locator('[data-finding-id="finding-2"]').getByRole('button', { name: '使わない' }).click();
    await expect(page.locator('.review-handled-notice')).toHaveText('この節の提案は、すべて確認しました。');
    await expect(page.locator('.review-handled-notice')).toHaveCount(0, { timeout: 5000 });
    // Reloading a section that was already handled does not announce it again.
    await page.reload();
    await page.waitForTimeout(1500);
    await expect(page.locator('.review-handled-notice')).toHaveCount(0);
    await expect(page.locator('.review-card')).toHaveCount(0);
  } finally {
    await context.close();
    await new Promise<void>(resolve => server.close(() => resolve())); await new Promise<void>(resolve => hermes.close(() => resolve())); await rm(tmp, { recursive: true, force: true });
    if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = oldUrl;
    if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = oldKey;
  }
});

test('E14 直してから採る: the box is a flat 1px field with 2px corners and no top accent, at 1440 and 390 in light and dark', async ({ page }) => {
  test.setTimeout(60_000);
  const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
  const inputs: string[] = [];
  const agentServer = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk as Buffer);
    if (req.method === 'POST' && req.url === '/v1/runs') { inputs.push(JSON.parse(Buffer.concat(chunks).toString()).input); res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: `e14-run-${inputs.length}`, status: 'queued' })); return; }
    const match = req.url?.match(/^\/v1\/runs\/e14-run-(\d+)$/);
    if (req.method === 'GET' && match) {
      const input = inputs[Number(match[1]) - 1];
      const sectionId = input.match(/section_id=(s-[a-f0-9]+)/)![1]; const sectionSha = input.match(/section_sha=([a-f0-9]{64})/)![1];
      const output = { findings: [{ finding_id: 'e14', section_id: sectionId, base_revision: sectionSha, anchor: { quote: '終電は、車庫から逆算して決まる。', occurrence: 1 }, category: 'auto', rationale: '主語を先に置きます。', proposal: '終電の時刻は、車庫に戻る時刻から逆算して決まる。', decision_required: false, source_refs: [] }] };
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(json({ run_id: `e14-run-${match[1]}`, status: 'completed', output: json(output) })); return;
    }
    if (req.method === 'GET' && req.url?.includes('/events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(''); return; }
    res.writeHead(404); res.end();
  });
  const agentPort = await listen(agentServer);
  process.env.BRAGI_HERMES_API_URL = `http://127.0.0.1:${agentPort}`; process.env.BRAGI_HERMES_API_KEY = FAKE_KEY;
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-review-e14-')); const runDir = path.join(tmp, 'run'); await cp(fixture, runDir, { recursive: true });
  const targetFile = path.join(runDir, 'editor-targets.json');
  const listing = JSON.parse(await readFile(targetFile, 'utf8'));
  listing.targets = [{ id: 'review-sample', title: 'Review sample', medium: 'Synthetic', version: 'test', source: '05_final/review-sample.md' }];
  await writeFile(targetFile, json(listing));
  await writeFile(path.join(runDir, '05_final/review-sample.md'), '# 終電の決め方\n\n終電は、車庫から逆算して決まる。最後に走る電車ではなく、最後に止まる電車のことだ。\n\n## 次の節\n\nここは触らない。\n');
  const server = await createEditorServer({ run: runDir, port: 0 }); const origin = `http://127.0.0.1:${server.address().port}`;
  const evidence = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results'); await mkdir(evidence, { recursive: true });
  try {
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
      await page.goto(origin);
      await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
      const card = page.locator('.review-card[data-finding-id="e14"]');
      // The first pass starts the review; the second finds the same open proposal again.
      if (width === 1440) await expect(async () => { await page.locator('.ProseMirror > h1').hover(); await page.locator('.section-review-trigger').click({ timeout: 2000 }); }).toPass({ timeout: 15_000 });
      else await expect(async () => { if (!await card.isVisible()) await page.locator('.review-anchor-badge').first().click({ timeout: 2000 }); await expect(card).toBeVisible({ timeout: 2000 }); }).toPass({ timeout: 15_000 });
      await expect(card).toBeVisible();
      await card.getByRole('button', { name: '編集してから採用' }).click();
      const box = card.getByRole('textbox', { name: '採用する文（編集できます）' });
      await box.fill('終電の時刻は、車庫に戻る時刻から逆算して決まる。止まる電車のことだ。');
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => null))));
        await card.screenshot({ path: path.join(evidence, `pr4c-review-edit-${scheme}-${width}.png`) });
        await page.screenshot({ path: path.join(evidence, `pr4c-review-edit-page-${scheme}-${width}.png`) });
        const look = await page.evaluate(() => {
          const sides = (el: Element) => { const s = getComputedStyle(el); return { widths: [s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth], colors: [s.borderTopColor, s.borderRightColor, s.borderBottomColor, s.borderLeftColor], radius: s.borderTopLeftRadius, shadow: s.boxShadow }; };
          const box = document.querySelector('.review-edit-input')!, card = document.querySelector('.review-card')!;
          return { scroll: document.documentElement.scrollWidth, viewport: innerWidth, box: sides(box), card: sides(card), boxRight: box.getBoundingClientRect().right, cardRight: card.getBoundingClientRect().right };
        });
        expect(look.scroll).toBeLessThanOrEqual(look.viewport);
        expect(look.boxRight).toBeLessThanOrEqual(look.cardRight);
        expect(look.box.widths).toEqual(['1px', '1px', '1px', '1px']);
        expect(new Set(look.box.colors).size).toBe(1);
        expect(look.box.radius).toBe('2px');
        expect(look.box.shadow).toBe('none');
        // No coloured band on the card's top edge.
        expect(look.card.widths[0]).toBe(look.card.widths[2]);
        expect(look.card.colors[0]).toBe(look.card.colors[2]);
      }
      await page.emulateMedia({ colorScheme: 'light' });
    }
  } finally {
    await new Promise(resolve => server.close(resolve)); await new Promise(resolve => agentServer.close(resolve)); await rm(tmp, { recursive: true, force: true });
    if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = oldUrl;
    if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = oldKey;
  }
});
