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
    await expect(page.getByRole('combobox', { name: 'レビューする節' })).toBeVisible();
    await page.getByRole('button', { name: 'この節をレビュー' }).click();
    await expect(page.getByText('レビューを生成中')).toBeVisible();
    await expect(page.getByText('一文を短くします。')).toBeVisible();
    await expect(page.getByRole('heading', { name: '① 修正案' })).toBeVisible();
    await expect(page.getByRole('heading', { name: '② 判断が必要' })).toBeVisible();
    await expect(page.getByRole('heading', { name: '③ 判断が必要' })).toBeVisible();
    const badges = page.locator('.review-anchor-badge');
    await expect(badges).toHaveCount(3);
    await expect(badges.nth(0)).toHaveText('①');
    await expect(badges.nth(1)).toHaveText('②');
    await expect(badges.nth(2)).toHaveText('③');
    const previews = page.locator('.review-proposal-preview');
    await expect(previews).toHaveCount(3);
    await expect(previews.first()).toHaveText('**First sentence is clearer.**');
    await expect(page.locator('.review-proposal-quote')).toContainText('First sentence is unclear.');
    await expect(page.locator('.review-editor').getByRole('button', { name: '採る' })).toHaveCount(0);
    await previews.first().click();
    await expect(page.locator('.review-finding[data-finding-id="finding-1"]')).toHaveClass(/focused/);
    await page.getByRole('button', { name: '次へ' }).click();
    await expect(page.locator('[data-finding-id="finding-2"]')).toHaveClass(/focused/);
    await page.getByRole('button', { name: '話す' }).first().click();
    await page.locator('#review-message').fill('Please verify the alternatives.');
    await page.getByRole('button', { name: '送る' }).click();
    await expect(page.locator('.review-answer textarea')).toHaveCount(2);
    await page.locator('.review-answer textarea').nth(0).fill('First answer');
    await expect(page.locator('.review-answer textarea').nth(1)).toHaveValue('');
    await page.locator('[data-finding-id="finding-2"]').getByRole('button', { name: '捨てる' }).click();
    await expect(page.locator('[data-preview-finding-id="finding-2"]')).toHaveCount(0);
    await expect(page.locator('.review-anchor-widget[aria-label="指摘 2"]')).toBeVisible();
    await page.getByRole('button', { name: '次へ' }).click();
    await expect(page.locator('[data-finding-id="finding-3"]')).toHaveClass(/focused/);
    await page.getByRole('button', { name: '次へ' }).click();
    await expect(page.locator('[data-finding-id="finding-1"]')).toHaveClass(/focused/);
    const overflowAt = () => page.evaluate(() => [...document.querySelectorAll('.review-layout,.editor-shell,.notes-layer,.review-panel,.ProseMirror,.review-finding')].filter(element => { const rect = element.getBoundingClientRect(); return element.scrollWidth > element.clientWidth + 1 || rect.left < -1 || rect.right > innerWidth + 1; }).map(element => ({ className: (element as HTMLElement).className, left: element.getBoundingClientRect().left, right: element.getBoundingClientRect().right, clientWidth: element.clientWidth, scrollWidth: element.scrollWidth })));
    await page.screenshot({ path: path.join(evidence, 'review-agent-1440-active.png'), fullPage: true });
    expect(await overflowAt()).toEqual([]);
    await page.setViewportSize({ width: 820, height: 1180 });
    await page.getByRole('button', { name: 'レビューを開く' }).click();
    await page.locator('.review-anchor-widget[aria-label="指摘 1"] .review-proposal-preview').click();
    await page.waitForFunction(() => { const anchor = document.querySelector('.review-anchor-widget[aria-label="指摘 1"]'); const sheet = document.querySelector('.review-sheet'); return Boolean(anchor && sheet && anchor.getBoundingClientRect().top >= 56 && anchor.getBoundingClientRect().bottom < sheet.getBoundingClientRect().top); });
    const activeCompact = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, viewport: innerWidth, panel: document.querySelector('.review-panel')!.getBoundingClientRect().width, display: getComputedStyle(document.querySelector('.review-layout')!).display, sheetTop: document.querySelector('.review-sheet')!.getBoundingClientRect().top, anchorTop: document.querySelector('.review-anchor-widget[aria-label="指摘 1"]')!.getBoundingClientRect().top, anchorBottom: document.querySelector('.review-anchor-widget[aria-label="指摘 1"]')!.getBoundingClientRect().bottom }));
    expect(activeCompact.width).toBeLessThanOrEqual(activeCompact.viewport); expect(activeCompact.panel).toBeGreaterThan(0); expect(activeCompact.display).toBe('block'); expect(activeCompact.anchorTop).toBeGreaterThanOrEqual(56); expect(activeCompact.anchorBottom).toBeLessThan(activeCompact.sheetTop);
    expect(await overflowAt()).toEqual([]);
    await page.screenshot({ path: path.join(evidence, 'review-agent-820-active.png'), fullPage: false });
    await page.locator('.review-panel').getByRole('button', { name: '次へ' }).first().click();
    await expect(page.locator('[data-finding-id="finding-3"]')).toHaveClass(/focused/);
    await page.waitForFunction(() => { const anchor = document.querySelector('.review-anchor-widget[aria-label="指摘 3"]'); const sheet = document.querySelector('.review-sheet'); return Boolean(anchor && sheet && anchor.getBoundingClientRect().top >= 56 && anchor.getBoundingClientRect().bottom < sheet.getBoundingClientRect().top); });
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'レビューを開く' })).toBeVisible();
    const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const mobilePage = await mobileContext.newPage();
    const mobileUrl = new URL(page.url()); mobileUrl.searchParams.set('__test', '1'); await mobilePage.goto(mobileUrl.toString());
    await mobilePage.setViewportSize({ width: 390, height: 844 });
    await expect(mobilePage.getByRole('button', { name: '編集メニュー' })).toBeVisible();
    await mobilePage.getByRole('button', { name: '編集メニュー' }).click();
    await mobilePage.getByRole('button', { name: 'この範囲をレビュー' }).click();
    await expect(mobilePage.locator('.review-panel.is-open')).toBeVisible();
    await mobilePage.locator('.review-sheet-peek').getByRole('button', { name: 'レビューを閉じる' }).click();
    await expect(mobilePage.locator('.review-panel.is-open')).toHaveCount(0);
    await mobilePage.locator('.review-sheet-peek').getByRole('button', { name: '次へ' }).click();
    await expect(mobilePage.locator('.review-panel.is-open')).toBeVisible();
    await mobilePage.waitForFunction(() => { const anchor = document.querySelector('.review-anchor-widget[aria-label="指摘 1"]'); const sheet = document.querySelector('.review-sheet'); return Boolean(anchor && sheet && anchor.getBoundingClientRect().top >= 56 && anchor.getBoundingClientRect().bottom < sheet.getBoundingClientRect().top); });
    const mobileNext = mobilePage.locator('.review-panel .review-navigation').getByRole('button', { name: '次へ' });
    await mobileNext.click();
    await expect(mobilePage.locator('[data-finding-id="finding-3"]')).toHaveClass(/focused/);
    // D-7/D-8: once a finding is chosen the sheet shows that one alone, with its place among all of them.
    await expect(mobilePage.locator('.review-panel .review-finding:not(.focused)').first()).toBeHidden();
    await expect(mobilePage.locator('.review-sheet-peek .review-position')).toHaveText(/^\d+ \/ \d+$/);
    // ‹ and › step through the findings one at a time.
    const position = await mobilePage.locator('.review-sheet-peek .review-position').innerText();
    await mobilePage.getByRole('button', { name: '前の指摘' }).click();
    await expect(mobilePage.locator('[data-finding-id="finding-3"]')).not.toHaveClass(/focused/);
    await expect(mobilePage.locator('.review-sheet-peek .review-position')).not.toHaveText(position);
    await mobilePage.getByRole('button', { name: '次の指摘' }).click();
    await expect(mobilePage.locator('[data-finding-id="finding-3"]')).toHaveClass(/focused/);
    await expect.poll(() => mobilePage.evaluate(() => { const panel = document.querySelector('.review-panel')!; const card = document.querySelector('[data-finding-id="finding-3"]')!; const p = panel.getBoundingClientRect(), c = card.getBoundingClientRect(); return c.top >= p.top && c.bottom <= p.bottom; })).toBe(true);
    const discardFinding = mobilePage.locator('[data-finding-id="finding-3"]').getByRole('button', { name: '捨てる' });
    await discardFinding.scrollIntoViewIfNeeded();
    const scrollBeforeAnchorUpdate = await mobilePage.evaluate(() => window.scrollY);
    await discardFinding.click();
    await expect(mobilePage.locator('[data-finding-id="finding-3"]').getByRole('button', { name: '捨てる' })).toHaveCount(0);
    await expect.poll(async () => Math.abs(await mobilePage.evaluate(() => window.scrollY) - scrollBeforeAnchorUpdate)).toBeLessThan(100);
    await mobilePage.waitForFunction(() => typeof (window as Window & { __bragiInjectSuggestion?: unknown }).__bragiInjectSuggestion === 'function');
    const suggestionAdded = await mobilePage.evaluate(() => { const quote = 'First sentence is unclear.'; return { quote, added: (window as Window & { __bragiInjectSuggestion?: (quote: string, replacement: string) => boolean }).__bragiInjectSuggestion?.(quote, 'A mobile review test proposal.') ?? false }; });
    expect(suggestionAdded.added).toBeTruthy();
    await mobilePage.getByRole('button', { name: '編集メニュー' }).click();
    await mobilePage.getByRole('button', { name: /提案 1件/ }).click();
    await expect(mobilePage.locator('.review-panel.is-open')).toHaveCount(0);
    await expect(mobilePage.locator('.suggestion-list')).toBeVisible();
    await mobilePage.getByRole('button', { name: '提案を開く' }).click();
    await expect(mobilePage.locator('.suggestion-list.is-open')).toBeVisible();
    await mobilePage.getByRole('button', { name: '編集メニュー' }).click();
    await mobilePage.getByRole('button', { name: 'この範囲をレビュー' }).click();
    await expect(mobilePage.locator('.review-panel.is-open')).toBeVisible();
    await expect(mobilePage.locator('.suggestion-list')).toHaveCount(0);
    const mobileMetrics = await mobilePage.evaluate(() => ({ width: document.documentElement.scrollWidth, viewport: innerWidth, panel: document.querySelector('.review-panel')!.getBoundingClientRect().width, display: getComputedStyle(document.querySelector('.review-layout')!).display, targets: [...document.querySelectorAll('.review-panel button,.review-panel select,.review-panel input,.review-panel textarea')].filter(el => el.getClientRects().length > 0).map(el => { const rect = el.getBoundingClientRect(); return [rect.width, rect.height] as [number, number]; }) }));
    expect(mobileMetrics.width).toBeLessThanOrEqual(mobileMetrics.viewport); expect(mobileMetrics.panel).toBeGreaterThan(0); expect(mobileMetrics.display).toBe('block'); expect(mobileMetrics.targets.every(([width, height]) => width >= 44 && height >= 44)).toBeTruthy();
    await mobilePage.screenshot({ path: path.join(evidence, 'review-agent-390-after.png'), fullPage: false });
    await mobilePage.keyboard.press('Escape');
    await expect(mobilePage.getByRole('button', { name: 'レビューを開く' })).toBeVisible();
    await mobileContext.close();
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.locator('.ProseMirror p').first().click();
    await page.locator('.ProseMirror p').first().evaluate(element => {
      const range = document.createRange(); range.selectNodeContents(element);
      const selection = window.getSelection(); selection?.removeAllRanges(); selection?.addRange(range);
    });
    const writerToolbar = page.getByRole('toolbar', { name: '書式' });
    await expect(writerToolbar).toBeVisible();
    let releaseApply!: () => void;
    const applyGate = new Promise<void>(resolve => { releaseApply = resolve; });
    await page.route('**/api/reviews/*/apply?*', async route => { await applyGate; await route.continue(); });
    await page.getByRole('button', { name: '採る' }).first().click();
    await expect(page.getByRole('combobox', { name: 'レビューする節' })).toBeDisabled();
    await expect(page.getByRole('button', { name: '採る' }).first()).toBeDisabled();
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'false');
    await expect(writerToolbar).toHaveCount(0);
    releaseApply();
    await expect(page.locator('.ProseMirror')).toContainText('First sentence is clearer.');
    await expect(previews).toHaveCount(0);
    const markdownApplied = await (await api(`/api/drafts/${targetId}`)).json();
    expect(markdownApplied.state.markdown).toBe('# Review sample\n\n**First sentence is clearer.**\n\n## Second\nSecond section remains untouched.\n');
    await page.unroute('**/api/reviews/*/apply?*');

    await page.getByRole('combobox', { name: 'レビューする節' }).selectOption({ label: '2. ## Second' });
    await page.getByRole('button', { name: 'この節をレビュー' }).click();
    await expect(page.locator('.review-proposal').first()).toContainText('Second section stays as written.');
    let draft = await (await api(`/api/drafts/${targetId}`)).json();
    const firstSection = reviewSections(draft.state.markdown)[0];
    const differentSectionEdit = draft.state.markdown.replace('First sentence is clearer.', 'First sentence changed elsewhere.');
    await api(`/api/drafts/${targetId}`, { method: 'PUT', body: json({ baseRevision: draft.revision, state: { ...draft.state, markdown: differentSectionEdit } }) });
    const applyOtherSection = page.waitForResponse(response => response.url().includes('/apply') && response.request().method() === 'POST');
    await page.getByRole('button', { name: '採る' }).first().click();
    expect((await applyOtherSection).status()).toBe(200);
    await expect(page.locator('.ProseMirror')).toContainText('Second section stays as written.');
    await expect(page.locator('.review-proposal-preview')).toHaveCount(0);
    draft = await (await api(`/api/drafts/${targetId}`)).json();
    expect(draft.state.markdown).toContain('Second section stays as written.');
    expect(firstSection.content).toContain('First sentence is clearer.');

    await page.reload();
    await page.getByRole('button', { name: '最新版で再レビュー' }).click();
    await expect(page.locator('.review-current').first()).toHaveText('現在: First sentence changed elsewhere.', { timeout: 12_000 });
    draft = await (await api(`/api/drafts/${targetId}`)).json();
    const changed = draft.state.markdown.replace('First sentence changed elsewhere.', 'First sentence changed again.');
    await api(`/api/drafts/${targetId}`, { method: 'PUT', body: json({ baseRevision: draft.revision, state: { ...draft.state, markdown: changed } }) });
    await page.reload();
    await expect(page.getByText('節が更新されています')).toBeVisible();
    await expect(page.locator('#review-message')).toHaveCount(0);
    await expect(page.locator('.review-anchor-widget')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '最新版で再レビュー' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'この案を捨てる' })).toBeVisible();
    await page.screenshot({ path: path.join(evidence, 'review-agent-1440-stale.png'), fullPage: true });
    const desktop = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, viewport: innerWidth })); expect(desktop.width).toBeLessThanOrEqual(desktop.viewport);
    expect(await overflowAt()).toEqual([]);
    await page.setViewportSize({ width: 820, height: 1180 });
    const compact = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, viewport: innerWidth, panel: document.querySelector('.review-panel')!.getBoundingClientRect().width, display: getComputedStyle(document.querySelector('.review-layout')!).display }));
    expect(compact.width).toBeLessThanOrEqual(compact.viewport); expect(compact.panel).toBeGreaterThan(0); expect(compact.display).toBe('block');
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
    await page.getByRole('button', { name: 'この節をレビュー' }).click();
    const preview = page.locator('.review-proposal-preview');
    await expect(preview).toHaveCount(1);
    const editor = page.locator('.ProseMirror');
    await editor.locator('p').filter({ hasText: 'Other context.' }).click();
    await page.keyboard.press('End');
    await page.keyboard.type('X');
    await expect(preview).toHaveCount(1);
    await page.locator('.review-proposal-quote').click();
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
  await writeFile(path.join(runDir, '05_final/second.md'), 'Second draft remains.\n\n<!-- preserve this note -->\n');
  const server = await createEditorServer({ run: runDir, port: 0 }); const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    await page.goto(origin);
    await expect(page.getByRole('combobox', { name: 'レビューする節' })).toBeVisible();
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
    await page.getByRole('button', { name: 'この節をレビュー' }).click();
    await expect(page.getByText('Clarify the sentence.')).toBeVisible();
    const preview = page.locator('.review-proposal-preview');
    await expect(preview).toHaveCount(1);
    let releaseApply!: () => void;
    let resolveApplyReceived!: () => void;
    const applyGate = new Promise<void>(resolve => { releaseApply = resolve; });
    const applyReceived = new Promise<void>(resolve => { resolveApplyReceived = resolve; });
    await page.route('**/api/reviews/*/apply?*', async route => { const response = await route.fetch(); resolveApplyReceived(); await applyGate; await route.fulfill({ response }); });
    await page.getByRole('button', { name: '採る' }).click();
    await applyReceived;
    await page.getByRole('button', { name: 'First ／ Synthetic・test' }).click();
    await page.getByRole('button', { name: 'Second Synthetic・test' }).click();
    await expect(page.locator('.ProseMirror')).toContainText('Second draft remains.');
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'false');
    const appliedResponse = page.waitForResponse(response => response.url().includes('/apply') && response.status() === 200);
    releaseApply();
    await appliedResponse;
    await expect(page.locator('.ProseMirror')).toContainText('Second draft remains.');
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'false');
    const secondDraft = await (await page.request.get(`${origin}/api/drafts/second`)).json();
    expect(secondDraft.state.markdown).toBe('Second draft remains.\n\n<!-- preserve this note -->\n');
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
    await expect(page.getByRole('combobox', { name: 'レビューする節' })).toBeVisible();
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
    // Clicking it picks that section and starts the review there.
    await page.mouse.down(); await page.mouse.up();
    await expect(page.getByRole('combobox', { name: 'レビューする節' })).toHaveValue(/s-/);
    await expect(page.getByRole('combobox', { name: 'レビューする節' }).locator('option:checked')).toHaveText('2. ## Second');
    await expect(page.getByText('見出しから始めた指摘。')).toBeVisible();
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toContain('Second section remains untouched.');
    // The caret in a heading shows it too (keyboard path), and a section that already has a review does not start another.
    await page.locator('.ProseMirror > h2').click();
    await expect(trigger).toBeVisible();
    await trigger.click();
    await expect(page.getByText('見出しから始めた指摘。')).toBeVisible();
    expect(inputs).toHaveLength(1);
    // While /session is still out for the selected section, the trigger waits for its answer instead of starting a second review.
    await page.route('**/api/reviews/session*', async route => { await new Promise(resolve => setTimeout(resolve, 2500)); await route.continue(); });
    await page.reload();
    const starts: string[] = [];
    page.on('request', request => { if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/reviews/start') starts.push(request.url()); });
    await expect(page.getByRole('combobox', { name: 'レビューする節' })).toBeVisible();
    await page.getByRole('combobox', { name: 'レビューする節' }).selectOption({ label: '1. # Review sample' });
    await page.getByRole('combobox', { name: 'レビューする節' }).selectOption({ label: '2. ## Second' });
    await page.locator('.ProseMirror > h2').hover();
    await expect(trigger).toBeVisible();
    await trigger.click();
    // The trigger stays put under a still pointer when the panel's state changes underneath (lookup answer, polls).
    await page.locator('.ProseMirror > h2').hover();
    await expect(page.getByText('見出しから始めた指摘。')).toBeVisible({ timeout: 8000 });
    await expect(trigger).toBeVisible();
    await expect(page.getByText('見出しから始めた指摘。')).toBeVisible({ timeout: 8000 });
    await page.waitForTimeout(800);
    expect(starts).toHaveLength(0);
    expect(inputs).toHaveLength(1);
    // A start left pending by a heading click is dropped when the section is changed by hand before /session answers:
    // click the first heading (no review yet), switch back to Second at once, then pick the first by hand — nothing starts.
    const picker = page.getByRole('combobox', { name: 'レビューする節' });
    await page.locator('.ProseMirror > h1').hover(); await trigger.click();
    await picker.selectOption({ label: '2. ## Second' });
    await page.waitForTimeout(3000);
    await picker.selectOption({ label: '1. # Review sample' });
    await page.waitForTimeout(3000);
    expect(starts).toHaveLength(0);
    // While a section's lookup is out, its own start button is not live either (no second path to a double start).
    await picker.selectOption({ label: '2. ## Second' });
    await picker.selectOption({ label: '1. # Review sample' });
    await expect(page.getByRole('button', { name: 'この節をレビュー', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'この節をレビュー', exact: true })).toBeEnabled({ timeout: 8000 });
    expect(inputs).toHaveLength(1);
    await page.unroute('**/api/reviews/session*');
    // Narrower desktop: no room on the left, so it sits just above the heading and stays on screen.
    await page.setViewportSize({ width: 1100, height: 900 });
    await page.locator('.ProseMirror > h1').hover();
    await expect(trigger).toBeVisible();
    const [t2, h2] = await Promise.all([trigger.boundingBox(), page.locator('.ProseMirror > h1').boundingBox()]);
    expect(t2!.x).toBeGreaterThanOrEqual(0);
    expect(t2!.y + t2!.height).toBeLessThanOrEqual(h2!.y + 1);
    // Phones: no trigger, and no bottom bar for a section with no review.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(origin);
    await page.locator('.ProseMirror > h1').click();
    await expect(trigger).toBeHidden();
    await expect(page.locator('.review-sheet')).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  } finally {
    await new Promise(resolve => server.close(resolve)); await new Promise(resolve => hermes.close(resolve));
    process.env.BRAGI_HERMES_API_URL = oldUrl; process.env.BRAGI_HERMES_API_KEY = oldKey;
    if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY;
    await rm(tmp, { recursive: true, force: true });
  }
});

test('D-18 phones: after the last finding of a section is handled, the sheet closes and says so', async ({ browser }) => {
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
    await page.getByRole('button', { name: '編集メニュー' }).click();
    await page.getByRole('button', { name: 'この範囲をレビュー' }).click();
    await expect(page.locator('.review-panel.is-open')).toBeVisible();
    await page.getByRole('button', { name: 'この節をレビュー', exact: true }).click();
    await expect(page.locator('[data-finding-id="finding-2"]')).toBeVisible({ timeout: 15000 });
    await page.locator('.review-sheet-peek').getByRole('button', { name: '次へ' }).click();
    await expect(page.locator('.review-sheet-peek .review-position')).toHaveText('1 / 2');
    await page.locator('[data-finding-id="finding-1"]').getByRole('button', { name: '捨てる' }).click();
    await expect(page.locator('.review-panel.is-open')).toBeVisible();
    await expect(page.locator('.review-handled-notice')).toHaveCount(0);
    await page.getByRole('button', { name: '次の指摘' }).click();
    await expect(page.locator('.review-sheet-peek .review-position')).toHaveText('2 / 2');
    await page.locator('[data-finding-id="finding-2"]').getByRole('button', { name: '捨てる' }).click();
    await expect(page.locator('.review-handled-notice')).toHaveText('この節の指摘は、すべて処理しました。');
    await expect(page.locator('.review-panel.is-open')).toHaveCount(0);
    await expect(page.locator('.review-handled-notice')).toHaveCount(0, { timeout: 5000 });
    // With the sheet open, moving to another section and back to the handled one does not announce it again.
    await page.getByRole('button', { name: '編集メニュー' }).click();
    await page.getByRole('button', { name: 'この範囲をレビュー' }).click();
    await expect(page.locator('.review-panel.is-open')).toBeVisible();
    const picker = page.getByRole('combobox', { name: 'レビューする節' });
    await picker.selectOption({ index: 1 });
    await page.waitForTimeout(500);
    await picker.selectOption({ index: 0 });
    await page.waitForTimeout(1500);
    await expect(page.locator('.review-handled-notice')).toHaveCount(0);
    await expect(page.locator('.review-panel.is-open')).toBeVisible();
    // Reloading a section that was already handled does not announce it again.
    await page.reload();
    await page.waitForTimeout(1500);
    await expect(page.locator('.review-handled-notice')).toHaveCount(0);
  } finally {
    await context.close();
    await new Promise<void>(resolve => server.close(() => resolve())); await new Promise<void>(resolve => hermes.close(() => resolve())); await rm(tmp, { recursive: true, force: true });
    if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = oldUrl;
    if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = oldKey;
  }
});
